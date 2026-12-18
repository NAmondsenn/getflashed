// Migration 10 and the Tidal start-up settings: the existing account becomes the admin's Tidal account, every
// old column stays so the previous GetFlashed (31c3190) still runs on the migrated database, and nothing the
// owner saved changes. The old version is run from a `git archive` of that commit.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { ROOT, startServer, client, signedIn, tempDir } = require('./helpers');
const { startFakeTidal } = require('./fake-tidal');

const OLD_COMMIT = '31c3190';
const SESSION_SECRET = 's'.repeat(40);
const DATA_KEY = 'ab'.repeat(32);
const FIXED = { SESSION_SECRET, DATA_KEY };
const PASSWORD = 'correct horse battery staple 42';
// The tables that must come through untouched; auth_sessions is emptied on purpose and users gets new columns.
const KEPT_TABLES = ['decks', 'cards', 'reviews', 'exams', 'media', 'exam_tombstones'];

const oldAvailable = (() => { try { execSync(`git cat-file -e ${OLD_COMMIT}`, { cwd: ROOT, stdio: 'ignore' }); return true; } catch { return false; } })();

// The previous GetFlashed in a folder of its own, sharing this checkout's node_modules.
function oldVersion() {
  const dir = tempDir();
  execSync(`git archive ${OLD_COMMIT} | tar -x -C "${dir}"`, { cwd: ROOT, shell: '/bin/bash' });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}

const open = dir => new Database(path.join(dir, 'data.db'));
function withDb(dir, fn) {
  const db = open(dir);
  try { return fn(db); } finally { db.close(); }
}
const version = dir => withDb(dir, db => db.pragma('user_version', { simple: true }));
const columns = (dir, table = 'users') => withDb(dir, db => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));

// SHA-256 over every row in rowid order, so a test can compare tables without printing or diffing them.
function fingerprint(db, table, cols = '*') {
  return crypto.createHash('sha256').update(JSON.stringify(db.prepare(`SELECT ${cols} FROM ${table} ORDER BY rowid`).all())).digest('hex');
}
function fingerprints(dir) {
  return withDb(dir, db => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'auth_sessions' ORDER BY name").all().map(t => t.name);
    // Columns a later migration added (11: exams.done_at) are left out: these tests are about what migration 10 changes.
    const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name).filter(c => !(t === 'exams' && c === 'done_at')).join(', ');
    return Object.fromEntries(tables.map(t => [t, fingerprint(db, t, cols(t))]));
  });
}
// A fingerprint of `users` over the columns the old version has, in the old order.
const oldUserColumns = dir => columns(dir).filter(c => !['api_key_enc', 'api_provider', 'tidal_account_id', 'display_name', 'tidal_status', 'tidal_role', 'tidal_grant_enc', 'tidal_checked_at', 'active_at', 'tidal_deleted_at'].includes(c));
const usersFingerprint = (dir, cols) => withDb(dir, db => fingerprint(db, 'users', cols.join(', ')));

// A start that should be refused: resolves to the error, and a server that did start is stopped so a failing run still ends.
async function refused(...args) {
  try { await (await startServer(...args)).stop(); } catch (err) { return err; }
  throw new Error('the server started');
}

describe('start-up settings', () => {
  for (const [name, value] of [
    ['TIDAL_URL', ''], ['TIDAL_PUBLIC_URL', 'nope'], ['TIDAL_APP_KEY', 'short'],
    ['TIDAL_ADMIN_ACCOUNT_ID', 'nathaniel'], ['TIDAL_ADMIN_ACCOUNT_ID', crypto.randomUUID().toUpperCase()],
  ]) {
    test(`refuses to start with ${name} ${value ? `wrong (${value.length} characters)` : 'empty'}`, async () => {
      const err = await refused({ [name]: value });
      assert.match(err.message, new RegExp(name));
      assert.equal(err.exitCode, 1);
    });
  }

  test('starts with the Tidal settings', async () => {
    const srv = await startServer();
    try { assert.equal((await fetch(srv.base + '/api/health')).status, 200); } finally { await srv.stop(); }
  });
});

describe('migration 10', { skip: oldAvailable ? false : `commit ${OLD_COMMIT} is not in this checkout` }, () => {
  // The old server on `dir`: one owner, with a deck, two cards, an answer, an exam, a setting and a saved AI key.
  async function seedOwner(old, dir) {
    // The old version checks a key with its provider before saving: a closed port, so it can only save it with a warning.
    const srv = await startServer({ ...FIXED, ANTHROPIC_API_URL: 'http://127.0.0.1:9', OPENAI_API_URL: 'http://127.0.0.1:9' }, dir, { root: old });
    try {
      const c = client(srv.base);
      assert.equal((await c('POST', '/api/auth/register', { username: 'owner', password: PASSWORD })).status, 200);
      const deck = (await c('POST', '/api/decks', { name: 'Biology' })).json;
      const one = (await c('POST', `/api/decks/${deck.id}/cards`, { front: 'Q1', back: 'A1' })).json;
      await c('POST', `/api/decks/${deck.id}/cards`, { front: 'Q2', back: 'A2' });
      assert.equal((await c('POST', `/api/cards/${one.id}/review`, { rating: 3 })).status, 200);
      assert.equal((await c('POST', '/api/exams', { name: 'Final', examAt: Date.now() + 20 * 86400000 })).status, 200);
      assert.equal((await c('PUT', '/api/settings', { newPerDay: 7 })).status, 200);
      assert.equal((await c('PUT', '/api/settings/api-key', { apiKey: 'sk-ant-good-key', provider: 'anthropic' })).status, 200);
    } finally { await srv.stop(); }
  }

  test('one existing user becomes the admin’s account, and nothing else changes', async () => {
    const old = oldVersion();
    const dir = tempDir();
    await seedOwner(old, dir);
    const before = fingerprints(dir);
    const oldCols = oldUserColumns(dir);
    const usersBefore = usersFingerprint(dir, oldCols);
    assert.equal(version(dir), 9);

    const tidal = await startFakeTidal();
    try {
      const srv = await startServer(FIXED, dir, { tidal });
      await srv.stop();
      assert.equal(version(dir), 12);
      withDb(dir, db => {
        const rows = db.prepare('SELECT username, tidal_account_id FROM users').all();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].username, 'owner');
        assert.equal(rows[0].tidal_account_id, tidal.admin.id);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 0);
        const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_users_tidal_account'").get();
        assert.match(index.sql, /UNIQUE/i);
      });
      const after = fingerprints(dir);
      for (const t of KEPT_TABLES) assert.equal(after[t], before[t], `${t} changed`);
      assert.equal(usersFingerprint(dir, oldCols), usersBefore, 'users changed on an old column');
      for (const c of ['tidal_account_id', 'display_name', 'tidal_status', 'tidal_role', 'tidal_grant_enc', 'tidal_checked_at', 'active_at', 'tidal_deleted_at']) {
        assert.ok(columns(dir).includes(c), `missing column ${c}`);
      }
      const backups = fs.readdirSync(path.join(dir, 'backups'));
      assert.ok(backups.some(f => f.startsWith('pre-migration-v9-')), 'no pre-migration backup');
    } finally { await tidal.close(); }
  });

  test('the old version still runs on the new database', async () => {
    const old = oldVersion();
    const dir = tempDir();
    await seedOwner(old, dir);
    const tidal = await startFakeTidal();
    try {
      await (await startServer(FIXED, dir, { tidal })).stop();
      const srv = await startServer(FIXED, dir, { root: old });
      try {
        const c = client(srv.base);
        assert.equal((await c('POST', '/api/auth/login', { username: 'owner', password: PASSWORD })).status, 200);
        assert.equal((await c('GET', '/api/decks')).json.length, 1);
        const settings = (await c('GET', '/api/settings')).json;
        assert.equal(settings.hasKey, false);   // migration 12 emptied the saved key
        assert.equal(settings.newPerDay, 7);

        // A row the way the new server makes them: its hash can never match, so the old login refuses it.
        withDb(dir, db => db.prepare('INSERT INTO users (username, password_hash, created_at, tidal_account_id) VALUES (?, ?, ?, ?)')
          .run('visitor', 'tidal$' + crypto.randomBytes(16).toString('hex'), Date.now(), crypto.randomUUID()));
        const other = client(srv.base);
        assert.equal((await other('POST', '/api/auth/login', { username: 'visitor', password: PASSWORD })).status, 401);
      } finally { await srv.stop(); }
    } finally { await tidal.close(); }
  });

  test('the admin signs in through Tidal and finds everything', async () => {
    const old = oldVersion();
    const dir = tempDir();
    await seedOwner(old, dir);
    const before = fingerprints(dir);
    const oldCols = oldUserColumns(dir).filter(c => c !== 'username');
    const usersBefore = usersFingerprint(dir, oldCols);
    const srv = await startServer(FIXED, dir);
    try {
      // No sync round may write while this runs: the check is of what the migration left.
      srv.tidal.failFor.add(srv.tidal.admin.id);
      const c = await signedIn(srv.base, {}, srv.tidal.admin);
      const decks = (await c('GET', '/api/decks')).json;
      assert.equal(decks.length, 1);
      assert.equal((await c('GET', '/api/stats')).json.totalReviews, 1);
      const settings = (await c('GET', '/api/settings')).json;
      assert.equal('hasKey' in settings, false);
      assert.equal(settings.newPerDay, 7);
      assert.equal((await c('GET', '/api/exams')).json.length, 1);
      assert.equal((await c('GET', '/api/me')).json.account.id, srv.tidal.admin.id);
      // The saved AI key is gone (it lives in Tidal now): explain asks Tidal, and nothing of the old key goes with it.
      const [card] = (await c('GET', `/api/decks/${decks[0].id}/cards`)).json;
      const explained = await c('POST', `/api/cards/${card.id}/explain`, {});
      assert.equal(explained.status, 200, explained.text);
      assert.equal(srv.tidal.aiSeen.length, 1);
      assert.doesNotMatch(JSON.stringify(srv.tidal.aiSeen[0]), /sk-ant-good-key/);
      withDb(dir, db => assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE api_key_enc IS NOT NULL').get().n, 0));
    } finally { await srv.stop(); }
    const after = fingerprints(dir);
    for (const t of KEPT_TABLES) assert.equal(after[t], before[t], `${t} changed`);
    assert.equal(usersFingerprint(dir, oldCols), usersBefore, 'users changed on an old column');
    withDb(dir, db => {
      const row = db.prepare('SELECT username, password_hash, tidal_status FROM users').get();
      assert.equal(row.username, 'nathaniel');
      assert.match(row.password_hash, /^scrypt\$/, 'the old password hash must stay');
      assert.equal(row.tidal_status, 'approved');
    });
  });

  async function twoUsers() {
    const old = oldVersion();
    const dir = tempDir();
    const srv = await startServer({ ...FIXED, ALLOW_SIGNUP: 'true' }, dir, { root: old });
    try {
      for (const username of ['first', 'second']) {
        assert.equal((await client(srv.base)('POST', '/api/auth/register', { username, password: PASSWORD })).status, 200);
      }
    } finally { await srv.stop(); }
    return dir;
  }

  test('two users and no TIDAL_SYNC_USER: stops, explains, changes nothing', async () => {
    const dir = await twoUsers();
    const before = fingerprints(dir);
    const err = await refused(FIXED, dir);
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /2 accounts/);
    assert.match(err.message, /TIDAL_SYNC_USER/);
    assert.equal(version(dir), 9);
    assert.ok(!columns(dir).includes('tidal_account_id'));
    const after = fingerprints(dir);
    for (const t of Object.keys(before)) assert.equal(after[t], before[t], `${t} changed`);
  });

  test('two users with TIDAL_SYNC_USER: that user gets the admin id', async () => {
    const dir = await twoUsers();
    const srv = await startServer({ ...FIXED, TIDAL_SYNC_USER: 'second' }, dir);
    await srv.stop();
    assert.equal(version(dir), 12);
    withDb(dir, db => {
      const rows = db.prepare('SELECT username, tidal_account_id FROM users ORDER BY id').all();
      assert.equal(rows[0].tidal_account_id, null);
      assert.equal(rows[1].tidal_account_id, srv.tidal.admin.id);
    });
  });

  test('TIDAL_SYNC_USER naming nobody stops like having no setting', async () => {
    const dir = await twoUsers();
    const err = await refused({ ...FIXED, TIDAL_SYNC_USER: 'nobody' }, dir);
    assert.equal(err.exitCode, 1);
    assert.match(err.message, /TIDAL_SYNC_USER/);
    assert.equal(version(dir), 9);
  });
});

test('a new database starts empty at the latest version (12)', async () => {
  const srv = await startServer();
  await srv.stop();
  assert.equal(version(srv.dataDir), 12);
  assert.equal(withDb(srv.dataDir, db => db.prepare('SELECT COUNT(*) AS n FROM users').get().n), 0);
});

// A copy of the real database (never the original, never live data): the same checks, by counts and fingerprints only.
describe('migration 10 on a copy of the real database', () => {
  const REAL = process.env.GETFLASHED_REAL_DB || path.join(ROOT, '..', '..', 'bench', 'data', 'getflashed', 'data.db');
  const present = fs.existsSync(REAL);
  const skip = present ? false : 'no copy of the real database here';

  // The real file copied into a folder of its own, and what it holds (counts only).
  function copyReal() {
    const dir = tempDir();
    const src = new Database(REAL, { readonly: true });
    try { src.exec(`VACUUM INTO '${path.join(dir, 'data.db').replace(/'/g, "''")}'`); } finally { src.close(); }
    const start = withDb(dir, db => ({ version: db.pragma('user_version', { simple: true }), users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n }));
    return { dir, ...start };
  }
  const countsOf = dir => withDb(dir, db => Object.fromEntries([...KEPT_TABLES, 'reviews'].map(t => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n])));

  test('keeps every row and ties the one user to the admin', { skip }, async t => {
    const { dir, ...start } = copyReal();
    // Only a one-user version 9 copy proves this path.
    if (start.version !== 9 || start.users !== 1) return t.skip('the copy is not version 9 with one user');
    const before = fingerprints(dir);
    const counts = countsOf(dir);
    const oldCols = oldUserColumns(dir);
    const usersBefore = usersFingerprint(dir, oldCols);
    const tidal = await startFakeTidal();
    try {
      await (await startServer(FIXED, dir, { tidal })).stop();
      assert.equal(version(dir), 12);
      const after = fingerprints(dir);
      for (const t of KEPT_TABLES) assert.equal(after[t], before[t], `${t} changed`);
      withDb(dir, db => {
        for (const t of KEPT_TABLES) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, counts[t], `${t} count changed`);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE tidal_account_id = ?').get(tidal.admin.id).n, 1);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 0);
      });
      assert.equal(usersFingerprint(dir, oldCols), usersBefore, 'users changed on an old column');
    } finally { await tidal.close(); }
  });

  // P20: the admin signs in to the migrated copy and finds exactly what the old tables held. Counts and fingerprints only.
  test('the real database survives (P20)', { skip }, async t => {
    const { dir, ...start } = copyReal();
    if (start.users > 1) {
      // More than one user: the Task 2 stop is the whole story.
      const err = await refused(FIXED, dir);
      assert.equal(err.exitCode, 1);
      assert.match(err.message, /TIDAL_SYNC_USER/);
      return;
    }
    if (start.version !== 9) return t.skip('the copy is not version 9');
    const before = fingerprints(dir);
    const counts = countsOf(dir);
    const oldCols = oldUserColumns(dir).filter(c => c !== 'username');
    const usersBefore = usersFingerprint(dir, oldCols);
    const srv = await startServer(FIXED, dir);
    try {
      srv.tidal.failFor.add(srv.tidal.admin.id);   // no sync round may write
      const c = await signedIn(srv.base, {}, srv.tidal.admin);
      assert.equal((await c('GET', '/api/decks')).json.length, counts.decks, 'the decks the admin sees');
      assert.equal((await c('GET', '/api/stats')).json.totalReviews, counts.reviews, 'the reviews the admin sees');
    } finally { await srv.stop(); }
    const after = fingerprints(dir);
    for (const t of KEPT_TABLES) assert.equal(after[t], before[t], `${t} changed`);
    assert.equal(usersFingerprint(dir, oldCols), usersBefore, 'users changed on an old column');
  });
});
