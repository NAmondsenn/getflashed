// Reminders (ntfy, Discord, Slack) and calendar files.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const Database = require('better-sqlite3');
const S = require('../public/scheduler.js');
const webhooks = require('../lib/webhooks.js');
const { startServer, signedIn } = require('./helpers');

const TZ = 'Europe/London';
let ipCounter = 0;
const visitor = () => ({ 'cf-connecting-ip': `198.18.0.${++ipCounter}`, 'x-timezone': TZ });

// A stand-in for ntfy/Discord/Slack that records what it's sent. /redirect answers 302,
// /broken 500, and /slow never answers.
function startHookServer() {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url === '/slow') return;
      received.push({ url: req.url, headers: req.headers, body });
      if (req.url === '/redirect') { res.writeHead(302, { location: 'http://example.com/' }); return res.end(); }
      res.writeHead(req.url === '/broken' ? 500 : 200);
      res.end('{}');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, received,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  })));
}
const waitFor = async (check, ms = 4000) => {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise(r => setTimeout(r, 50))) if (check()) return;
  assert.fail('timed out waiting');
};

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
});

describe('reminders', () => {
  test('saving an address: checked, encrypted and never shown in full', async () => {
    const srv = await startServer({ ALLOW_SIGNUP: 'true' });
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

  test('the daily message and the day-before-exam reminder go out once each', async () => {
    const hook = await startHookServer();
    const srv = await startServer({ ALLOW_SIGNUP: 'true', ALLOW_PRIVATE_WEBHOOKS: 'true', REMINDER_CHECK_MS: '100', PUBLIC_URL: 'https://cards.example/' });
    try {
      const c = await signedIn(srv.base, visitor());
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

describe('calendar files', () => {
  test('an exam downloads as an .ics event with an alert the day before', async () => {
    const srv = await startServer({ ALLOW_SIGNUP: 'true', PUBLIC_URL: 'https://cards.example' });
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
});
