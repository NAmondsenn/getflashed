// Exams and coursework: the table GetFlashed keeps, and its sync with Tidal (the master list).
// Most tests use a small fake of Tidal's route so a reply can be scripted; the "real Tidal"
// ones run the actual server from ../tidal.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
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
// The old sync contract (the shared key, no grant) on the real Tidal, or on the fake: `fakeSync(fake)` is for a server started
// with `{ tidal: fake }`, which already points at it. The first account to sign in is the one that syncs.
const syncEnv = tidal => ({ TIDAL_URL: tidal.url, TIDAL_SYNC_KEY: tidal.key, TIDAL_SYNC_EVERY_MS: SYNC_MS });
const fakeSync = fake => ({ TIDAL_SYNC_KEY: fake.syncKey, TIDAL_SYNC_EVERY_MS: SYNC_MS });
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
        const r = await fetch(target + req.url, { method: req.method, headers: { authorization: req.headers.authorization, 'content-type': 'application/json' }, body: req.method === 'GET' ? undefined : body });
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
// Sync follows the first account made, so the test makes it before anyone else.
const ownerOn = srv => signedIn(srv.base, visitor());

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
      const c = await signedIn(srv.base, visitor());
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
    const old = {
      format: 'getflashed-backup', version: 1, exportedAt: 1,
      exams: [{ id: 'old1', name: 'Old exam', location: 'Hall', notes: '', examAt: later(), durationMin: 60, createdAt: 5000 }],
      decks: [{ id: 'd1', parentId: null, name: 'Deck', description: '', examId: 'old1', createdAt: 1 }],
    };
    const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup: old });
    assert.equal(r.status, 200, r.text);
    const [restored] = (await c('GET', '/api/exams')).json;
    assert.deepEqual([restored.name, restored.kind, restored.subjectDeckId, restored.updatedAt, restored.createdAt], ['Old exam', 'exam', null, 5000, 5000]);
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
  const fresh = async () => {
    fake.calls.length = 0; fake.down = false; fake.reply = () => ({});
    srv = await startServer(fakeSync(fake), undefined, { tidal: fake });
    return ownerOn(srv);
  };
  const sentItem = (id) => fake.exams().at(-1)?.items.find(i => i.id === id);
  const once = reply => { let used = false; fake.reply = body => { if (used) return {}; used = true; return reply(body); }; };

  test('an exam is sent with the fields Tidal expects', async () => {
    const c = await fresh();
    try {
      const top = (await c('POST', '/api/decks', { name: 'Maths' })).json;
      const made = (await exam(c, { name: 'Final', location: 'Hall B', notes: 'n', durationMin: 90, subjectDeckId: top.id })).json;
      await waitFor(() => sentItem(made.id));
      assert.deepEqual(sentItem(made.id), {
        id: made.id, kind: 'exam', name: 'Final', subjectItemId: top.id, at: made.examAt, location: 'Hall B',
        notes: 'n', durationMin: 90, createdAt: made.createdAt, updatedAt: made.updatedAt,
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
    const c = await fresh();
    const dir = srv.dataDir;
    let again;
    try {
      const made = (await exam(c)).json;
      await waitFor(() => sentItem(made.id));
      fake.down = true;
      await c('DELETE', `/api/exams/${made.id}`);
      await srv.stop();
      again = await startServer(fakeSync(fake), dir, { tidal: fake });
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

  test('only the synced account’s exams are sent, and its deletions are the only ones remembered', async () => {
    const c = await fresh();
    try {
      const mine = (await exam(c, { name: 'Mine' })).json;
      const other = await signedIn(srv.base, visitor());
      const theirs = (await exam(other, { name: 'Theirs' })).json;
      await waitFor(() => sentItem(mine.id));
      await other('DELETE', `/api/exams/${theirs.id}`);
      await new Promise(r => setTimeout(r, 600));
      assert.equal(fake.exams().some(b => b.items.some(i => i.id === theirs.id) || b.deleted.some(d => d.id === theirs.id)), false);
      assert.equal(tombstones(srv).length, 0);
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

  test('restore into the synced account keeps ids and deletes nothing in Tidal', async () => {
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

      // Another account keeps today’s behaviour: new ids, and nothing reaches Tidal.
      const second = await signedIn(srv.base, visitor());
      const into = await second('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(into.status, 200, into.text);
      const copy = (await second('GET', '/api/exams')).json;
      assert.deepEqual([copy.length, copy[0].id !== e1.id], [1, true]);
    } finally { await srv.stop(); }
  });
});

// These start the server against the real Tidal with the old shared key. Signing in now goes through a fake, so they need
// the bridge to the real Tidal before they can run again; until then they are skipped (run the suite with TIDAL_SRC=/nonexistent).
describe('syncing with the real Tidal', { skip: !tidalAvailable && 'the Tidal source (../tidal) is not here' }, () => {
  async function rig(env = {}, dataDir) {
    const tidal = await startTidal();
    const srv = await startServer({ ...syncEnv(tidal), ...env }, dataDir);
    return { tidal, srv, stop: async () => { await srv.stop(); await tidal.stop(); } };
  }
  const liveSubjects = async t => (await t.state()).subjects.filter(s => !s.deletedAt);
  const tidalExam = async (t, id) => (await t.state()).exams.find(e => e.id === id);
  const settled = (ms = 700) => new Promise(r => setTimeout(r, ms));

  test('adopts local exams, brings Tidal’s in, and links subjects in the right order', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await ownerOn(srv);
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
      const c = await ownerOn(srv);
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

  test('a deletion in either app sticks', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await ownerOn(srv);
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
      const c = await ownerOn(srv);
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
      const c = await ownerOn(srv);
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
    const tidal = await startTidal();
    const gate = await startGate(tidal.url);
    const srv = await startServer({ ...syncEnv(tidal), TIDAL_URL: gate.url });
    try {
      const c = await ownerOn(srv);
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
    } finally { await srv.stop(); await gate.close(); await tidal.stop(); }
  });

  test('an exam deleted earlier and then restored comes back in both apps, deck link included', async () => {
    const { tidal, srv, stop } = await rig();
    try {
      const c = await ownerOn(srv);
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

// His real database, copied to a temporary folder first; skipped where the copy isn't kept.
const REAL_DB = path.join(ROOT, '..', 'bench', 'data', 'getflashed', 'data.db');
describe('migration 9 on real data', () => {
  const skip = !fs.existsSync(REAL_DB) ? `no copy of the real database at ${REAL_DB}`
    : !tidalAvailable ? 'the Tidal source (../tidal) is not here' : false;
  test('migration 9 keeps existing exams on a copy of the real database', { skip }, async () => {
    const dir = tempDir();
    fs.copyFileSync(REAL_DB, path.join(dir, 'data.db'));
    const columns = 'id, user_id, name, location, notes, exam_at, duration_min, created_at, reminded_at';
    const read = () => {
      const db = new Database(path.join(dir, 'data.db'), { readonly: true });
      try { return db.prepare(`SELECT ${columns} FROM exams ORDER BY id`).all(); } finally { db.close(); }
    };
    const original = read();
    assert.ok(original.length > 0, 'the copy has exams to adopt');
    const tidal = await startTidal();
    let srv;
    try {
      srv = await startServer({ TIDAL_URL: tidal.url, TIDAL_SYNC_KEY: tidal.key, TIDAL_SYNC_EVERY_MS: SYNC_MS }, dir);
      // Every existing exam reaches Tidal with its own id and a valid updatedAt.
      await waitFor(async () => (await tidal.state()).exams.length === original.length, 8000, 'Tidal did not adopt every exam');
      const adopted = (await tidal.state()).exams;
      assert.equal(original.every(o => adopted.some(a => a.id === o.id && a.updatedAt === o.created_at && a.name === o.name)), true);
      await srv.stop();
      const db = new Database(path.join(dir, 'data.db'), { readonly: true });
      try {
        assert.equal(db.pragma('user_version', { simple: true }) >= 9, true);
        assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
        const rows = db.prepare('SELECT id, kind, updated_at, created_at, subject_deck_id FROM exams').all();
        assert.equal(rows.every(r => r.kind === 'exam' && r.updated_at === r.created_at && r.subject_deck_id === null), true);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM exam_tombstones').get().n, 0);
      } finally { db.close(); }
      assert.equal(JSON.stringify(read()) === JSON.stringify(original), true, 'the existing columns are unchanged');
    } finally { await srv?.stop(); await tidal.stop(); }
  });
});
