// Reminders (ntfy, Discord, Slack) and calendar files.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const S = require('../public/scheduler.js');
const webhooks = require('../lib/webhooks.js');
const { startServer, signedIn, startHookServer, waitFor } = require('./helpers');

const TZ = 'Europe/London';
let ipCounter = 0;
const visitor = () => ({ 'cf-connecting-ip': `198.18.0.${++ipCounter}`, 'x-timezone': TZ });

describe('sending to webhooks', () => {
  let hook;
  before(async () => { hook = await startHookServer(); });
  after(() => hook.close());
  const msg = { title: 'Hello', message: 'Body' };

  test('private and reserved addresses are recognised', () => {
    for (const a of ['10.1.2.3', '192.168.1.5', '172.20.0.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1']) {
      assert.equal(webhooks.isPrivateAddress(a), true, a);
    }
    for (const a of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(webhooks.isPrivateAddress(a), false, a);
  });

  test('every spelling of a private address is recognised', () => {
    const forms = [
      'http://2130706433/', 'http://0177.0.0.1/', 'http://0x7f.1/', 'http://127.1/', 'http://0/',          // decimal, octal, hex, short IPv4
      'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::127.0.0.1]/',   // IPv6 forms of loopback
      'http://[::ffff:0:7f00:1]/', 'http://[fc00::1]/', 'http://[fd12:3456::1]/', 'http://[fe80::1]/', 'http://[febf::1]/',
      'http://[fec0::1]/', 'http://[2002:7f00:1::]/', 'http://[2002:a9fe:a9fe::]/', 'http://[64:ff9b::7f00:1]/', 'http://[64:ff9b:1::7f00:1]/',
      'http://169.254.169.254/', 'http://[fd00:ec2::254]/', 'http://100.100.100.200/', 'http://[::ffff:a9fe:a9fe]/',
      'http://localhost/', 'http://localhost./', 'http://LOCALHOST:8080/', 'http://a.localhost/', 'http://x.y.localhost./',
    ];
    for (const u of forms) assert.equal(webhooks.isPrivateHost(webhooks.parseWebhookUrl(u).hostname), true, u);
    for (const u of ['https://ntfy.sh/x', 'http://8.8.8.8/', 'http://[2606:4700:4700::1111]/', 'http://[::ffff:8.8.8.8]/', 'http://localhostx.example/', 'http://mylocalhost.com/']) {
      assert.equal(webhooks.isPrivateHost(webhooks.parseWebhookUrl(u).hostname), false, u);
    }
  });

  test('sending refuses those forms before any connection, and DNS names that resolve there', async () => {
    const port = new URL(hook.url).port;
    for (const host of ['2130706433', '0177.0.0.1', '0x7f.1', '127.1', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::127.0.0.1]', '[2002:7f00:1::]', '[::1]', 'localhost', 'localhost.', 'a.localhost']) {
      await assert.rejects(webhooks.send(`http://${host}:${port}/topic`, 'ntfy', msg), /private network/, host);
    }
    assert.equal(hook.received.length, 0);
  });

  test('a connection opened for an allowed private address is never reused for an account that isn’t allowed it', async () => {
    // "ntfy.lan" is a name the private-address check can't see; it resolves to the hook on loopback.
    const resolve = (host, options, cb) => host === 'ntfy.lan'
      ? (options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4))
      : cb(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
    const own = await startHookServer();   // its own, so the other tests' counts are not disturbed
    try {
      const url = `http://ntfy.lan:${new URL(own.url).port}/pooled`;
      await webhooks.send(url, 'ntfy', msg, { allowPrivate: true, resolve });   // the admin's: leaves a connection that could be pooled
      assert.equal(own.received.length, 1);
      await assert.rejects(webhooks.send(url, 'ntfy', msg, { allowPrivate: false, resolve }), /private network/);
      assert.equal(own.received.length, 1);
      await assert.rejects(webhooks.send(url, 'ntfy', msg, { resolve }), /private network/);   // refused by default, too
      assert.equal(own.received.length, 1);
    } finally { await own.close(); }
  });

  test('only http(s) URLs', () => {
    for (const bad of ['ftp://example.com/x', 'javascript:alert(1)', 'not a url', 'file:///etc/passwd']) {
      assert.throws(() => webhooks.parseWebhookUrl(bad), webhooks.WebhookError, bad);
    }
    assert.equal(webhooks.parseWebhookUrl('https://ntfy.sh/topic').hostname, 'ntfy.sh');
  });

  test('each service gets the format it expects', () => {
    const ntfy = webhooks.requestFor('ntfy', { title: 'Exam tomorrow: Biología', message: 'Good luck', link: 'https://x.example/', tags: ['warning'] });
    assert.equal(ntfy.body, 'Good luck');
    assert.match(ntfy.headers.title, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);   // non-ASCII titles are encoded
    assert.equal(Buffer.from(ntfy.headers.title.slice(10, -2), 'base64').toString(), 'Exam tomorrow: Biología');
    assert.deepEqual([ntfy.headers.click, ntfy.headers.tags], ['https://x.example/', 'warning']);
    assert.equal(JSON.parse(webhooks.requestFor('discord', msg).body).content, '**Hello**\nBody');
    assert.equal(JSON.parse(webhooks.requestFor('slack', msg).body).text, '*Hello*\nBody');
  });

  test('private addresses are refused unless allowed, by IP or by name', async () => {
    await assert.rejects(webhooks.send(`${hook.url}/topic`, 'ntfy', msg), /private network/);
    await assert.rejects(webhooks.send(hook.url.replace('127.0.0.1', 'localhost') + '/topic', 'ntfy', msg), /private network/);
    assert.equal(hook.received.length, 0);
    await webhooks.send(`${hook.url}/topic`, 'ntfy', msg, { allowPrivate: true });
    assert.deepEqual([hook.received[0].url, hook.received[0].headers.title, hook.received[0].body], ['/topic', 'Hello', 'Body']);
  });

  test('redirects are not followed, errors and silence are reported', async () => {
    const allow = { allowPrivate: true };
    await assert.rejects(webhooks.send(`${hook.url}/redirect`, 'ntfy', msg, allow), /redirects/);
    await assert.rejects(webhooks.send(`${hook.url}/broken`, 'ntfy', msg, allow), /answered 500/);
    await assert.rejects(webhooks.send(`${hook.url}/slow`, 'ntfy', msg, { ...allow, timeoutMs: 200 }), /too long/);
    await assert.rejects(webhooks.send('http://127.0.0.1:9/closed', 'ntfy', msg, allow), /Couldn’t reach/);
  });

  test('a redirect to a private address is not followed, even when private addresses are allowed', async () => {
    const before = hook.received.length;
    await assert.rejects(webhooks.send(`${hook.url}/redirect`, 'ntfy', msg, { allowPrivate: true }), /redirects/);
    assert.equal(hook.received.length, before + 1);   // the redirecting request only; the new address was never asked
  });
});

describe('reminders', () => {
  test('saving an address: checked, encrypted and never shown in full', async () => {
    const srv = await startServer();
    try {
      const c = await signedIn(srv.base, visitor());
      for (const url of ['http://127.0.0.1:8080/topic', 'http://localhost/topic', 'ftp://ntfy.sh/topic']) {
        assert.equal((await c('PUT', '/api/settings/reminders', { url })).status, 400, url);
      }
      const saved = await c('PUT', '/api/settings/reminders', { url: 'https://ntfy.sh/my-secret-topic', service: 'ntfy', time: '07:30' });
      assert.equal(saved.status, 200, saved.text);
      assert.deepEqual([saved.json.hasUrl, saved.json.where, saved.json.time, saved.json.timeZone], [true, 'ntfy.sh/…', '07:30', TZ]);
      assert.doesNotMatch((await c('GET', '/api/settings')).text, /my-secret-topic/);
      const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
      assert.doesNotMatch(db.prepare('SELECT reminder_url_enc FROM users').get().reminder_url_enc, /ntfy/);
      db.close();
      assert.equal((await c('PUT', '/api/settings/reminders', { time: '7:30pm' })).status, 400);
      assert.equal((await c('PUT', '/api/settings/reminders', { service: 'email' })).status, 400);
      assert.equal((await c('PUT', '/api/settings/reminders', { url: '' })).json.hasUrl, false);
      assert.equal((await c('POST', '/api/settings/reminders/test')).status, 400);
    } finally { await srv.stop(); }
  });

  test('private addresses are the admin’s only, even when allowed', async () => {
    const hook = await startHookServer();
    const srv = await startServer({ ALLOW_PRIVATE_WEBHOOKS: 'true' });
    try {
      const user = await signedIn(srv.base, visitor());
      const admin = await signedIn(srv.base, visitor(), srv.tidal.admin);
      const refusal = 'Reminders can’t go to addresses on a private network.';
      const hostile = [`${hook.url}/topic`, 'http://localhost/topic', 'http://localhost./topic', 'http://a.localhost/topic', 'http://2130706433:8080/topic',
        'http://0177.0.0.1/topic', 'http://[::1]/topic', 'http://[::ffff:127.0.0.1]/topic', 'http://[fe80::1]/topic', 'http://[fc00::1]/topic',
        'http://169.254.169.254/latest/meta-data', 'http://10.1.2.3/topic', 'http://192.168.1.5/topic'];
      for (const url of hostile) {
        const r = await user('PUT', '/api/settings/reminders', { url });
        assert.equal(r.status, 400, url);
        assert.equal(r.json.error, refusal, url);
      }
      assert.equal((await user('GET', '/api/settings')).json.reminders.hasUrl, false);

      const saved = await admin('PUT', '/api/settings/reminders', { url: `${hook.url}/topic` });
      assert.equal(saved.status, 200, saved.text);
      assert.equal((await admin('POST', '/api/settings/reminders/test')).status, 200);
      assert.equal(hook.received.length, 1);
      assert.deepEqual([(await admin('GET', '/api/settings')).json.reminders.allowPrivate, (await user('GET', '/api/settings')).json.reminders.allowPrivate], [true, false]);

      // An address saved before this rule (or by hand in the database) still can't be used by an account that isn't the admin.
      const db = new Database(path.join(srv.dataDir, 'data.db'));
      const row = db.prepare('SELECT reminder_url_enc, reminder_service FROM users WHERE tidal_account_id = ?').get(srv.tidal.admin.id);
      db.prepare('UPDATE users SET reminder_url_enc = ?, reminder_service = ? WHERE tidal_account_id = ?').run(row.reminder_url_enc, row.reminder_service, user.account.id);
      db.close();
      assert.equal((await user('GET', '/api/settings')).json.reminders.hasUrl, true);
      const sent = await user('POST', '/api/settings/reminders/test');
      assert.equal(sent.status, 502);
      assert.match(sent.json.error, /private network/);
      assert.equal(hook.received.length, 1);
    } finally { await srv.stop(); await hook.close(); }
  });

  test('without the setting nobody gets private addresses, the admin included', async () => {
    const srv = await startServer();
    try {
      const admin = await signedIn(srv.base, visitor(), srv.tidal.admin);
      assert.equal((await admin('PUT', '/api/settings/reminders', { url: 'http://127.0.0.1:8080/topic' })).status, 400);
      assert.equal((await admin('GET', '/api/settings')).json.reminders.allowPrivate, false);
    } finally { await srv.stop(); }
  });

  test('the daily message and the day-before-exam reminder go out once each', async () => {
    const hook = await startHookServer();
    const srv = await startServer({ ALLOW_PRIVATE_WEBHOOKS: 'true', REMINDER_CHECK_MS: '100', PUBLIC_URL: 'https://cards.example/' });
    try {
      const c = await signedIn(srv.base, visitor(), srv.tidal.admin);
      const deck = (await c('POST', '/api/decks', { name: 'Bio' })).json;
      await c('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: [1, 2, 3].map(i => ({ front: `q${i}`, back: `a${i}` })) });
      await c('POST', '/api/exams', { name: 'Final', examAt: Date.now() + S.DAY, location: 'Hall B' });
      await c('PUT', '/api/settings/reminders', { url: `${hook.url}/daily`, service: 'ntfy', time: '00:00', examReminders: true });
      // 00:00 has passed today, so the first message is tomorrow's...
      await new Promise(r => setTimeout(r, 400));
      assert.equal(hook.received.length, 0);
      // ...unless today's hasn't been sent.
      const db = new Database(path.join(srv.dataDir, 'data.db'));
      db.prepare("UPDATE users SET reminder_last_day = '2000-01-01'").run();
      db.close();
      await waitFor(() => hook.received.length >= 2);
      const [daily, exam] = hook.received;
      assert.equal(daily.headers.title, 'GetFlashed: 3 new cards today');
      assert.match(daily.body, /3 new cards ready to study\.\nFinal: tomorrow/);
      assert.equal(daily.headers.click, 'https://cards.example/#/');
      assert.equal(exam.headers.title, 'Exam tomorrow: Final');
      assert.match(exam.body, /tomorrow at \d\d:\d\d, Hall B/);
      await new Promise(r => setTimeout(r, 400));
      assert.equal(hook.received.length, 2);
      assert.equal((await c('GET', '/api/settings')).json.reminders.lastError, null);

      // A test message, then Discord's format, then a redirect (refused).
      assert.equal((await c('POST', '/api/settings/reminders/test')).status, 200);
      assert.equal(hook.received[2].headers.title, 'GetFlashed reminders work');
      await c('PUT', '/api/settings/reminders', { service: 'discord' });
      await c('POST', '/api/settings/reminders/test');
      assert.match(JSON.parse(hook.received[3].body).content, /^\*\*GetFlashed reminders work\*\*/);
      await c('PUT', '/api/settings/reminders', { url: `${hook.url}/redirect` });
      const redirected = await c('POST', '/api/settings/reminders/test');
      assert.equal(redirected.status, 502);
      assert.match(redirected.json.error, /redirects/);
    } finally { await srv.stop(); await hook.close(); }
  });
});

describe('reminders and accounts that are gone', () => {
  test('no reminder for a declined or deleted account; one with no status yet is still reminded', async () => {
    const hook = await startHookServer();
    const srv = await startServer({ ALLOW_PRIVATE_WEBHOOKS: 'true', REMINDER_CHECK_MS: '100' });
    try {
      const admin = await signedIn(srv.base, visitor(), srv.tidal.admin);
      assert.equal((await admin('PUT', '/api/settings/reminders', { url: `${hook.url}/daily`, service: 'ntfy', time: '00:00' })).status, 200);
      const declined = await signedIn(srv.base, visitor());
      const deleted = await signedIn(srv.base, visitor());
      const db = new Database(path.join(srv.dataDir, 'data.db'));
      const url = db.prepare('SELECT reminder_url_enc FROM users WHERE tidal_account_id = ?').get(srv.tidal.admin.id).reminder_url_enc;
      // The admin's row as an account that never signed in under accounts (no status at all) must still be reminded.
      db.prepare("UPDATE users SET reminder_last_day = '2000-01-01', tidal_status = NULL WHERE tidal_account_id = ?").run(srv.tidal.admin.id);
      db.prepare("UPDATE users SET reminder_url_enc = ?, reminder_time = '00:00', reminder_last_day = '2000-01-01', tidal_status = 'declined' WHERE tidal_account_id = ?").run(url, declined.account.id);
      db.prepare("UPDATE users SET reminder_url_enc = ?, reminder_time = '00:00', reminder_last_day = '2000-01-01', tidal_deleted_at = ? WHERE tidal_account_id = ?").run(url, Date.now(), deleted.account.id);
      db.close();
      const lastDay = id => {
        const d = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
        try { return d.prepare('SELECT reminder_last_day AS d FROM users WHERE tidal_account_id = ?').get(id).d; } finally { d.close(); }
      };
      await waitFor(() => lastDay(srv.tidal.admin.id) !== '2000-01-01', 4000, 'the admin was not reminded');
      await new Promise(r => setTimeout(r, 500));
      assert.equal(lastDay(declined.account.id), '2000-01-01', 'a declined account is skipped');
      assert.equal(lastDay(deleted.account.id), '2000-01-01', 'a deleted account is skipped');
    } finally { await srv.stop(); await hook.close(); }
  });
});

describe('calendar files', () => {
  test('an exam downloads as an .ics event with an alert the day before', async () => {
    const srv = await startServer({ PUBLIC_URL: 'https://cards.example' });
    try {
      const c = await signedIn(srv.base, visitor());
      const examAt = Date.UTC(2026, 11, 3, 9, 30);
      const exam = (await c('POST', '/api/exams', { name: 'Final, part 1; chemistry', examAt, durationMin: 90, location: 'Hall B',
        notes: 'Bring a calculator. '.repeat(10).trim() })).json;
      const r = await c('GET', `/api/exams/${exam.id}/calendar.ics`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /^text\/calendar/);
      assert.match(r.headers.get('content-disposition'), /attachment; filename="Final-part-1-chemistry\.ics"/);
      const text = r.text;
      assert.ok(text.split('\r\n').every(line => Buffer.byteLength(line) <= 75), 'lines are folded at 75 bytes');
      const unfolded = text.replace(/\r\n /g, '');
      for (const line of ['BEGIN:VCALENDAR', 'DTSTART:20261203T093000Z', 'DTEND:20261203T110000Z', 'SUMMARY:Final\\, part 1\\; chemistry',
        'LOCATION:Hall B', 'TRIGGER:-P1D', 'URL:https://cards.example/#/exams', 'END:VCALENDAR']) {
        assert.ok(unfolded.includes(line), line);
      }
      assert.match(unfolded, /DESCRIPTION:Bring a calculator\. .*\\n\\nStudy: https:\/\/cards\.example\/#\/exams/);
      const other = await signedIn(srv.base, visitor());
      assert.equal((await other('GET', `/api/exams/${exam.id}/calendar.ics`)).status, 404);
    } finally { await srv.stop(); }
  });

  test('done coursework has its event but no alert, and gets it back when unticked', async () => {
    const srv = await startServer();
    try {
      const c = await signedIn(srv.base, visitor());
      const cw = (await c('POST', '/api/exams', { name: 'Essay', kind: 'coursework', examAt: Date.now() + 5 * 86_400_000 })).json;
      const ics = async () => (await c('GET', `/api/exams/${cw.id}/calendar.ics`)).text;
      assert.match(await ics(), /BEGIN:VALARM/);
      await c('POST', `/api/exams/${cw.id}/done`, { done: true });
      const done = await ics();
      assert.match(done, /BEGIN:VEVENT[\s\S]*SUMMARY:Essay[\s\S]*END:VEVENT/);
      assert.doesNotMatch(done, /VALARM/);
      await c('POST', `/api/exams/${cw.id}/done`, { done: false });
      assert.match(await ics(), /BEGIN:VALARM/);
    } finally { await srv.stop(); }
  });
});
