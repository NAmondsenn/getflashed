// Exams and coursework: the table GetFlashed keeps, and its sync with Tidal (the master list), one account at a time on its
// own grant. Most tests use the fake Tidal so a reply can be scripted; the "real Tidal" ones run the actual server from
// ../tidal behind the fake's bridge, signed in as the admin.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const S = require('../public/scheduler.js');
const {
  ROOT, startServer, signedIn, tempDir, waitFor, startHookServer, startFakeTidal, startTidal, tidalAvailable,
} = require('./helpers');

const TZ = 'Europe/London';
const DAY = S.DAY;
let ipCounter = 0;
const visitor = () => ({ 'cf-connecting-ip': `203.0.113.${++ipCounter}`, 'x-timezone': TZ });
const later = () => Date.now() + 20 * DAY;
const exam = (c, over = {}) => c('POST', '/api/exams', { name: 'Final', examAt: later(), ...over });

// Reads and writes the server's database through a second connection.
const dbOf = srv => path.join(srv.dataDir, 'data.db');
function query(srv, sql, ...args) {
  const db = new Database(dbOf(srv));
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
function exec(srv, sql, ...args) {
  const db = new Database(dbOf(srv));
  try { return db.prepare(sql).run(...args); } finally { db.close(); }
}
const examRow = (srv, id) => query(srv, 'SELECT * FROM exams WHERE id = ?', id)[0];
const tombstones = srv => query(srv, 'SELECT * FROM exam_tombstones');

const SYNC_MS = '200';
// Rounds every 200 ms; a server started with `{ tidal: fake }` already points at the fake.
const syncEnv = { TIDAL_SYNC_EVERY_MS: SYNC_MS };
// An exam item the way Tidal would send it back.
const item = (over = {}) => ({
  id: 'tidal-1', kind: 'exam', name: 'From Tidal', subjectItemId: null, at: later(), location: 'Hall A', notes: '',
  durationMin: 90, createdAt: 1000, updatedAt: 2000, ...over,
});
// A forwarder in front of Tidal that can be switched off (it then answers 503), to stand in for Tidal being unreachable.
function startGate(target) {
  const gate = { down: false, passed: 0 };
  const server = require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      if (gate.down) { res.writeHead(503); return res.end('{}'); }
      try {
        const r = await fetch(target + req.url, { method: req.method, headers: { authorization: req.headers.authorization, ...(req.headers['x-tidal-grant'] ? { 'x-tidal-grant': req.headers['x-tidal-grant'] } : {}), 'content-type': 'application/json' }, body: req.method === 'GET' ? undefined : body });
        gate.passed++;
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(await r.text());
      } catch { res.writeHead(502); res.end('{}'); }
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(Object.assign(gate, {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  }))));
}
const ownerOn = srv => signedIn(srv.base, visitor());
// The admin of the fake Tidal this server was given: with a bridge in front of the real Tidal, the account whose data it holds.
const adminOn = srv => signedIn(srv.base, visitor(), srv.tidal.admin);

describe('exams and coursework on the server', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('old clients can still add and edit an exam; kind and subject are optional', async () => {
    const c = await signedIn(srv.base, visitor());
    const made = (await exam(c, { location: 'Hall B', durationMin: 90 })).json;
    assert.deepEqual([made.kind, made.subjectDeckId, made.location, made.durationMin], ['exam', null, 'Hall B', 90]);
    assert.ok(made.updatedAt >= made.createdAt);

    const top = (await c('POST', '/api/decks', { name: 'Maths' })).json;
    const sub = (await c('POST', '/api/decks', { name: 'Algebra', parentId: top.id })).json;
    const cw = (await exam(c, { name: 'Essay', kind: 'coursework', location: 'Library', durationMin: 120, subjectDeckId: top.id })).json;
    assert.deepEqual([cw.kind, cw.location, cw.durationMin, cw.subjectDeckId], ['coursework', '', null, top.id]);

    // An edit that says nothing about kind or subject keeps both.
    assert.equal((await c('PUT', `/api/exams/${cw.id}`, { name: 'Essay 2', examAt: cw.examAt })).status, 200);
    const kept = (await c('GET', '/api/exams')).json.find(e => e.id === cw.id);
    assert.deepEqual([kept.name, kept.kind, kept.subjectDeckId, kept.location], ['Essay 2', 'coursework', top.id, '']);
    // Switching to an exam brings location back; the subject can be cleared.
    await c('PUT', `/api/exams/${cw.id}`, { name: 'Essay 2', examAt: cw.examAt, kind: 'exam', location: 'Hall', subjectDeckId: null });
    const back = (await c('GET', '/api/exams')).json.find(e => e.id === cw.id);
    assert.deepEqual([back.kind, back.location, back.subjectDeckId], ['exam', 'Hall', null]);

    for (const bad of [{ kind: 'quiz' }, { subjectDeckId: sub.id }, { subjectDeckId: 'missing' }, { subjectDeckId: 5 }]) {
      assert.equal((await exam(c, bad)).status, 400, JSON.stringify(bad));
    }
    // Another account's deck is not a subject.
    const other = await signedIn(srv.base, visitor());
    const theirs = (await other('POST', '/api/decks', { name: 'Theirs' })).json;
    assert.equal((await exam(c, { subjectDeckId: theirs.id })).status, 400);
  });

  test('local edits stamp updated_at forward, even past the clock', async () => {
    const c = await signedIn(srv.base, visitor());
    const made = (await exam(c)).json;
    const ahead = Date.now() + 3_600_000;
    exec(srv, 'UPDATE exams SET updated_at = ? WHERE id = ?', ahead, made.id);
    await c('PUT', `/api/exams/${made.id}`, { name: 'Edited', examAt: made.examAt });
    assert.equal(examRow(srv, made.id).updated_at, ahead + 1);
    const now = Date.now();
    exec(srv, 'UPDATE exams SET updated_at = ? WHERE id = ?', now - 5000, made.id);
    await c('PUT', `/api/exams/${made.id}`, { name: 'Edited again', examAt: made.examAt });
    assert.ok(examRow(srv, made.id).updated_at >= now);
  });

  test('changing a date clears reminded_at, and leaving it alone keeps it', async () => {
    const c = await signedIn(srv.base, visitor());
    const made = (await exam(c)).json;
    exec(srv, 'UPDATE exams SET reminded_at = 123 WHERE id = ?', made.id);
    await c('PUT', `/api/exams/${made.id}`, { name: 'Renamed', examAt: made.examAt });
    assert.equal(examRow(srv, made.id).reminded_at, 123);
    await c('PUT', `/api/exams/${made.id}`, { name: 'Renamed', examAt: made.examAt + DAY });
    assert.equal(examRow(srv, made.id).reminded_at, null);
  });

  test('coursework cannot link to a deck', async () => {
    const c = await signedIn(srv.base, visitor());
    const cw = (await exam(c, { kind: 'coursework', name: 'Essay' })).json;
    const refused = await c('POST', '/api/decks', { name: 'Essay deck', examId: cw.id });
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /Coursework can’t be linked to a deck/);
    const deck = (await c('POST', '/api/decks', { name: 'Plain' })).json;
    const again = await c('PUT', `/api/decks/${deck.id}`, { name: 'Plain', description: '', examId: cw.id });
    assert.equal(again.status, 400);
    assert.deepEqual((await c('GET', '/api/decks')).json.map(d => [d.name, d.examId]), [['Plain', null]]);
    // An ordinary exam still links, and coursework gets no exam prep.
    const real = (await exam(c, { name: 'Final' })).json;
    assert.equal((await c('PUT', `/api/decks/${deck.id}`, { name: 'Plain', description: '', examId: real.id })).status, 200);
    const prep = await c('GET', `/api/exams/${cw.id}/prep`);
    assert.equal(prep.status, 400);
    assert.match(prep.json.error, /no exam prep/);
  });

  test('coursework can be marked done and undone, exams cannot', async () => {
    const c = await signedIn(srv.base, visitor());
    const cw = (await exam(c, { name: 'Essay', kind: 'coursework' })).json;
    assert.equal(cw.doneAt, null);
    const done = await c('POST', `/api/exams/${cw.id}/done`, { done: true });
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.id, cw.id);
    assert.equal(typeof done.json.doneAt, 'number');
    assert.ok(done.json.updatedAt > cw.updatedAt);
    assert.equal((await c('GET', '/api/exams')).json.find(e => e.id === cw.id).doneAt, done.json.doneAt);

    // Done again keeps the first time, but still counts as an edit so the sync carries it.
    const ahead = Date.now() + 3_600_000;
    exec(srv, 'UPDATE exams SET updated_at = ? WHERE id = ?', ahead, cw.id);
    const again = await c('POST', `/api/exams/${cw.id}/done`, { done: true });
    assert.equal(again.json.doneAt, done.json.doneAt);
    assert.equal(again.json.updatedAt, ahead + 1);

    const undone = await c('POST', `/api/exams/${cw.id}/done`, { done: false });
    assert.equal(undone.status, 200);
    assert.equal(undone.json.doneAt, null);
    assert.ok(undone.json.updatedAt > again.json.updatedAt);

    const real = (await exam(c, { name: 'Final' })).json;
    const refused = await c('POST', `/api/exams/${real.id}/done`, { done: true });
    assert.deepEqual([refused.status, refused.json.error], [400, 'Only coursework can be marked done']);
    for (const bad of [{}, { done: 'yes' }, { done: 1 }, { done: null }]) {
      const r = await c('POST', `/api/exams/${cw.id}/done`, bad);
      assert.deepEqual([r.status, r.json.error], [400, 'Done must be true or false'], JSON.stringify(bad));
    }
    assert.equal(examRow(srv, real.id).done_at, null);
  });

  test('editing keeps done, and turning coursework into an exam clears it', async () => {
    const c = await signedIn(srv.base, visitor());
    const cw = (await exam(c, { name: 'Essay', kind: 'coursework' })).json;
    const { doneAt } = (await c('POST', `/api/exams/${cw.id}/done`, { done: true })).json;
    assert.equal((await c('PUT', `/api/exams/${cw.id}`, { name: 'Essay 2', examAt: cw.examAt + DAY })).status, 200);
    assert.equal(examRow(srv, cw.id).done_at, doneAt);
    assert.equal((await c('PUT', `/api/exams/${cw.id}`, { name: 'Essay 2', examAt: cw.examAt, kind: 'coursework' })).status, 200);
    assert.equal(examRow(srv, cw.id).done_at, doneAt);
    assert.equal((await c('PUT', `/api/exams/${cw.id}`, { name: 'Essay 2', examAt: cw.examAt, kind: 'exam' })).status, 200);
    assert.equal(examRow(srv, cw.id).done_at, null);
    // And back to coursework it stays open: nothing is remembered.
    await c('PUT', `/api/exams/${cw.id}`, { name: 'Essay 2', examAt: cw.examAt, kind: 'coursework' });
    assert.equal((await c('GET', '/api/exams')).json.find(e => e.id === cw.id).doneAt, null);
  });

  test('another account’s or a missing exam can’t be marked done', async () => {
    const c = await signedIn(srv.base, visitor());
    const cw = (await exam(c, { name: 'Essay', kind: 'coursework' })).json;
    const other = await signedIn(srv.base, visitor());
    for (const id of [cw.id, 'missing']) {
      const r = await other('POST', `/api/exams/${id}/done`, { done: true });
      assert.deepEqual([r.status, r.json.error], [404, 'Exam not found'], id);
    }
    assert.equal(examRow(srv, cw.id).done_at, null);
  });

  test('migration 11 adds done_at, and old inserts still fit', async () => {
    assert.ok(query(srv, 'PRAGMA table_info(exams)').some(c => c.name === 'done_at'));
    assert.equal(query(srv, 'PRAGMA user_version')[0].user_version, 12);
  });

  test('migration 9 leaves a table that old inserts still fit', async () => {
    const cols = query(srv, 'PRAGMA table_info(exams)').map(c => c.name);
    for (const name of ['kind', 'updated_at', 'subject_deck_id']) assert.ok(cols.includes(name), name);
    assert.deepEqual(query(srv, 'PRAGMA table_info(exam_tombstones)').map(c => c.name).sort(), ['deleted_at', 'id', 'user_id']);
  });
});

describe('reminders for coursework', () => {
  test('coursework reminder wording', async () => {
    const hook = await startHookServer();
    const srv = await startServer({ ALLOW_PRIVATE_WEBHOOKS: 'true', REMINDER_CHECK_MS: '100', PUBLIC_URL: 'https://cards.example/' });
    try {
      const c = await signedIn(srv.base, visitor(), srv.tidal.admin);   // private addresses are the admin's only
      await exam(c, { name: 'Essay', kind: 'coursework', examAt: Date.now() + DAY, location: 'ignored' });
      await exam(c, { name: 'Final', examAt: Date.now() + DAY, location: 'Hall B' });
      await c('PUT', '/api/settings/reminders', { url: `${hook.url}/hook`, service: 'ntfy', time: '00:00', examReminders: true });
      exec(srv, "UPDATE users SET reminder_last_day = '2000-01-01'");
      await waitFor(() => hook.received.length >= 3);
      const titles = hook.received.map(r => r.headers.title);
      const due = hook.received[titles.indexOf('Due tomorrow: Essay')];
      assert.ok(due, titles.join(' | '));
      assert.match(due.body, /^Essay is due tomorrow at \d\d:\d\d\.$/);
      assert.ok(titles.includes('Exam tomorrow: Final'));
    } finally { await srv.stop(); await hook.close(); }
  });

  test('done coursework gets no reminder and is left out of the daily message; open coursework still does', async () => {
    const hook = await startHookServer();
    const srv = await startServer({ ALLOW_PRIVATE_WEBHOOKS: 'true', REMINDER_CHECK_MS: '100', PUBLIC_URL: 'https://cards.example/' });
    try {
      const c = await signedIn(srv.base, visitor(), srv.tidal.admin);
      await exam(c, { name: 'Essay', kind: 'coursework', examAt: Date.now() + DAY });
      const report = (await exam(c, { name: 'Report', kind: 'coursework', examAt: Date.now() + DAY })).json;
      assert.equal((await c('POST', `/api/exams/${report.id}/done`, { done: true })).status, 200);
      await exam(c, { name: 'Final', examAt: Date.now() + DAY, location: 'Hall B' });
      await c('PUT', '/api/settings/reminders', { url: `${hook.url}/hook`, service: 'ntfy', time: '00:00', examReminders: true });
      exec(srv, "UPDATE users SET reminder_last_day = '2000-01-01'");
      await waitFor(() => hook.received.length >= 3);
      await new Promise(r => setTimeout(r, 500));
      const titles = hook.received.map(r => r.headers.title);
      assert.ok(titles.includes('Due tomorrow: Essay'), titles.join(' | '));
      assert.ok(titles.includes('Exam tomorrow: Final'));
      assert.equal(hook.received.length, 3, titles.join(' | '));
      assert.ok(hook.received.every(r => !/Report/.test(r.headers.title + r.body)));
      assert.equal(examRow(srv, report.id).reminded_at, null);
    } finally { await srv.stop(); await hook.close(); }
  });
});

describe('backups carry exams and coursework', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('export carries the new fields', async () => {
    const c = await signedIn(srv.base, visitor());
    const top = (await c('POST', '/api/decks', { name: 'Maths' })).json;
    const cw = (await exam(c, { name: 'Essay', kind: 'coursework', subjectDeckId: top.id })).json;
    const backup = (await c('GET', '/api/account/export')).json;
    const out = backup.exams.find(e => e.id === cw.id);
    assert.deepEqual([out.kind, out.subjectDeckId, out.updatedAt], ['coursework', top.id, cw.updatedAt]);
  });

  test('an old export without them still restores', async () => {
    const c = await signedIn(srv.base, visitor());
    const started = Date.now();
    const old = {
      format: 'getflashed-backup', version: 1, exportedAt: 1,
      exams: [{ id: 'old1', name: 'Old exam', location: 'Hall', notes: '', examAt: later(), durationMin: 60, createdAt: 5000 }],
      decks: [{ id: 'd1', parentId: null, name: 'Deck', description: '', examId: 'old1', createdAt: 1 }],
    };
    const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup: old });
    assert.equal(r.status, 200, r.text);
    const [restored] = (await c('GET', '/api/exams')).json;
    // A signed-in account keeps its exam ids in a restore, and one Tidal has not seen is stamped now so that it is the newest.
    assert.deepEqual([restored.name, restored.kind, restored.subjectDeckId, restored.createdAt], ['Old exam', 'exam', null, 5000]);
    assert.ok(restored.updatedAt >= started);
    assert.equal((await c('GET', '/api/decks')).json[0].examId, restored.id);
    const bad = { ...old, exams: [{ ...old.exams[0], kind: 'quiz' }] };
    assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup: bad })).status, 400);
  });

  test('a backup that lists an exam twice is still refused', async () => {
    const c = await signedIn(srv.base, visitor());
    const e = { id: 'same', name: 'X', examAt: later(), createdAt: 1 };
    const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup: { format: 'getflashed-backup', version: 1, exams: [e, e] } });
    assert.equal(r.status, 400);
  });
});

describe('syncing exams with a scripted Tidal', () => {
  let fake, srv;
  before(async () => { fake = await startFakeTidal(); });
  after(() => fake.close());
  const fresh = async (env = {}) => {
    fake.calls.length = 0; fake.down = false; fake.reply = () => ({}); fake.subjectReply = () => ({}); fake.failFor.clear();
    srv = await startServer({ ...syncEnv, ...env }, undefined, { tidal: fake });
    return ownerOn(srv);
  };
  const callsFor = (account, route) => fake.calls.filter(c => c.accountId === account.id && c.route === route);
  const lastGrant = account => fake.grantsOf(account.id).at(-1);
  // The newest copy of an item Tidal was sent, from whichever call carried it (the last call overall may be another account's).
  const sentItem = (id) => fake.exams().map(b => b.items.find(i => i.id === id)).filter(Boolean).at(-1);
  const hasSent = (account, id) => callsFor(account, 'exams').some(x => x.body.items.some(i => i.id === id));
  const once = reply => { let used = false; fake.reply = body => { if (used) return {}; used = true; return reply(body); }; };

  test('an exam is sent with the fields Tidal expects', async () => {
    const c = await fresh();
    try {
      const top = (await c('POST', '/api/decks', { name: 'Maths' })).json;
      const made = (await exam(c, { name: 'Final', location: 'Hall B', notes: 'n', durationMin: 90, subjectDeckId: top.id })).json;
      await waitFor(() => sentItem(made.id));
      assert.deepEqual(sentItem(made.id), {
        id: made.id, kind: 'exam', name: 'Final', subjectItemId: top.id, at: made.examAt, location: 'Hall B',
        notes: 'n', durationMin: 90, createdAt: made.createdAt, updatedAt: made.updatedAt, doneAt: null,
      });
      // The subject round always goes first, so the deck is known to Tidal before the exam.
      const order = fake.calls.map(x => x.route);
      assert.equal(order.indexOf('subjects') < order.indexOf('exams'), true, order.join());
    } finally { await srv.stop(); }
  });

  test('delete writes a tombstone and sends it', async () => {
    const c = await fresh();
    try {
      const made = (await exam(c)).json;
      await waitFor(() => sentItem(made.id));
      fake.down = true;
      const ahead = Date.now() + 3_600_000;
      exec(srv, 'UPDATE exams SET updated_at = ? WHERE id = ?', ahead, made.id);
      assert.equal((await c('DELETE', `/api/exams/${made.id}`)).status, 200);
      // Kept while Tidal can't be reached; never earlier than the exam's own last edit.
      assert.deepEqual(tombstones(srv).map(t => [t.id, t.deleted_at]), [[made.id, ahead]]);
      await new Promise(r => setTimeout(r, 600));
      assert.equal(tombstones(srv).length, 1);
      fake.down = false;
      await waitFor(() => fake.exams().some(b => b.deleted.length), 4000, 'the deletion was never sent');
      assert.deepEqual(fake.exams().find(b => b.deleted.length).deleted, [{ id: made.id, at: ahead }]);
      // Once Tidal has answered, it is forgotten and not sent again.
      await waitFor(() => tombstones(srv).length === 0);
      const sentAt = fake.exams().length;
      await waitFor(() => fake.exams().length > sentAt + 1);
      assert.deepEqual(fake.exams().at(-1).deleted, []);
    } finally { await srv.stop(); }
  });

  test('tombstone survives a restart', async () => {
    // The grant is kept encrypted, so the second start needs the same key as the first.
    const DATA_KEY = crypto.randomBytes(32).toString('hex');
    const c = await fresh({ DATA_KEY });
    const dir = srv.dataDir;
    let again;
    try {
      const made = (await exam(c)).json;
      await waitFor(() => sentItem(made.id));
      fake.down = true;
      await c('DELETE', `/api/exams/${made.id}`);
      await srv.stop();
      again = await startServer({ ...syncEnv, DATA_KEY }, dir, { tidal: fake });
      assert.deepEqual(tombstones(again).map(t => t.id), [made.id]);
      fake.calls.length = 0;
      fake.down = false;
      await waitFor(() => fake.exams().some(b => b.deleted.some(d => d.id === made.id)), 5000, 'the deletion was never sent after the restart');
      await waitFor(() => tombstones(again).length === 0);
    } finally { await again?.stop(); await srv.stop(); }
  });

  test('tombstones older than 90 days are dropped', async () => {
    const c = await fresh();
    try {
      await exam(c);
      await waitFor(() => fake.exams().length);
      fake.down = true;
      exec(srv, 'INSERT INTO exam_tombstones (id, user_id, deleted_at) VALUES (?, 1, ?)', 'ancient', Date.now() - 91 * DAY);
      exec(srv, 'INSERT INTO exam_tombstones (id, user_id, deleted_at) VALUES (?, 1, ?)', 'recent', Date.now() - 89 * DAY);
      fake.down = false;
      await waitFor(() => tombstones(srv).every(t => t.id !== 'ancient') && fake.exams().some(b => b.deleted.some(d => d.id === 'recent')));
      assert.equal(fake.exams().some(b => b.deleted.some(d => d.id === 'ancient')), false);
    } finally { await srv.stop(); }
  });

  test('each account’s deletions are remembered for that account only', async () => {
    const c = await fresh();
    try {
      const mine = (await exam(c, { name: 'Mine' })).json;
      const other = await signedIn(srv.base, visitor());
      const theirs = (await exam(other, { name: 'Theirs' })).json;
      await waitFor(() => hasSent(c.account, mine.id) && hasSent(other.account, theirs.id));
      fake.down = true;
      await other('DELETE', `/api/exams/${theirs.id}`);
      const ownerOf = id => query(srv, 'SELECT u.tidal_account_id AS a FROM exam_tombstones t JOIN users u ON u.id = t.user_id WHERE t.id = ?', id)[0]?.a;
      assert.equal(ownerOf(theirs.id), other.account.id, 'the tombstone is theirs');
      fake.down = false;
      await waitFor(() => callsFor(other.account, 'exams').some(x => x.body.deleted.some(d => d.id === theirs.id)), 5000, 'their deletion never went to Tidal');
      await waitFor(() => tombstones(srv).length === 0);
      // Mine are never told about theirs, and theirs never carry mine.
      assert.equal(callsFor(c.account, 'exams').some(x => JSON.stringify(x.body).includes(theirs.id)), false);
      assert.equal(callsFor(other.account, 'exams').some(x => JSON.stringify(x.body).includes(mine.id)), false);
      assert.equal(callsFor(c.account, 'exams').some(x => x.body.deleted.length), false);
    } finally { await srv.stop(); }
  });

  test('an exam id another account has deleted is never taken over: not by a restore, not by a deletion', async () => {
    const a = await fresh();
    try {
      const gone = (await exam(a, { name: 'Gone' })).json;
      const b = await signedIn(srv.base, visitor());   // before Tidal goes down: signing in needs it
      await waitFor(() => hasSent(a.account, gone.id));
      fake.down = true;
      await a('DELETE', `/api/exams/${gone.id}`);
      const ownerOf = id => query(srv, 'SELECT u.tidal_account_id AS a FROM exam_tombstones t JOIN users u ON u.id = t.user_id WHERE t.id = ?', id)[0]?.a;
      assert.equal(ownerOf(gone.id), a.account.id, 'the tombstone is the first account’s');

      // Another account restores a backup that holds that id: it gets an id of its own.
      const backup = { format: 'getflashed-backup', version: 1, exams: [{ id: gone.id, name: 'Same id', examAt: later(), createdAt: 1 }] };
      const restored = await b('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(restored.status, 200, restored.text);
      const bUser = query(srv, 'SELECT id FROM users WHERE tidal_account_id = ?', b.account.id)[0].id;
      const mine = query(srv, 'SELECT id FROM exams WHERE user_id = ?', bUser);
      assert.equal(mine.length, 1);
      assert.notEqual(mine[0].id, gone.id, 'the id was not kept');
      assert.equal(ownerOf(gone.id), a.account.id, 'the restore left the tombstone alone');

      // Even a row that got the id some other way (by hand here) cannot take the tombstone by being deleted.
      exec(srv, `INSERT INTO exams (id, user_id, name, location, notes, exam_at, duration_min, created_at, kind, updated_at)
        VALUES (?, ?, 'Planted', '', '', ?, NULL, 1, 'exam', 1)`, gone.id, bUser, later());
      assert.equal((await b('DELETE', `/api/exams/${gone.id}`)).status, 200);
      assert.equal(ownerOf(gone.id), a.account.id, 'a deletion by another account left the tombstone alone');
      assert.equal(query(srv, 'SELECT COUNT(*) AS n FROM exam_tombstones WHERE id = ?', gone.id)[0].n, 1);

      // The first account's deletion still goes to Tidal.
      fake.down = false;
      await waitFor(() => callsFor(a.account, 'exams').some(x => x.body.deleted.some(d => d.id === gone.id)), 5000, 'the deletion never went to Tidal');
    } finally { await srv.stop(); }
  });

  test('each account syncs with its own grant', async () => {
    const a = await fresh();
    try {
      const b = await signedIn(srv.base, visitor());
      const deckA = (await a('POST', '/api/decks', { name: 'Alpha' })).json;
      const deckB = (await b('POST', '/api/decks', { name: 'Beta' })).json;
      const examA = (await exam(a, { name: 'Exam A' })).json;
      const examB = (await exam(b, { name: 'Exam B' })).json;
      const seen = (account, route, id) => callsFor(account, route).some(x => JSON.stringify(x.body).includes(id));
      await waitFor(() => seen(a.account, 'subjects', deckA.id) && seen(a.account, 'exams', examA.id)
        && seen(b.account, 'subjects', deckB.id) && seen(b.account, 'exams', examB.id), 5000, 'a round for each account never arrived');
      for (const route of ['subjects', 'exams']) {
        for (const [me, you, mine, theirs] of [[a, b, [deckA.id, examA.id], [deckB.id, examB.id]], [b, a, [deckB.id, examB.id], [deckA.id, examA.id]]]) {
          const calls = callsFor(me.account, route);
          assert.ok(calls.length > 0);
          assert.equal(calls.every(x => fake.grantsOf(me.account.id).includes(x.grant)), true, 'the account’s own grant on every call');
          assert.equal(calls.some(x => theirs.some(id => JSON.stringify(x.body).includes(id))), false, `${route}: nothing of ${you.account.username}’s in ${me.account.username}’s bodies`);
        }
      }
      assert.equal(lastGrant(a.account) !== lastGrant(b.account), true);
    } finally { await srv.stop(); }
  });

  test('one account failing doesn’t stop the others', async () => {
    const a = await fresh();
    try {
      const b = await signedIn(srv.base, visitor());
      await a('POST', '/api/decks', { name: 'Zebra' });
      await b('POST', '/api/decks', { name: 'Yak' });
      await waitFor(() => callsFor(b.account, 'subjects').length >= 2);
      fake.failFor.add(a.account.id);
      const failedBefore = callsFor(a.account, 'subjects').length;
      const before = callsFor(b.account, 'exams').length;
      await waitFor(() => callsFor(b.account, 'exams').length >= before + 3, 5000, 'the other account’s rounds stopped');
      assert.ok(callsFor(a.account, 'subjects').length > failedBefore, 'the failing account was still tried');
      const warnings = srv.output().split('\n').filter(l => /could not sync with Tidal/.test(l));
      assert.equal(warnings.length, 1, warnings.join('\n'));
      assert.match(warnings[0], new RegExp(`Account ${query(srv, 'SELECT id FROM users WHERE tidal_account_id = ?', a.account.id)[0].id}:`));
      assert.doesNotMatch(srv.output(), /Zebra|Yak/);
      // And back again: one line says so.
      fake.failFor.clear();
      await waitFor(() => /syncing with Tidal again/.test(srv.output()), 5000, 'the recovery was not logged');
    } finally { await srv.stop(); }
  });

  test('accounts unused for 30 days are left out until their next request', async () => {
    const a = await fresh();
    try {
      const b = await signedIn(srv.base, visitor());
      await a('POST', '/api/decks', { name: 'Alpha' });
      await waitFor(() => callsFor(a.account, 'subjects').length >= 1 && callsFor(b.account, 'subjects').length >= 1);
      exec(srv, 'UPDATE users SET active_at = ? WHERE tidal_account_id = ?', Date.now() - 31 * DAY, a.account.id);
      // Let a round that was already on its way finish, then count.
      await waitFor(() => callsFor(b.account, 'exams').length >= 2);
      const settledAt = callsFor(a.account, 'subjects').length + callsFor(a.account, 'exams').length;
      const markB = callsFor(b.account, 'subjects').length;
      await waitFor(() => callsFor(b.account, 'subjects').length >= markB + 3, 5000, 'the active account stopped too');
      const stillA = callsFor(a.account, 'subjects').length + callsFor(a.account, 'exams').length;
      assert.ok(stillA <= settledAt + 2, `an unused account was synced (${settledAt} -> ${stillA})`);
      const frozen = stillA;
      // Its next request brings it back.
      assert.equal((await a('GET', '/api/me')).status, 200);
      await waitFor(() => callsFor(a.account, 'subjects').length + callsFor(a.account, 'exams').length > frozen, 5000, 'the account never came back');
    } finally { await srv.stop(); }
  });

  test('a grant refusal during sync signs the account out', async () => {
    // No status check can do this here: the next one is an hour away.
    const a = await fresh({ TIDAL_CHECK_EVERY_MS: '3600000' });
    try {
      const b = await signedIn(srv.base, visitor());
      assert.equal((await a('GET', '/api/decks')).status, 200);
      await waitFor(() => callsFor(a.account, 'subjects').length >= 1);
      fake.endGrants(a.account.id, 'revoked');
      await waitFor(async () => (await a('GET', '/api/decks')).status === 401, 5000, 'the account was never signed out');
      assert.equal(query(srv, 'SELECT tidal_grant_enc FROM users WHERE tidal_account_id = ?', a.account.id)[0].tidal_grant_enc, null);
      assert.equal((await b('GET', '/api/decks')).status, 200);
      const markB = callsFor(b.account, 'subjects').length;
      const markA = callsFor(a.account, 'subjects').length;
      await waitFor(() => callsFor(b.account, 'subjects').length >= markB + 2);
      assert.equal(callsFor(a.account, 'subjects').length, markA, 'nothing more is sent for a signed-out account');
    } finally { await srv.stop(); }
  });

  test('a deleted account stops syncing at once', async () => {
    const a = await fresh({ DELETED_CHECK_EVERY_MS: '300', TIDAL_CHECK_EVERY_MS: '3600000' });
    try {
      const b = await signedIn(srv.base, visitor());
      await waitFor(() => callsFor(a.account, 'subjects').length >= 1 && callsFor(b.account, 'subjects').length >= 1);
      fake.deleteAccount(a.account.id);
      await waitFor(() => query(srv, 'SELECT tidal_deleted_at FROM users WHERE tidal_account_id = ?', a.account.id)[0].tidal_deleted_at !== null, 5000, 'the deletion was never noticed');
      await new Promise(r => setTimeout(r, 300));
      const markA = fake.calls.filter(x => x.accountId === a.account.id && (x.route === 'subjects' || x.route === 'exams')).length;
      const markB = callsFor(b.account, 'subjects').length;
      await waitFor(() => callsFor(b.account, 'subjects').length >= markB + 2);
      assert.equal(fake.calls.filter(x => x.accountId === a.account.id && (x.route === 'subjects' || x.route === 'exams')).length, markA);
    } finally { await srv.stop(); }
  });

  test('actions for another account’s decks are dropped', async () => {
    const a = await fresh();
    try {
      const b = await signedIn(srv.base, visitor());
      const deckA = (await a('POST', '/api/decks', { name: 'Alpha' })).json;
      const deckB = (await b('POST', '/api/decks', { name: 'Beta' })).json;
      await waitFor(() => callsFor(a.account, 'subjects').length >= 1 && callsFor(b.account, 'subjects').length >= 1);
      let sent = false;
      fake.subjectReply = (body, id) => {
        if (id !== a.account.id || sent) return {};
        sent = true;
        return {
          update: [{ id: deckB.id, name: 'Hacked', color: null, updatedAt: Date.now() + 1000 }],
          remove: [{ id: deckB.id }],
          create: [{ id: deckB.id, name: 'Stolen', color: null, updatedAt: Date.now() }],
        };
      };
      await waitFor(() => /dropped 3 actions/.test(srv.output()), 5000, 'the actions were never answered');
      assert.deepEqual((await b('GET', '/api/decks')).json.map(d => [d.id, d.name]), [[deckB.id, 'Beta']]);
      assert.deepEqual((await a('GET', '/api/decks')).json.map(d => [d.id, d.name]), [[deckA.id, 'Alpha']]);
      assert.doesNotMatch(srv.output(), /Hacked|Stolen|Alpha|Beta/);
    } finally { await srv.stop(); }
  });

  test('exam actions are checked too', async () => {
    const a = await fresh();
    try {
      const b = await signedIn(srv.base, visitor());
      const deckB = (await b('POST', '/api/decks', { name: 'Beta' })).json;
      const examB = (await exam(b, { name: 'Theirs' })).json;
      await waitFor(() => callsFor(a.account, 'exams').length >= 1 && callsFor(b.account, 'exams').some(x => x.body.items.some(i => i.id === examB.id)));
      let sent = false;
      fake.reply = (body, id) => {
        if (id !== a.account.id || sent) return {};
        sent = true;
        return {
          create: [
            item({ id: 'x-party', kind: 'party', name: 'Party' }),
            item({ id: 'x-long', name: 'n'.repeat(201) }),
            item({ id: 'x-ok', name: 'Valid', subjectItemId: deckB.id }),
            item({ id: examB.id, name: 'Taken over', updatedAt: Date.now() }),
          ],
          update: [item({ id: examB.id, name: 'Rewritten', updatedAt: Date.now() })],
          remove: [examB.id],
        };
      };
      await waitFor(() => /dropped 5 actions/.test(srv.output()), 5000, 'the actions were never answered');
      const mine = (await a('GET', '/api/exams')).json;
      assert.deepEqual(mine.map(e => [e.id, e.subjectDeckId]), [['x-ok', null]]);
      const theirs = (await b('GET', '/api/exams')).json;
      assert.deepEqual(theirs.map(e => [e.id, e.name]), [[examB.id, 'Theirs']]);
      assert.doesNotMatch(srv.output(), /Party|Valid|Theirs|Rewritten|Taken over/);
    } finally { await srv.stop(); }
  });

  test('a tick is sent to Tidal, and comes back in step', async () => {
    const c = await fresh();
    try {
      const cw = (await exam(c, { name: 'Essay', kind: 'coursework' })).json;
      await waitFor(() => sentItem(cw.id));
      assert.equal(sentItem(cw.id).doneAt, null);
      const { doneAt, updatedAt } = (await c('POST', `/api/exams/${cw.id}/done`, { done: true })).json;
      await waitFor(() => sentItem(cw.id)?.doneAt === doneAt, 4000, 'the tick was never sent');
      assert.equal(sentItem(cw.id).updatedAt, updatedAt);
    } finally { await srv.stop(); }
  });

  test('Tidal’s doneAt is taken when it is there, kept when the key is missing, and cleared by null', async () => {
    const c = await fresh();
    try {
      const cw = (await exam(c, { name: 'Essay', kind: 'coursework' })).json;
      await waitFor(() => sentItem(cw.id));
      const { doneAt } = (await c('POST', `/api/exams/${cw.id}/done`, { done: true })).json;
      await waitFor(() => sentItem(cw.id)?.doneAt === doneAt);
      const next = () => examRow(srv, cw.id).updated_at + 5000;
      const send = async (over, until) => {
        once(() => ({ update: [item({ id: cw.id, kind: 'coursework', name: 'Essay', at: cw.examAt, createdAt: cw.createdAt, updatedAt: next(), ...over })] }));
        await waitFor(until, 4000, `not applied: ${JSON.stringify(over)}`);
      };
      // No doneAt key (an older GetFlashed or Tidal): the tick stays.
      await send({ name: 'Renamed' }, () => examRow(srv, cw.id).name === 'Renamed');
      assert.equal(examRow(srv, cw.id).done_at, doneAt);
      await send({ name: 'Cleared', doneAt: null }, () => examRow(srv, cw.id).name === 'Cleared');
      assert.equal(examRow(srv, cw.id).done_at, null);
      await send({ name: 'Ticked', doneAt: 5555 }, () => examRow(srv, cw.id).name === 'Ticked');
      assert.equal(examRow(srv, cw.id).done_at, 5555);
      assert.equal((await c('GET', '/api/exams')).json.find(e => e.id === cw.id).doneAt, 5555);
      // An exam never ends up done, whatever Tidal says.
      await send({ kind: 'exam', name: 'Now an exam', doneAt: 7000 }, () => examRow(srv, cw.id).name === 'Now an exam');
      assert.deepEqual([examRow(srv, cw.id).kind, examRow(srv, cw.id).done_at], ['exam', null]);
      // A bad one drops the whole action.
      const before = examRow(srv, cw.id);
      for (const bad of [-1, 0, 'soon', '5', true, {}]) {
        once(() => ({ update: [item({ id: cw.id, kind: 'coursework', name: 'Bad', at: cw.examAt, updatedAt: next(), doneAt: bad })] }));
        await new Promise(r => setTimeout(r, 450));
      }
      assert.deepEqual(examRow(srv, cw.id), before);
      assert.match(srv.output(), /dropped 1 action/);
    } finally { await srv.stop(); }
  });

  test('a coursework created by Tidal carries its doneAt; an exam never does', async () => {
    const c = await fresh();
    try {
      once(() => ({
        create: [
          item({ id: 'tidal-done', kind: 'coursework', name: 'Done essay', doneAt: 4242, updatedAt: 3000 }),
          item({ id: 'tidal-open', kind: 'coursework', name: 'Open essay', updatedAt: 3000 }),
          item({ id: 'tidal-nullish', kind: 'coursework', name: 'Null essay', doneAt: null, updatedAt: 3000 }),
          item({ id: 'tidal-exam', kind: 'exam', name: 'Odd exam', doneAt: 4242, updatedAt: 3000 }),
        ],
      }));
      await waitFor(async () => (await c('GET', '/api/exams')).json.length === 4);
      const byId = Object.fromEntries((await c('GET', '/api/exams')).json.map(e => [e.id, e.doneAt]));
      assert.deepEqual(byId, { 'tidal-done': 4242, 'tidal-open': null, 'tidal-nullish': null, 'tidal-exam': null });
      // A repeated create without the key (an upsert) keeps the tick.
      once(() => ({ create: [item({ id: 'tidal-done', kind: 'coursework', name: 'Done essay v2', updatedAt: 3500 })] }));
      await waitFor(() => examRow(srv, 'tidal-done').name === 'Done essay v2');
      assert.equal(examRow(srv, 'tidal-done').done_at, 4242);
    } finally { await srv.stop(); }
  });

  test('the timer goes to the signed-in account', async () => {
    const a = await fresh();
    try {
      const b = await signedIn(srv.base, visitor());
      const top = (await a('POST', '/api/decks', { name: 'Maths' })).json;
      const sub = (await a('POST', '/api/decks', { name: 'Algebra', parentId: top.id })).json;
      const theirs = (await b('POST', '/api/decks', { name: 'Beta' })).json;
      fake.calls.length = 0;
      assert.equal((await a('GET', '/api/tidal')).status, 200);
      const read = fake.calls.find(x => x.route === 'timer');
      assert.deepEqual([read.accountId, read.grant], [a.account.id, lastGrant(a.account)]);
      fake.calls.length = 0;
      // Whatever the browser says about the app or the item, it is flashcards and A's own top deck.
      assert.equal((await a('POST', '/api/tidal', { action: 'start', deckId: sub.id, app: 'notes', itemId: theirs.id })).status, 200);
      const start = fake.calls.find(x => x.route === 'timer' && x.body);
      assert.deepEqual([start.accountId, start.grant, start.body.app, start.body.action, start.body.itemId], [a.account.id, lastGrant(a.account), 'flashcards', 'start', top.id]);
      assert.equal(start.body.detail, 'Algebra');
      fake.calls.length = 0;
      const refused = await a('POST', '/api/tidal', { action: 'start', deckId: theirs.id });
      assert.deepEqual([refused.status, refused.json], [404, { error: 'Deck not found' }]);
      assert.equal(fake.calls.some(x => x.body?.itemId === theirs.id), false);
      // And B’s own timer is B’s.
      assert.equal((await b('GET', '/api/tidal')).status, 200);
      assert.equal(fake.calls.findLast(x => x.route === 'timer').accountId, b.account.id);
    } finally { await srv.stop(); }
  });

  test('round applies create, update and remove', async () => {
    const c = await fresh();
    try {
      const deck = (await c('POST', '/api/decks', { name: 'Maths' })).json;
      const keep = (await exam(c, { name: 'Keep' })).json;
      const drop = (await exam(c, { name: 'Drop' })).json;
      await waitFor(() => sentItem(drop.id));
      const at = later();
      once(() => ({
        create: [
          item({ id: 'tidal-cw', kind: 'coursework', name: 'Essay', subjectItemId: deck.id, at, location: 'ignored', durationMin: 30, updatedAt: 4444 }),
          item({ id: 'tidal-2', name: 'Second', subjectItemId: 'not-a-deck', updatedAt: 3333 }),
        ],
        update: [item({ id: keep.id, name: 'Renamed', at, location: 'Hall 2', durationMin: 60, createdAt: keep.createdAt, updatedAt: keep.updatedAt + 5000 })],
        remove: [drop.id],
      }));
      await waitFor(async () => (await c('GET', '/api/exams')).json.some(e => e.id === 'tidal-cw'));
      const byId = Object.fromEntries((await c('GET', '/api/exams')).json.map(e => [e.id, e]));
      assert.deepEqual(Object.keys(byId).sort(), [keep.id, 'tidal-2', 'tidal-cw'].sort());
      assert.deepEqual(
        [byId['tidal-cw'].kind, byId['tidal-cw'].location, byId['tidal-cw'].durationMin, byId['tidal-cw'].subjectDeckId, byId['tidal-cw'].updatedAt, byId['tidal-cw'].createdAt],
        ['coursework', '', null, deck.id, 4444, 1000]);
      assert.equal(byId['tidal-2'].subjectDeckId, null);   // not a top-level deck of this account
      // The update keeps Tidal's updatedAt exactly, so both sides agree.
      assert.deepEqual([byId[keep.id].name, byId[keep.id].examAt, byId[keep.id].updatedAt], ['Renamed', at, keep.updatedAt + 5000]);
      assert.equal(tombstones(srv).length, 0, 'a removal Tidal asked for is not reported back');
      await waitFor(() => sentItem(keep.id)?.updatedAt === keep.updatedAt + 5000);
      assert.equal(fake.exams().at(-1).items.some(i => i.id === drop.id), false);
      // A repeated create is an upsert, not an error or a duplicate.
      once(() => ({ create: [item({ id: 'tidal-cw', kind: 'coursework', name: 'Essay v2', updatedAt: 4444 })] }));
      await waitFor(async () => (await c('GET', '/api/exams')).json.find(e => e.id === 'tidal-cw').name === 'Essay v2');
      assert.equal((await c('GET', '/api/exams')).json.length, 3);
    } finally { await srv.stop(); }
  });

  test('a change made during a round wins over the reply, which the next round sorts out', async () => {
    const c = await fresh();
    try {
      const x = (await exam(c, { name: 'X' })).json;
      const y = (await exam(c, { name: 'Y' })).json;
      const w = (await exam(c, { name: 'W' })).json;
      await waitFor(() => sentItem(w.id));
      let release;
      const gate = new Promise(r => { release = r; });
      const reply = {
        update: [item({ id: x.id, name: 'X from Tidal', createdAt: x.createdAt, updatedAt: x.updatedAt + 10 })],
        remove: [y.id, w.id],
        create: [item({ id: 'ghost', name: 'Ghost', updatedAt: 9000 })],
      };
      let started = false;
      fake.reply = async () => { if (started) return {}; started = true; await gate; return reply; };
      await waitFor(() => started);
      // Edits after the snapshot was taken, and a tombstone Tidal wasn't told about.
      await c('PUT', `/api/exams/${x.id}`, { name: 'X edited', examAt: x.examAt });
      await c('PUT', `/api/exams/${y.id}`, { name: 'Y edited', examAt: y.examAt });
      exec(srv, 'INSERT INTO exam_tombstones (id, user_id, deleted_at) VALUES (?, 1, ?)', 'ghost', Date.now());
      release();
      await waitFor(async () => (await c('GET', '/api/exams')).json.some(e => e.id === 'ghost'));
      const byId = Object.fromEntries((await c('GET', '/api/exams')).json.map(e => [e.id, e]));
      assert.equal(byId[x.id].name, 'X edited');
      assert.equal(byId[y.id].name, 'Y edited');
      assert.equal(byId[w.id], undefined);
      assert.equal(tombstones(srv).some(t => t.id === 'ghost'), false, 'a create clears a local tombstone for the id');
    } finally { await srv.stop(); }
  });

  test('deck link is unchanged by a sync', async () => {
    const c = await fresh();
    try {
      const made = (await exam(c, { name: 'Final' })).json;
      const deck = (await c('POST', '/api/decks', { name: 'Biology', examId: made.id })).json;
      await waitFor(() => sentItem(made.id));
      const examIdOf = async () => (await c('GET', '/api/decks')).json.find(d => d.id === deck.id).examId;
      assert.equal(await examIdOf(), made.id);
      const at = made.examAt + 7 * DAY;
      once(() => ({
        update: [item({ id: made.id, name: 'Final (moved)', at, createdAt: made.createdAt, updatedAt: made.updatedAt + 100 })],
        create: [item({ id: 'unrelated', name: 'Elsewhere', subjectItemId: deck.id })],
      }));
      await waitFor(async () => (await c('GET', '/api/exams')).json.some(e => e.id === 'unrelated'));
      assert.equal((await c('GET', '/api/exams')).json.find(e => e.id === made.id).examAt, at);
      assert.equal(await examIdOf(), made.id);
      assert.equal((await c('GET', '/api/exams')).json.find(e => e.id === 'unrelated').subjectDeckId, deck.id);
      assert.equal(await examIdOf(), made.id, 'a subject on an exam never becomes the deck’s exam');
      // Removing the exam does unlink the deck: that is the existing trigger.
      once(() => ({ remove: [made.id] }));
      await waitFor(async () => (await examIdOf()) === null);
    } finally { await srv.stop(); }
  });

  test('coursework never drives a deck’s schedule, however it became coursework', async () => {
    const c = await fresh();
    try {
      const made = (await exam(c, { name: 'Final' })).json;
      const deck = (await c('POST', '/api/decks', { name: 'Biology', examId: made.id })).json;
      const mine = async () => (await c('GET', '/api/decks')).json.find(d => d.id === deck.id);
      assert.equal((await mine()).effectiveExamId, made.id);
      await waitFor(() => sentItem(made.id));
      // Tidal turns it into coursework: the link isn't ours to remove, but it no longer counts.
      once(() => ({ update: [item({ id: made.id, kind: 'coursework', name: 'Final', at: made.examAt, createdAt: made.createdAt, updatedAt: made.updatedAt + 10 })] }));
      await waitFor(() => examRow(srv, made.id).kind === 'coursework');
      assert.deepEqual([(await mine()).examId, (await mine()).effectiveExamId, (await mine()).examPace], [made.id, null, null]);
      // Doing it here lets go of the deck.
      const other = (await exam(c, { name: 'Quiz' })).json;
      await c('PUT', `/api/decks/${deck.id}`, { name: 'Biology', description: '', examId: other.id });
      await c('PUT', `/api/exams/${other.id}`, { name: 'Quiz', examAt: other.examAt, kind: 'coursework' });
      assert.equal((await mine()).examId, null);
    } finally { await srv.stop(); }
  });

  test('a deck whose exam became coursework can still be edited', async () => {
    const c = await fresh();
    try {
      const made = (await exam(c, { name: 'Final' })).json;
      const deck = (await c('POST', '/api/decks', { name: 'Biology', examId: made.id })).json;
      await waitFor(() => sentItem(made.id));
      once(() => ({ update: [item({ id: made.id, kind: 'coursework', name: 'Final', at: made.examAt, createdAt: made.createdAt, updatedAt: made.updatedAt + 10 })] }));
      await waitFor(() => examRow(srv, made.id).kind === 'coursework');
      // The editor sends the deck's exam back with every save: a plain rename must go through.
      const renamed = await c('PUT', `/api/decks/${deck.id}`, { name: 'Biology 2', description: '', examId: made.id });
      assert.equal(renamed.status, 200, renamed.text);
      const now = (await c('GET', '/api/decks')).json.find(d => d.id === deck.id);
      assert.deepEqual([now.name, now.examId], ['Biology 2', made.id]);
      // But coursework is still refused for a deck that isn't already linked to it.
      const other = (await c('POST', '/api/decks', { name: 'Chemistry' })).json;
      assert.equal((await c('PUT', `/api/decks/${other.id}`, { name: 'Chemistry', description: '', examId: made.id })).status, 400);
      assert.equal((await c('POST', '/api/decks', { name: 'New', examId: made.id })).status, 400);
      // Clearing the link still works.
      assert.equal((await c('PUT', `/api/decks/${deck.id}`, { name: 'Biology 2', description: '', examId: null })).status, 200);
      assert.equal((await c('GET', '/api/decks')).json.find(d => d.id === deck.id).examId, null);
    } finally { await srv.stop(); }
  });

  test('a sync that moves the date clears reminded_at', async () => {
    const c = await fresh();
    try {
      const made = (await exam(c)).json;
      await waitFor(() => sentItem(made.id));
      exec(srv, 'UPDATE exams SET reminded_at = 99 WHERE id = ?', made.id);
      const patch = over => item({ id: made.id, name: made.name, at: made.examAt, createdAt: made.createdAt, location: '', durationMin: null, ...over });
      once(() => ({ update: [patch({ updatedAt: made.updatedAt + 10, notes: 'same date' })] }));
      await waitFor(() => examRow(srv, made.id).notes === 'same date');
      assert.equal(examRow(srv, made.id).reminded_at, 99);
      once(() => ({ update: [patch({ updatedAt: made.updatedAt + 20, at: made.examAt + DAY })] }));
      await waitFor(() => examRow(srv, made.id).exam_at === made.examAt + DAY);
      assert.equal(examRow(srv, made.id).reminded_at, null);
    } finally { await srv.stop(); }
  });

  test('restore into a syncing account keeps ids and deletes nothing in Tidal', async () => {
    const c = await fresh();
    try {
      const top = (await c('POST', '/api/decks', { name: 'Maths' })).json;
      const other = (await c('POST', '/api/decks', { name: 'Physics' })).json;
      const e1 = (await exam(c, { name: 'One', subjectDeckId: top.id })).json;
      const e2 = (await exam(c, { name: 'Two' })).json;
      await waitFor(() => sentItem(e2.id));
      const backup = (await c('GET', '/api/account/export')).json;
      const e3 = (await exam(c, { name: 'Three' })).json;
      const gone = (await c('POST', '/api/decks', { name: 'Chemistry' })).json;
      await waitFor(() => sentItem(e3.id));
      // The backup no longer has Two or Physics.
      backup.exams = backup.exams.filter(e => e.id !== e2.id);
      backup.decks = backup.decks.filter(d => d.id !== other.id);
      const sentBefore = fake.calls.length;
      const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(r.status, 200, r.text);

      const now = (await c('GET', '/api/exams')).json;
      assert.deepEqual(now.map(e => e.id), [e1.id]);
      assert.equal(now[0].updatedAt, e1.updatedAt, 'nothing is stamped on a restored row');
      assert.equal(now[0].subjectDeckId, top.id);
      assert.deepEqual((await c('GET', '/api/decks')).json.map(d => d.id), [top.id]);

      // The next rounds run; none of them reports a deletion, for exams or for decks.
      await waitFor(() => fake.calls.slice(sentBefore).filter(x => x.route === 'exams').length >= 2);
      await new Promise(r => setTimeout(r, 400));
      const after = fake.calls.slice(sentBefore);
      assert.deepEqual(after.filter(x => x.route === 'exams').flatMap(x => x.body.deleted), []);
      assert.deepEqual(after.filter(x => x.route === 'subjects').flatMap(x => x.body.deleted), []);
      assert.deepEqual(tombstones(srv), []);
      assert.equal(after.some(x => x.route === 'exams' && x.body.items.some(i => i.id === e1.id && i.updatedAt !== e1.updatedAt)), false);

      // Another account restoring the same backup gets new ids (these are taken), and the first account's data stays as it was.
      const second = await signedIn(srv.base, visitor());
      const into = await second('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(into.status, 200, into.text);
      const copy = (await second('GET', '/api/exams')).json;
      assert.deepEqual([copy.length, copy[0].id !== e1.id], [1, true]);
      assert.deepEqual((await c('GET', '/api/exams')).json.map(e => e.id), [e1.id]);
      assert.deepEqual((await c('GET', '/api/decks')).json.map(d => d.id), [top.id]);
    } finally { await srv.stop(); }
  });
});

// The real Tidal behind the fake's bridge: GetFlashed signs in and syncs through the fake exactly as it does with Tidal, and the
// fake passes the admin's timer, subject and exam calls on to the real server with its old sync key. So these run as the admin
// (`bridge.admin`), and Tidal's own page (`tidal.api`) is the other side.
describe('syncing with the real Tidal', { skip: !tidalAvailable && 'the Tidal source (../tidal) is not here' }, () => {
  async function rig(env = {}, dataDir, { through } = {}) {
    const tidal = await startTidal();
    const bridge = await startFakeTidal({ forward: { url: tidal.url, key: tidal.key } });
    let gate = null;
    let srv;
    try {
      // `through` puts something between GetFlashed and the bridge (a gate that can be switched off).
      if (through) gate = await through(bridge.url);
      srv = await startServer({ ...syncEnv, ...(gate ? { TIDAL_URL: gate.url } : {}), ...env }, dataDir, { tidal: bridge });
    } catch (err) {
      await gate?.close(); await bridge.close(); await tidal.stop();
      throw err;
    }
    return { tidal, srv, gate, stop: async () => { await srv.stop(); await gate?.close(); await bridge.close(); await tidal.stop(); } };
  }
  const liveSubjects = async t => (await t.state()).subjects.filter(s => !s.deletedAt);
  const tidalExam = async (t, id) => (await t.state()).exams.find(e => e.id === id);
  const settled = (ms = 700) => new Promise(r => setTimeout(r, ms));

  test('adopts local exams, brings Tidal’s in, and links subjects in the right order', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      // Deck and exam made back to back: Tidal must know the subject before it first sees the exam.
      const deck = (await c('POST', '/api/decks', { name: 'Physics' })).json;
      const mine = (await exam(c, { name: 'Mechanics', subjectDeckId: deck.id, location: 'Hall A' })).json;
      await waitFor(async () => (await tidalExam(tidal, mine.id)), 5000, 'Tidal never adopted the exam');
      const adopted = await tidalExam(tidal, mine.id);
      const subject = (await liveSubjects(tidal)).find(s => s.name === 'Physics');
      assert.ok(subject, 'the deck became a subject');
      assert.deepEqual([adopted.subjectId, adopted.updatedAt, adopted.location, adopted.kind], [subject.id, mine.updatedAt, 'Hall A', 'exam']);

      // And the other way: a subject and a piece of coursework made in Tidal.
      await tidal.api('POST', '/subjects', { name: 'Maths' });
      const maths = (await liveSubjects(tidal)).find(s => s.name === 'Maths');
      await tidal.api('POST', '/exams', { name: 'Problem set', kind: 'coursework', at: later(), subjectId: maths.id, location: 'ignored' });
      const theirs = (await tidal.state()).exams.find(e => e.name === 'Problem set');
      await waitFor(async () => (await c('GET', '/api/exams')).json.some(e => e.id === theirs.id), 5000, 'the coursework never arrived');
      const got = (await c('GET', '/api/exams')).json.find(e => e.id === theirs.id);
      const mathsDeck = (await c('GET', '/api/decks')).json.find(d => d.name === 'Maths');
      assert.deepEqual([got.kind, got.subjectDeckId, got.updatedAt, got.location], ['coursework', mathsDeck.id, theirs.updatedAt, '']);
    } finally { await stop(); }
  });

  test('the newest edit wins in either app and the two then agree', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      const made = (await exam(c, { name: 'Start' })).json;
      await waitFor(() => tidalExam(tidal, made.id));
      await c('PUT', `/api/exams/${made.id}`, { name: 'From GetFlashed', examAt: made.examAt });
      await waitFor(async () => (await tidalExam(tidal, made.id)).name === 'From GetFlashed');
      await settled(10);
      assert.equal((await tidal.api('PATCH', `/exams/${made.id}`, { name: 'From Tidal' })).status, 200);
      await waitFor(async () => (await c('GET', '/api/exams')).json[0].name === 'From Tidal');
      assert.equal((await c('GET', '/api/exams')).json[0].updatedAt, (await tidalExam(tidal, made.id)).updatedAt);
      // Nothing flips back and forth afterwards.
      const stamp = examRow(srv, made.id).updated_at;
      await settled(1000);
      assert.deepEqual([examRow(srv, made.id).updated_at, examRow(srv, made.id).name, (await tidalExam(tidal, made.id)).name], [stamp, 'From Tidal', 'From Tidal']);
    } finally { await stop(); }
  });

  test('coursework ticked or unticked in either app is the same in both, an edit in the other keeps it, and it settles', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      const work = (await exam(c, { name: 'Lab report', kind: 'coursework' })).json;
      await waitFor(() => tidalExam(tidal, work.id), 5000, 'Tidal never adopted the coursework');
      // Ticked here: Tidal takes the same time with the same stamp.
      const ticked = (await c('POST', `/api/exams/${work.id}/done`, { done: true })).json;
      assert.equal(typeof ticked.doneAt, 'number');
      await waitFor(async () => (await tidalExam(tidal, work.id)).doneAt === ticked.doneAt, 5000, 'the tick never reached Tidal');
      assert.equal((await tidalExam(tidal, work.id)).updatedAt, ticked.updatedAt);
      // Unticked in Tidal: the explicit null comes down and clears it here.
      await settled(10);
      assert.equal((await tidal.api('PATCH', `/exams/${work.id}`, { done: false })).status, 200);
      await waitFor(() => examRow(srv, work.id).done_at === null, 5000, 'the untick never came down');
      assert.equal(examRow(srv, work.id).updated_at, (await tidalExam(tidal, work.id)).updatedAt);
      // Ticked in Tidal, then renamed here once the tick has arrived: the rename carries the tick, so Tidal stays done.
      await settled(10);
      assert.equal((await tidal.api('PATCH', `/exams/${work.id}`, { done: true })).status, 200);
      const tidalTick = (await tidalExam(tidal, work.id)).doneAt;
      assert.equal(typeof tidalTick, 'number');
      await waitFor(() => examRow(srv, work.id).done_at === tidalTick, 5000, 'Tidal’s tick never came down');
      assert.equal((await c('PUT', `/api/exams/${work.id}`, { name: 'Lab report, final', examAt: work.examAt })).status, 200);
      await waitFor(async () => (await tidalExam(tidal, work.id)).name === 'Lab report, final', 5000, 'the rename never reached Tidal');
      assert.equal((await tidalExam(tidal, work.id)).doneAt, tidalTick);
      // Nothing flips back and forth afterwards.
      const stamp = examRow(srv, work.id).updated_at;
      await settled(1000);
      const theirs = await tidalExam(tidal, work.id);
      assert.deepEqual([examRow(srv, work.id).updated_at, examRow(srv, work.id).done_at, theirs.updatedAt, theirs.doneAt], [stamp, tidalTick, stamp, tidalTick]);
    } finally { await stop(); }
  });

  test('a tick lost here at Tidal’s own stamp (as an older GetFlashed leaves it) comes back from Tidal', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      const work = (await exam(c, { name: 'Essay', kind: 'coursework' })).json;
      await waitFor(() => tidalExam(tidal, work.id), 5000, 'Tidal never adopted the coursework');
      await settled(10);
      assert.equal((await tidal.api('PATCH', `/exams/${work.id}`, { done: true })).status, 200);
      const done = await tidalExam(tidal, work.id);
      await waitFor(() => examRow(srv, work.id).done_at === done.doneAt && examRow(srv, work.id).updated_at === done.updatedAt, 5000, 'the tick never came down');
      // Both hold the same stamp; only the tick goes, so every round from here is a tie.
      exec(srv, 'UPDATE exams SET done_at = NULL WHERE id = ?', work.id);
      assert.equal(examRow(srv, work.id).updated_at, done.updatedAt);
      await waitFor(() => examRow(srv, work.id).done_at === done.doneAt, 5000, 'the tick never came back');
      await settled(1000);
      const theirs = await tidalExam(tidal, work.id);
      assert.deepEqual([examRow(srv, work.id).updated_at, examRow(srv, work.id).done_at, theirs.updatedAt, theirs.doneAt],
        [done.updatedAt, done.doneAt, done.updatedAt, done.doneAt]);
    } finally { await stop(); }
  });

  test('a deletion in either app sticks', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      const a = (await exam(c, { name: 'Delete here' })).json;
      const b = (await exam(c, { name: 'Delete in Tidal' })).json;
      await waitFor(async () => (await tidalExam(tidal, a.id)) && (await tidalExam(tidal, b.id)));
      await c('DELETE', `/api/exams/${a.id}`);
      await waitFor(async () => !(await tidalExam(tidal, a.id)));
      assert.equal((await tidal.api('DELETE', `/exams/${b.id}`)).status, 200);
      await waitFor(async () => (await c('GET', '/api/exams')).json.every(e => e.id !== b.id));
      await settled(1000);
      assert.deepEqual((await c('GET', '/api/exams')).json, []);
      assert.equal((await tidal.state()).exams.length, 0);
      assert.equal(tombstones(srv).length, 0, 'Tidal’s own deletion is not written back as ours');
    } finally { await stop(); }
  });

  test('restore into the synced account creates no duplicate subjects or entries', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      const top = (await c('POST', '/api/decks', { name: 'Chemistry' })).json;
      await c('POST', '/api/decks', { name: 'Acids', parentId: top.id });
      const e1 = (await exam(c, { name: 'Paper 1', subjectDeckId: top.id })).json;
      const e2 = (await exam(c, { name: 'Essay', kind: 'coursework', subjectDeckId: top.id })).json;
      await waitFor(async () => (await tidalExam(tidal, e1.id)) && (await tidalExam(tidal, e2.id)), 8000);
      const before = await tidal.state();
      const subjectsBefore = before.subjects.filter(s => !s.deletedAt).map(s => s.id).sort();
      assert.equal(subjectsBefore.length, 1);

      const backup = (await c('GET', '/api/account/export')).json;
      // Made in Tidal after the backup and already synced down: the restore must not delete it from Tidal.
      await tidal.api('POST', '/exams', { name: 'Tidal only', at: later() });
      const only = (await tidal.state()).exams.find(e => e.name === 'Tidal only');
      await waitFor(async () => (await c('GET', '/api/exams')).json.some(e => e.id === only.id), 5000, 'the Tidal-only exam never synced down');

      const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(r.status, 200, r.text);
      await waitFor(async () => (await c('GET', '/api/exams')).json.some(e => e.id === only.id), 8000, 'the Tidal-only exam did not come back');
      await settled(1500);
      assert.ok(await tidalExam(tidal, only.id), 'still in Tidal');

      const after = await tidal.state();
      assert.deepEqual(after.subjects.filter(s => !s.deletedAt).map(s => s.id).sort(), subjectsBefore, 'no duplicate subjects');
      assert.deepEqual(after.subjects.filter(s => s.deletedAt).length, 0);
      assert.deepEqual(after.exams.map(e => e.id).sort(), [e1.id, e2.id, only.id].sort());
      const local = (await c('GET', '/api/exams')).json;
      assert.deepEqual(local.map(e => e.id).sort(), [e1.id, e2.id, only.id].sort());
      for (const e of local) assert.equal(after.exams.find(x => x.id === e.id).updatedAt, e.updatedAt, 'both sides agree');
      assert.deepEqual((await c('GET', '/api/decks')).json.map(d => d.id).sort(), [top.id, backup.decks.find(d => d.name === 'Acids').id].sort());
    } finally { await stop(); }
  });

  test('a subject made after the backup survives a restore, and its deck comes back', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      await c('POST', '/api/decks', { name: 'Chemistry' });
      await waitFor(async () => (await liveSubjects(tidal)).length === 1);
      const backup = (await c('GET', '/api/account/export')).json;
      await tidal.api('POST', '/subjects', { name: 'Latin' });
      let latin;
      await waitFor(async () => (latin = (await c('GET', '/api/decks')).json.find(d => d.name === 'Latin')), 5000, 'the Latin deck never arrived');
      const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(r.status, 200, r.text);
      assert.equal((await c('GET', '/api/decks')).json.some(d => d.name === 'Latin'), false, 'the restore removed it here');
      await waitFor(async () => (await c('GET', '/api/decks')).json.some(d => d.id === latin.id), 5000, 'the Latin deck did not come back');
      await settled(1000);
      const subjects = await liveSubjects(tidal);
      assert.deepEqual(subjects.map(s => s.name).sort(), ['Chemistry', 'Latin']);
      assert.equal((await tidal.state()).subjects.some(s => s.deletedAt), false, 'nothing was deleted in Tidal');
    } finally { await stop(); }
  });

  test('a deck deleted while Tidal is unreachable, then restored, keeps its subject', async () => {
    const { tidal, srv, gate, stop } = await rig({}, undefined, { through: startGate });
    try {
      const c = await adminOn(srv);
      const deck = (await c('POST', '/api/decks', { name: 'Physics' })).json;
      await waitFor(async () => (await liveSubjects(tidal)).length === 1);
      const subjectId = (await liveSubjects(tidal))[0].id;
      const backup = (await c('GET', '/api/account/export')).json;
      gate.down = true;
      assert.equal((await c('DELETE', `/api/decks/${deck.id}`)).status, 200);
      assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 200);
      await settled(600);
      gate.down = false;
      await waitFor(() => gate.passed > 0, 4000, 'Tidal was never reached again');
      await settled(1200);
      assert.deepEqual((await liveSubjects(tidal)).map(s => s.id), [subjectId], 'the same subject, not a new one');
      assert.equal((await tidal.state()).subjects.some(s => s.deletedAt), false, 'nothing was deleted in Tidal');
      assert.deepEqual((await c('GET', '/api/decks')).json.map(d => d.id), [deck.id]);
    } finally { await stop(); }
  });

  test('an exam deleted earlier and then restored comes back in both apps, deck link included', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await adminOn(srv);
      const deck = (await c('POST', '/api/decks', { name: 'Biology' })).json;
      const made = (await exam(c, { name: 'Final', subjectDeckId: deck.id })).json;
      await c('PUT', `/api/decks/${deck.id}`, { name: 'Biology', description: '', examId: made.id });
      await waitFor(() => tidalExam(tidal, made.id));
      const backup = (await c('GET', '/api/account/export')).json;
      await settled(20);
      await c('DELETE', `/api/exams/${made.id}`);
      await waitFor(async () => !(await tidalExam(tidal, made.id)), 5000, 'Tidal never dropped the exam');
      assert.equal((await c('GET', '/api/decks')).json[0].examId, null);
      const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(r.status, 200, r.text);
      await waitFor(() => tidalExam(tidal, made.id), 5000, 'Tidal did not take the exam back');
      await settled(1500);
      const local = (await c('GET', '/api/exams')).json;
      assert.deepEqual(local.map(e => e.id), [made.id]);
      assert.equal(local[0].updatedAt, (await tidalExam(tidal, made.id)).updatedAt);
      assert.equal((await c('GET', '/api/decks')).json[0].examId, made.id);
    } finally { await stop(); }
  });
});

// A real database, copied to a temporary folder first; skipped where no copy is kept. GETFLASHED_REAL_DB says where it is
// (by default ../bench/data/getflashed/data.db beside this checkout). Rows are counted and compared as fingerprints, never printed.
// The copy may be from before migration 9 (its exams then get the migration's defaults) or after it (each row keeps its own).
const REAL_DB = process.env.GETFLASHED_REAL_DB || path.join(ROOT, '..', 'bench', 'data', 'getflashed', 'data.db');
describe('exams on a copy of the real database', () => {
  const skip = !fs.existsSync(REAL_DB) ? `no copy of the real database at ${REAL_DB}`
    : !tidalAvailable ? 'the Tidal source (../tidal) is not here' : false;
  test('existing exams and coursework are kept, and Tidal adopts each one', { skip }, async () => {
    const dir = tempDir();
    fs.copyFileSync(REAL_DB, path.join(dir, 'data.db'));
    const columns = 'id, user_id, name, location, notes, exam_at, duration_min, created_at, reminded_at';
    const read = () => {
      const db = new Database(path.join(dir, 'data.db'), { readonly: true });
      try { return db.prepare(`SELECT ${columns} FROM exams ORDER BY id`).all(); } finally { db.close(); }
    };
    const original = read();
    assert.ok(original.length > 0, 'the copy has exams to adopt');
    // From migration 9 on, each row's kind, updated_at and subject deck are its own; before it, they are the migration's defaults.
    const own = (() => {
      const db = new Database(path.join(dir, 'data.db'), { readonly: true });
      try {
        if (db.pragma('user_version', { simple: true }) < 9) return null;
        return new Map(db.prepare('SELECT id, kind, updated_at, subject_deck_id FROM exams').all().map(r => [r.id, r]));
      } finally { db.close(); }
    })();
    const expected = o => own?.get(o.id) ?? { kind: 'exam', updated_at: o.created_at, subject_deck_id: null };
    const tidal = await startTidal();
    const bridge = await startFakeTidal({ forward: { url: tidal.url, key: tidal.key } });
    let srv;
    try {
      srv = await startServer(syncEnv, dir, { tidal: bridge });
      // The one account in the copy is the admin's (migration 10); signing in as the admin starts its sync.
      await adminOn(srv);
      // Every existing exam reaches Tidal with its own id and a valid updatedAt.
      await waitFor(async () => (await tidal.state()).exams.length === original.length, 8000, 'Tidal did not adopt every exam');
      const adopted = (await tidal.state()).exams;
      assert.equal(original.every(o => adopted.some(a => a.id === o.id && a.updatedAt === expected(o).updated_at && a.name === o.name)), true);
      await srv.stop();
      const db = new Database(path.join(dir, 'data.db'), { readonly: true });
      try {
        assert.equal(db.pragma('user_version', { simple: true }) >= 9, true);
        assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
        const rows = db.prepare('SELECT id, kind, updated_at, subject_deck_id FROM exams').all();
        assert.equal(rows.length, original.length);
        assert.equal(rows.every(r => {
          const o = original.find(x => x.id === r.id);
          const e = o && expected(o);
          return !!e && r.kind === e.kind && r.updated_at === e.updated_at && r.subject_deck_id === e.subject_deck_id;
        }), true);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM exam_tombstones').get().n, 0);
      } finally { db.close(); }
      assert.equal(JSON.stringify(read()) === JSON.stringify(original), true, 'the existing columns are unchanged');
    } finally { await srv?.stop(); await bridge.close(); await tidal.stop(); }
  });
});
