// The part of lib/tidal-sync.js that needs no server: what Tidal may ask for (cleanActions, cleanExamActions), which accounts
// are synced, and what one account's round and timer call do, against a stand-in for the Tidal client and a small database.
// The whole thing through a real server is in exams.test.js.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createTidalSync, cleanActions, cleanExamActions } = require('../lib/tidal-sync.js');

const DAY = 24 * 3600 * 1000;

describe('cleanActions', () => {
  test('keeps valid entries as plain text and tidies colours', () => {
    const out = cleanActions({
      create: [{ id: 'a', name: '  <b>x</b> ', color: '#AABBCC', updatedAt: 5 }, { id: 'b', name: 'No colour' }],
      update: [{ id: 'c', name: 'Renamed', color: null, updatedAt: 6, extra: 'ignored' }],
      remove: [{ id: 'd' }],
    }, { nameMax: 10 });
    assert.deepEqual(out.create, [{ id: 'a', name: '<b>x</b>', color: '#aabbcc', updatedAt: 5 }, { id: 'b', name: 'No colour', color: null, updatedAt: null }]);
    assert.deepEqual(out.update, [{ id: 'c', name: 'Renamed', color: null, updatedAt: 6 }]);
    assert.deepEqual(out.remove, [{ id: 'd' }]);
    assert.equal(out.dropped, 0);
  });

  test('drops what cannot be used, whole, and counts it', () => {
    const nameMax = 10;
    const good = { id: 'ok', name: 'Fine' };
    const bad = [
      { id: 'n', name: 'x'.repeat(nameMax + 1) },
      { id: 'c', name: 'Fine', color: 'red' },
      { name: 'No id' },
      { id: 'i'.repeat(101), name: 'Fine' },
      { id: 'blank', name: '   ' },
      { id: 'time', name: 'Fine', updatedAt: Date.now() + 3 * DAY },
      { id: 'time2', name: 'Fine', updatedAt: -1 },
      'not an object',
    ];
    const out = cleanActions({ create: [...bad, good] }, { nameMax });
    assert.deepEqual(out.create.map(a => a.id), ['ok']);
    assert.equal(out.dropped, bad.length);
    // Not trimmed to fit: the name is simply not there.
    assert.equal(cleanActions({ update: [{ id: 'n', name: 'x'.repeat(nameMax + 1) }] }, { nameMax }).update.length, 0);
    assert.equal(cleanActions({ remove: [{ name: 'no id' }, { id: 'ok' }] }).remove.length, 1);
  });

  test('a list that is not one, an unknown kind and a reply that is not actions count as dropped', () => {
    assert.deepEqual(cleanActions({ create: 'x' }, {}), { create: [], update: [], remove: [], dropped: 1 });
    const out = cleanActions({ create: { id: 'a', name: 'A' }, explode: [{ id: 'a' }], update: [{ id: 'u', name: 'U' }] }, {});
    assert.equal(out.dropped, 2);
    assert.deepEqual(out.update.map(a => a.id), ['u']);
    assert.equal(out.create.length + out.remove.length, 0);
    for (const odd of [null, undefined, 'x', 5, []]) assert.deepEqual(cleanActions(odd, {}), { create: [], update: [], remove: [], dropped: 1 });
  });

  test('a huge list is cut and the rest counted', () => {
    const list = Array.from({ length: 520 }, (_, i) => ({ id: `d${i}`, name: 'N' }));
    const out = cleanActions({ create: list }, {});
    assert.equal(out.create.length, 500);
    assert.equal(out.dropped, 20);
  });
});

describe('cleanExamActions', () => {
  const exam = (over = {}) => ({ id: 'e1', kind: 'exam', name: 'Final', at: 1000, location: 'Hall', notes: '', durationMin: 60, createdAt: 10, updatedAt: 20, ...over });

  test('keeps a valid exam and refuses the rest, never cutting', () => {
    const out = cleanExamActions({
      create: [exam(), exam({ id: 'e2', kind: 'party' }), exam({ id: 'e3', name: 'x'.repeat(201) }), exam({ id: 'e4', durationMin: 5000 }), exam({ id: 'e5', updatedAt: 'now' })],
      update: [exam({ id: 'e6', kind: 'coursework', location: 'ignored', durationMin: 30 })],
      remove: ['gone', { id: 'gone2' }, 7, { name: 'none' }],
    }, {});
    assert.deepEqual(out.create.map(e => e.id), ['e1']);
    assert.deepEqual(out.update.map(e => [e.kind, e.location, e.durationMin]), [['coursework', '', null]]);
    assert.deepEqual(out.remove, ['gone', 'gone2']);
    assert.equal(out.dropped, 4 + 2);
  });

  test('doneAt is taken only when the key is there; a bad one drops the action; an exam is never done', () => {
    const out = cleanExamActions({
      create: [
        exam({ id: 'none', kind: 'coursework' }),
        exam({ id: 'null', kind: 'coursework', doneAt: null }),
        exam({ id: 'set', kind: 'coursework', doneAt: 12345 }),
        exam({ id: 'ex', kind: 'exam', doneAt: 12345 }),
        exam({ id: 'ex-none', kind: 'exam' }),
        ...[0, -5, 'soon', Infinity, NaN, true, {}].map((doneAt, i) => exam({ id: `bad${i}`, kind: 'coursework', doneAt })),
      ],
    }, {});
    const by = Object.fromEntries(out.create.map(e => [e.id, [e.hasDone, e.doneAt]]));
    assert.deepEqual(by, { none: [false, null], null: [true, null], set: [true, 12345], ex: [true, null], 'ex-none': [true, null] });
    assert.equal(out.dropped, 7);
  });
});

// ── A small database with just the columns the sync reads and writes ──
function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, tidal_grant_enc TEXT, tidal_status TEXT, tidal_deleted_at INTEGER, active_at INTEGER);
    CREATE TABLE decks (id TEXT PRIMARY KEY, user_id INTEGER, name TEXT, description TEXT DEFAULT '', created_at INTEGER, color TEXT, updated_at INTEGER, parent_id TEXT);
    CREATE TABLE cards (id INTEGER PRIMARY KEY, deck_id TEXT);
    CREATE TABLE exams (id TEXT PRIMARY KEY, user_id INTEGER, kind TEXT, name TEXT, location TEXT, notes TEXT, exam_at INTEGER, duration_min INTEGER,
      created_at INTEGER, updated_at INTEGER, subject_deck_id TEXT, reminded_at INTEGER, done_at INTEGER);
    CREATE TABLE exam_tombstones (id TEXT PRIMARY KEY, user_id INTEGER, deleted_at INTEGER);
  `);
  return db;
}
const addUser = (db, id, over = {}) => db.prepare('INSERT INTO users (id, tidal_grant_enc, tidal_status, tidal_deleted_at, active_at) VALUES (?, ?, ?, ?, ?)')
  .run(id, 'enc' in over ? over.enc : `enc${id}`, over.status ?? 'approved', over.deleted ?? null, 'active' in over ? over.active : Date.now());
const addDeck = (db, id, userId, name, parent = null) => db.prepare('INSERT INTO decks (id, user_id, name, created_at, updated_at, parent_id) VALUES (?, ?, ?, 1, 1, ?)').run(id, userId, name, parent);
const decksOf = (db, userId) => db.prepare('SELECT id, name FROM decks WHERE user_id = ? ORDER BY id').all(userId);

// A Tidal client that answers from `script(grant, method, path, body)` and keeps every call; the grant of a user is `grant<id>`.
function rig({ script = () => ({ status: 200, body: { actions: {} } }), now = Date.now() } = {}) {
  const db = makeDb();
  const calls = [];
  const lines = { warn: [], log: [], error: [] };
  const ended = [];
  let open = 0;
  let overlap = 0;
  const client = {
    async call(grant, method, path, body) {
      calls.push({ grant, method, path, body: body === undefined ? undefined : structuredClone(body) });
      open++; overlap = Math.max(overlap, open);
      try { return await script(grant, method, path, body); } finally { open--; }
    },
  };
  const grants = {};   // a test can swap a user's grant while a call is under way
  const grantFor = userId => { const row = db.prepare('SELECT tidal_grant_enc FROM users WHERE id = ?').get(userId); return row?.tidal_grant_enc ? (grants[userId] ?? `grant${userId}`) : null; };
  const sync = createTidalSync({
    db, client, grantFor, nameMax: 20, everyMs: 30,
    onEnded: (userId, reason) => { ended.push([userId, reason]); db.prepare('UPDATE users SET tidal_grant_enc = NULL WHERE id = ?').run(userId); },
    log: { log: m => lines.log.push(m), warn: m => lines.warn.push(m), error: m => lines.error.push(m) },
  });
  return { db, sync, calls, lines, ended, grants, overlap: () => overlap };
}
const round = (sync, userId) => sync.fresh(userId, 0, 5000);
const ok = actions => ({ status: 200, body: { actions: { create: [], update: [], remove: [], ...actions } } });

describe('which accounts are synced', () => {
  test('a grant, approved, not deleted by Tidal and used in the last 30 days, by id', () => {
    const { db, sync } = rig();
    const now = Date.now();
    addUser(db, 5, { active: now });
    addUser(db, 2, { active: now - 29 * DAY });
    addUser(db, 3, { active: now - 31 * DAY });
    addUser(db, 4, { enc: null });
    addUser(db, 6, { status: 'pending' });
    addUser(db, 7, { status: 'declined' });
    addUser(db, 8, { deleted: now });
    addUser(db, 9, { active: null });
    assert.deepEqual(sync.activeUsers(), [2, 5]);
    assert.deepEqual([2, 3, 4, 6, 9, 10].map(id => sync.hasGrant(id)), [true, true, false, true, true, false]);
    assert.deepEqual(sync.activeUsers(now + 2 * DAY), [5]);
  });

  test('an account that has just lost its grant is not synced, not even by a round asked for', async () => {
    const r = rig();
    addUser(r.db, 1);
    addUser(r.db, 2, { enc: null });
    await round(r.sync, 2);
    await round(r.sync, 1);
    r.db.prepare('UPDATE users SET tidal_grant_enc = NULL WHERE id = 1').run();
    await round(r.sync, 1);
    r.db.prepare("UPDATE users SET tidal_grant_enc = 'x', tidal_deleted_at = 5 WHERE id = 1").run();
    await round(r.sync, 1);
    assert.deepEqual([...new Set(r.calls.map(c => c.grant))], ['grant1'], 'only the first round, and only for the account that had one');
  });
});

describe('one account’s round', () => {
  test('sends its own decks, deletions and grant, and nobody else’s', async () => {
    const r = rig();
    addUser(r.db, 1); addUser(r.db, 2);
    addDeck(r.db, 'a1', 1, 'Alpha'); addDeck(r.db, 'a2', 1, 'Alpha sub', 'a1');
    addDeck(r.db, 'b1', 2, 'Beta');
    r.sync.deleted(1, ['gone-a']);
    r.sync.deleted(2, ['gone-b']);
    await round(r.sync, 1);
    await round(r.sync, 2);
    const forA = r.calls.filter(c => c.grant === 'grant1' && c.path.includes('reconcile'));
    const forB = r.calls.filter(c => c.grant === 'grant2' && c.path.includes('reconcile'));
    assert.deepEqual(forA[0].body.items.map(i => i.id).sort(), ['a1', 'a2']);
    assert.deepEqual(forA[0].body.deleted, ['gone-a']);
    assert.deepEqual(forB[0].body.items.map(i => i.id), ['b1']);
    assert.deepEqual(forB[0].body.deleted, ['gone-b']);
    assert.equal(r.calls.every(c => !JSON.stringify(c.body).includes(c.grant === 'grant1' ? 'b1' : 'a1')), true);
    // Told once, then forgotten.
    await round(r.sync, 1);
    assert.deepEqual(r.calls.filter(c => c.grant === 'grant1' && c.path.includes('reconcile')).at(-1).body.deleted, []);
  });

  test('actions for another account’s decks are dropped, and the log names nothing', async () => {
    const r = rig();
    addUser(r.db, 1); addUser(r.db, 2);
    addDeck(r.db, 'a1', 1, 'Alpha'); addDeck(r.db, 'b1', 2, 'Secret Beta');
    r.db.prepare("UPDATE decks SET color = '#112233' WHERE id = 'b1'").run();
    let first = true;
    const cheat = {
      status: 200,
      body: { actions: {
        update: [{ id: 'b1', name: 'Hacked', color: '#ffffff', updatedAt: 10 }],
        remove: [{ id: 'b1' }],
        create: [{ id: 'b1', name: 'Taken', color: null, updatedAt: 10 }, { id: 'new', name: 'Fresh', color: null, updatedAt: 11 }],
      } },
    };
    const sync = createTidalSync({
      db: r.db, grantFor: id => `grant${id}`, nameMax: 20, onEnded() {}, everyMs: 1000,
      client: { call: async (grant, method, path) => { if (path.includes('reconcile') && first) { first = false; return cheat; } return ok({}); } },
      log: { log() {}, warn: m => r.lines.warn.push(m), error() {} },
    });
    await sync.fresh(1, 0, 5000);
    assert.deepEqual(decksOf(r.db, 2), [{ id: 'b1', name: 'Secret Beta' }]);
    assert.equal(r.db.prepare("SELECT color FROM decks WHERE id = 'b1'").get().color, '#112233');
    assert.deepEqual(decksOf(r.db, 1).map(d => d.id), ['a1', 'new'], 'only the deck nobody had is made');
    assert.equal(r.lines.warn.length, 1);
    assert.match(r.lines.warn[0], /dropped 3 actions/);
    assert.doesNotMatch(r.lines.warn[0], /Secret|Hacked|Taken|b1/);
  });

  test('a reply about a grant that ended meanwhile is not applied', async () => {
    const r = rig({ script: (grant, method, path) => {
      if (path.includes('reconcile')) r.db.prepare('UPDATE users SET tidal_grant_enc = NULL WHERE id = 1').run();
      return ok({ create: [{ id: 'late', name: 'Late', updatedAt: 5 }] });
    } });
    addUser(r.db, 1);
    await round(r.sync, 1);
    assert.deepEqual(decksOf(r.db, 1), []);
    assert.deepEqual(r.ended, []);
  });
});

describe('what ends an account', () => {
  const refused = (reason, status = 403, error = 'grant_ended') => () => ({ status, body: { error, reason } });

  test('only Tidal’s explicit refusal ends it', async () => {
    for (const reason of ['revoked', 'declined', 'deleted']) {
      const r = rig({ script: refused(reason) });
      addUser(r.db, 1);
      await round(r.sync, 1);
      assert.deepEqual(r.ended, [[1, reason]]);
      assert.deepEqual(r.lines.warn, []);
    }
  });

  test('anything else changes nothing but the log, once per kind of trouble', async () => {
    const others = [
      () => ({ status: 401, body: { error: 'unknown_grant' } }),
      refused('pending'),
      refused('exploded'),
      () => ({ status: 403, body: { error: 'Not for this app.' } }),
      () => ({ status: 503, body: { error: 'down' } }),
      () => ({ status: 200, body: null }),
      () => ({ status: 200, body: { actions: 'many' } }),
      () => { throw new Error('Tidal could not be reached'); },
    ];
    for (const script of others) {
      const r = rig({ script });
      addUser(r.db, 1);
      await round(r.sync, 1);
      await round(r.sync, 1);
      assert.deepEqual(r.ended, []);
      assert.equal(r.lines.warn.length, 1, 'a long outage is one line');
      assert.equal(r.db.prepare('SELECT tidal_grant_enc FROM users WHERE id = 1').get().tidal_grant_enc, 'enc1');
    }
  });

  test('the account that signed in again meanwhile keeps its new grant', async () => {
    const r = rig({ script: () => { r.grants[1] = 'grant1-new'; return { status: 403, body: { error: 'grant_ended', reason: 'revoked' } }; } });
    addUser(r.db, 1);
    await round(r.sync, 1);
    assert.deepEqual(r.ended, []);
    assert.equal(r.db.prepare('SELECT tidal_grant_enc FROM users WHERE id = 1').get().tidal_grant_enc, 'enc1');
  });

  test('one account failing does not stop the next', async () => {
    const r = rig({ script: grant => (grant === 'grant1' ? { status: 503, body: {} } : ok({})) });
    addUser(r.db, 1); addUser(r.db, 2);
    r.sync.start();
    for (const until = Date.now() + 3000; Date.now() < until && !r.calls.some(c => c.grant === 'grant2'); await new Promise(x => setTimeout(x, 20)));
    assert.ok(r.calls.some(c => c.grant === 'grant2'), 'the second account was reached');
    assert.equal(r.lines.warn.filter(l => l.includes('Account 1')).length <= 1, true);
  });

  test('a database error for one account does not stop the rest of the pass', async () => {
    const r = rig();
    addUser(r.db, 1); addUser(r.db, 2);
    // The status query of the first round throws for account 1 only.
    const prepare = r.db.prepare.bind(r.db);
    r.db.prepare = sql => {
      const st = prepare(sql);
      if (!sql.includes('SELECT tidal_status, tidal_deleted_at FROM users')) return st;
      return { get: id => { if (id === 1) throw new Error('database is locked'); return st.get(id); } };
    };
    r.sync.start();
    for (const until = Date.now() + 3000; Date.now() < until && !r.calls.some(c => c.grant === 'grant2'); await new Promise(x => setTimeout(x, 20)));
    assert.ok(r.calls.some(c => c.grant === 'grant2'), 'the second account was reached');
    assert.equal(r.calls.some(c => c.grant === 'grant1'), false);
    assert.equal(r.lines.warn.filter(l => l.includes('Account 1') && l.includes('database is locked')).length, 1, 'said once');
  });

  test('rounds never run side by side', async () => {
    const r = rig({ script: async () => { await new Promise(x => setTimeout(x, 15)); return ok({}); } });
    addUser(r.db, 1); addUser(r.db, 2); addUser(r.db, 3);
    r.sync.start();
    await Promise.all([r.sync.fresh(1, 0, 5000), r.sync.fresh(2, 0, 5000), r.sync.fresh(3, 0, 5000)]);
    r.sync.changed(1); r.sync.changed(2);
    await new Promise(x => setTimeout(x, 400));
    assert.equal(r.overlap(), 1);
  });
});

describe('the timer', () => {
  const state = { timer: { active: false }, subjects: [] };

  test('no grant: 404 and nothing is asked', async () => {
    const r = rig();
    addUser(r.db, 1, { enc: null });
    for (const out of [await r.sync.timer(1), await r.sync.timerAction(1, { action: 'stop' }), await r.sync.timer(77)]) {
      assert.deepEqual(out, { status: 404, body: { error: 'Tidal isn’t set up for this account' } });
    }
    assert.equal(r.calls.length, 0);
  });

  test('reads with this account’s grant, for flashcards', async () => {
    const r = rig({ script: () => ({ status: 200, body: state }) });
    addUser(r.db, 1);
    const out = await r.sync.timer(1);
    assert.equal(out.status, 200);
    assert.deepEqual(r.calls.map(c => [c.grant, c.method, c.path]), [['grant1', 'GET', '/internal/timer?app=flashcards']]);
  });

  test('start sends the top deck of the account’s own deck, and the app is always flashcards', async () => {
    const r = rig({ script: () => ({ status: 200, body: state }) });
    addUser(r.db, 1); addUser(r.db, 2);
    addDeck(r.db, 'top', 1, 'Maths'); addDeck(r.db, 'sub', 1, 'Algebra', 'top'); addDeck(r.db, 'other', 2, 'Theirs');
    await r.sync.timerAction(1, { action: 'start', deckId: 'sub', detail: 'practice', app: 'notes', itemId: 'other' });
    assert.deepEqual(r.calls[0].body, { action: 'start', itemId: 'top', detail: 'Algebra · practice', app: 'flashcards' });
    assert.equal(r.calls[0].grant, 'grant1');
    const missing = await r.sync.timerAction(1, { action: 'start', deckId: 'other' });
    assert.deepEqual(missing, { status: 404, body: { error: 'Deck not found' } });
    assert.equal((await r.sync.timerAction(1, { action: 'start' })).status, 404);
    assert.equal(r.calls.length, 1, 'a deck that is not theirs is never sent');
    await r.sync.timerAction(1, { action: 'snooze', app: 'notes', itemId: 'x' });
    assert.deepEqual(r.calls[1].body, { action: 'snooze', app: 'flashcards' });
  });

  test('a refused grant signs the account out and answers as for no grant; other 401 and 403 are 502', async () => {
    const r = rig({ script: () => ({ status: 403, body: { error: 'grant_ended', reason: 'declined' } }) });
    addUser(r.db, 1);
    assert.deepEqual(await r.sync.timer(1), { status: 404, body: { error: 'Tidal isn’t set up for this account' } });
    assert.deepEqual(r.ended, [[1, 'declined']]);

    for (const reply of [{ status: 401, body: { error: 'unknown_grant' } }, { status: 403, body: { error: 'Not for this app.' } }, { status: 403, body: { error: 'grant_ended', reason: 'pending' } }, { status: 200, body: null }]) {
      const q = rig({ script: () => reply });
      addUser(q.db, 1);
      assert.deepEqual(await q.sync.timer(1), { status: 502, body: { error: 'Tidal can’t be reached right now' } });
      assert.deepEqual(q.ended, []);
    }
  });

  test('any other answer passes through, and a network failure is 502', async () => {
    const q = rig({ script: () => ({ status: 429, body: { error: 'Slow down' } }) });
    addUser(q.db, 1);
    assert.deepEqual(await q.sync.timer(1), { status: 429, body: { error: 'Slow down' } });
    const down = rig({ script: () => { throw new Error('Tidal could not be reached'); } });
    addUser(down.db, 1);
    assert.deepEqual(await down.sync.timer(1), { status: 502, body: { error: 'Tidal can’t be reached right now' } });
    assert.deepEqual(down.ended, []);
  });
});
