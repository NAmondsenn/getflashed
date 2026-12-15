// Accounts Tidal has deleted (section 6.4 of the accounts design): their sessions end at once, their GetFlashed data goes
// 7 days after Tidal deleted them, and only Tidal's explicit list ever deletes anything. Against a real server and the fake Tidal.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, signedIn, waitFor } = require('./helpers');

const DAY = 86400000;
const visitor = { 'x-timezone': 'Europe/London' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function query(srv, sql, ...args) {
  const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
const userRow = (srv, accountId) => query(srv, 'SELECT * FROM users WHERE tidal_account_id = ?', accountId)[0];
// Cards belong to a deck, which belongs to the user.
const count = (srv, table, userId) => query(srv, table === 'cards'
  ? 'SELECT COUNT(*) AS n FROM cards WHERE deck_id IN (SELECT id FROM decks WHERE user_id = ?)'
  : `SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`, userId)[0].n;
const TABLES = ['decks', 'cards', 'reviews', 'exams', 'media'];
const counts = (srv, userId) => Object.fromEntries(TABLES.map(t => [t, count(srv, t, userId)]));
const deletedCalls = srv => srv.tidal.calls.filter(c => c.route === 'deleted').length;

// A deck, a card, an answer, an exam and a picture for the signed-in account.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
async function fill(c, tag) {
  const deck = (await c('POST', '/api/decks', { name: `Deck ${tag}` })).json;
  const note = (await c('POST', `/api/decks/${deck.id}/notes`, { template: 'basic', front: `Front ${tag}`, back: `Back ${tag}` })).json;
  const cardId = note.cards[0].id;
  const answered = await c('POST', `/api/cards/${cardId}/review`, { rating: 3 });
  assert.equal(answered.status, 200, 'answer ' + answered.text);
  const exam = await c('POST', '/api/exams', { name: `Exam ${tag}`, examAt: Date.now() + 30 * DAY });
  assert.equal(exam.status, 200, 'exam ' + exam.text);
  const pic = await fetch(c.base + '/api/media', {
    method: 'POST', headers: { 'content-type': 'image/png', cookie: c.cookie(), ...visitor }, body: PNG,
  });
  assert.equal(pic.status, 200, 'picture ' + pic.status);
}

describe('accounts Tidal deleted', () => {
  let srv, admin, A, B, C;
  before(async () => {
    srv = await startServer({ DELETED_CHECK_EVERY_MS: '300' });
    admin = await signedIn(srv.base, visitor, srv.tidal.admin);
    A = await signedIn(srv.base, visitor);
    for (const [who, tag] of [[admin, 'admin'], [A, 'a']]) { who.base = srv.base; await fill(who, tag); }
  });
  after(() => srv.stop());

  test('an account deleted over 7 days ago loses its data', async () => {
    const b = await signedIn(srv.base, visitor); b.base = srv.base; B = b;
    await fill(b, 'b');
    const bRow = userRow(srv, b.account.id);
    const adminRow = userRow(srv, srv.tidal.admin.id), aRow = userRow(srv, A.account.id);
    const before = { admin: counts(srv, adminRow.id), a: counts(srv, aRow.id) };
    assert.ok(Object.values(counts(srv, bRow.id)).every(n => n > 0), 'every kind of data was made');

    srv.tidal.deleteAccount(b.account.id, Date.now() - 8 * DAY);
    await waitFor(() => userRow(srv, b.account.id) === undefined, 4000, 'the account\'s row was never removed');
    for (const t of [...TABLES, 'auth_sessions', 'exam_tombstones']) assert.equal(count(srv, t, bRow.id), 0, t);
    assert.deepEqual(counts(srv, adminRow.id), before.admin);
    assert.deepEqual(counts(srv, aRow.id), before.a);
    assert.equal((await b('GET', '/api/decks')).status, 401);
    assert.equal((await admin('GET', '/api/decks')).status, 200);
    assert.match(srv.output(), /Deleted the GetFlashed data of an account Tidal deleted on \d{4}-\d\d-\d\dT/);
    assert.ok(!srv.output().includes(b.account.id), 'the log does not name the account');
  });

  test('later sweeps meet the same account again and say nothing', async () => {
    const lines = () => srv.output().split('\n').filter(l => /Deleted the GetFlashed data/.test(l)).length;
    assert.equal(lines(), 1);
    const calls = deletedCalls(srv);
    await waitFor(() => deletedCalls(srv) >= calls + 3, 4000, 'the list was not asked for again');
    assert.equal(lines(), 1);
  });

  test('within 7 days: signed out, data kept', async () => {
    C = await signedIn(srv.base, visitor); C.base = srv.base;
    await fill(C, 'c');
    const row = userRow(srv, C.account.id);
    const had = counts(srv, row.id);
    const deletedAt = Date.now() - DAY;
    srv.tidal.deleteAccount(C.account.id, deletedAt);
    await waitFor(async () => (await C('GET', '/api/decks')).status === 401, 4000, 'the sessions were not ended');
    await waitFor(() => userRow(srv, C.account.id)?.tidal_deleted_at === deletedAt, 4000, 'tidal_deleted_at was not set');
    assert.equal(count(srv, 'auth_sessions', row.id), 0);
    assert.equal(userRow(srv, C.account.id).tidal_grant_enc, null);
    assert.deepEqual(counts(srv, row.id), had);
    await sleep(900);   // a few more sweeps
    assert.deepEqual(counts(srv, row.id), had);
  });

  test('an account restored in Tidal inside the 7 days signs in again and syncs again', async () => {
    const { signIn } = require('./helpers');
    const row = userRow(srv, C.account.id);
    assert.ok(row.tidal_deleted_at, 'it was marked deleted');
    // Restored in Tidal: the account is back and no longer listed.
    srv.tidal.accounts.set(C.account.id, C.account);
    srv.tidal.deleted = srv.tidal.deleted.filter(d => d.id !== C.account.id);
    const again = await signIn(C, srv.base, C.account);
    assert.equal(again.location, '/');
    assert.equal(userRow(srv, C.account.id).tidal_deleted_at, null, 'the mark is cleared at sign-in');
    const deck = (await C('POST', '/api/decks', { name: 'After the restore' })).json;
    await waitFor(() => srv.tidal.calls.some(c => c.route === 'subjects' && c.accountId === C.account.id
      && c.body?.items?.some(i => i.id === deck.id)), 6000, 'the account was not synced again');
    assert.equal(userRow(srv, C.account.id).tidal_deleted_at, null);
  });

  test('the admin is never deleted automatically', async () => {
    const row = userRow(srv, srv.tidal.admin.id);
    const had = counts(srv, row.id);
    srv.tidal.deleted.push({ id: srv.tidal.admin.id, deletedAt: Date.now() - 8 * DAY });
    await waitFor(() => /admin account/.test(srv.output()), 4000, 'the admin listing was not noticed');
    await sleep(700);
    assert.ok(userRow(srv, srv.tidal.admin.id), 'the admin row is kept');
    assert.deepEqual(counts(srv, row.id), had);
    assert.equal((await admin('GET', '/api/decks')).status, 200, 'the admin stays signed in');
    assert.equal(userRow(srv, srv.tidal.admin.id).tidal_deleted_at, null);
    srv.tidal.deleted = srv.tidal.deleted.filter(d => d.id !== srv.tidal.admin.id);
  });
});

describe('no explicit list, no deletion', () => {
  let srv, user, row, had;
  before(async () => {
    srv = await startServer({ DELETED_CHECK_EVERY_MS: '300' });
    user = await signedIn(srv.base, visitor); user.base = srv.base;
    await fill(user, 'x');
    row = userRow(srv, user.account.id);
    had = counts(srv, row.id);
  });
  after(() => srv.stop());

  // Waits for the server to ask again (and be answered badly), then checks nothing happened.
  async function untouched(what) {
    const calls = deletedCalls(srv);
    await waitFor(() => deletedCalls(srv) >= calls + 2, 4000, `${what}: the list was not asked for again`);
    await sleep(200);
    assert.ok(userRow(srv, user.account.id), `${what}: row kept`);
    assert.deepEqual(counts(srv, row.id), had, what);
    assert.equal((await user('GET', '/api/decks')).status, 200, `${what}: still signed in`);
    assert.equal(userRow(srv, user.account.id).tidal_deleted_at, null, what);
  }

  test('Tidal down, a wrong shape, a non-200 and an odd id change nothing', async () => {
    // Listed as deleted long ago, so only the reply keeps it safe.
    srv.tidal.deleted.push({ id: user.account.id, deletedAt: Date.now() - 30 * DAY });

    srv.tidal.down = true;
    await untouched('Tidal down');
    srv.tidal.down = false;

    srv.tidal.answer = (name) => (name === 'deleted' ? { status: 200, body: { accounts: 'x' } } : undefined);
    await untouched('accounts is not a list');
    srv.tidal.answer = (name) => (name === 'deleted' ? { status: 200, body: { accounts: [{ id: user.account.id, deletedAt: Date.now() - 30 * DAY }], extra: 1 } } : undefined);
    await untouched('an extra field');
    srv.tidal.answer = (name) => (name === 'deleted' ? { status: 403, body: { accounts: [{ id: user.account.id, deletedAt: Date.now() - 30 * DAY }] } } : undefined);
    await untouched('a refusal that still carries a list');

    const upper = user.account.id.toUpperCase();
    for (const id of [upper, `${user.account.id} `, '1', '../x', user.account.id.slice(0, 35)]) {
      srv.tidal.answer = (name) => (name === 'deleted' ? { status: 200, body: { accounts: [{ id, deletedAt: Date.now() - 30 * DAY }] } } : undefined);
      await untouched(`id ${JSON.stringify(id).slice(0, 20)}`);
    }
    // A time that is not milliseconds (seconds, zero, text) deletes nothing either.
    for (const deletedAt of [Math.floor(Date.now() / 1000) - 30 * 86400, 0, 'long ago']) {
      srv.tidal.answer = (name) => (name === 'deleted' ? { status: 200, body: { accounts: [{ id: user.account.id, deletedAt }] } } : undefined);
      await untouched(`deletedAt ${JSON.stringify(deletedAt)}`);
    }
    srv.tidal.answer = null;
  });

  test('the list is only trusted when it is the real one', async () => {
    // The same account, listed properly, is then removed: the earlier silence was the replies, not the data.
    await waitFor(() => userRow(srv, user.account.id) === undefined, 4000, 'the real list did not delete the account');
  });
});
