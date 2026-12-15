// The account's status comes from Tidal (sections 5.3, 5.4 and 13.3 of the accounts design): asked at most once a minute,
// only Tidal's explicit refusals (revoked, declined, deleted) end sessions, and a waiting account sees only /api/me.
// Against a real server and the fake Tidal. Servers run with a 300 ms check interval unless a test says otherwise.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, client, signIn, signedIn, waitFor } = require('./helpers');

const TZ = 'Europe/London';
const EVERY = 300;
let ipCounter = 0;
// A distinct address per client keeps the per-address limits out of the way.
const visitor = () => ({ 'cf-connecting-ip': `203.0.113.${100 + (++ipCounter % 150)}`, 'x-timezone': TZ });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function query(srv, sql, ...args) {
  const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
const userRow = (srv, accountId) => query(srv, 'SELECT * FROM users WHERE tidal_account_id = ?', accountId)[0];
const count = (srv, table, where = '1', ...args) => query(srv, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args)[0].n;
const accountCalls = srv => srv.tidal.calls.filter(c => c.route === 'account').length;
const status = async (c, url = '/api/decks') => (await c('GET', url)).status;
// Answers only the status check, leaving every other route to the fake itself.
const onlyAccount = reply => (route, ctx) => (route === 'account' ? reply(ctx) : undefined);

describe('status checks', () => {
  let srv;
  before(async () => { srv = await startServer({ TIDAL_CHECK_EVERY_MS: String(EVERY) }); });
  after(() => srv.stop());
  const calls = () => accountCalls(srv);

  test('revoked, declined and deleted end the account\'s sessions', async () => {
    for (const reason of ['revoked', 'declined', 'deleted']) {
      const account = srv.tidal.addAccount();
      const one = await signedIn(srv.base, visitor(), account);
      const two = await signedIn(srv.base, visitor(), account);
      assert.equal((await one('POST', '/api/decks', { name: 'Keep me' })).status, 200);
      const row = userRow(srv, account.id);
      assert.ok(row.tidal_grant_enc);

      srv.tidal.endGrants(account.id, reason);
      await sleep(EVERY + 100);
      await one('GET', '/api/me');   // the request that finds the check due
      await waitFor(async () => (await status(one)) === 401 && (await status(two)) === 401, 4000, `${reason}: a session was still open`);
      assert.equal((await one('GET', '/api/me')).json.account, null, reason);
      const after = userRow(srv, account.id);
      assert.equal(after.tidal_grant_enc, null, reason);
      assert.equal(count(srv, 'auth_sessions', 'user_id = ?', row.id), 0, reason);
      assert.equal(count(srv, 'decks', 'user_id = ?', row.id), 1, `${reason}: the decks must stay`);
      if (reason === 'declined') assert.equal(after.tidal_status, 'declined');
    }
  });

  test('nothing else ends a session', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const cases = [
      ['Tidal is down', () => { srv.tidal.down = true; }, () => { srv.tidal.down = false; }],
      ['a 500', () => { srv.tidal.answer = onlyAccount(() => ({ status: 500, body: { error: 'boom' } })); }],
      ['an unknown grant', () => { srv.tidal.answer = onlyAccount(() => ({ status: 401, body: { error: 'unknown_grant' } })); }],
      ['a reply that is not an account', () => { srv.tidal.answer = onlyAccount(() => ({ status: 200, body: { nonsense: true } })); }],
      ['a grant ended as other', () => { srv.tidal.answer = onlyAccount(() => ({ status: 403, body: { error: 'grant_ended', reason: 'other' } })); }],
      ['another account\'s details', () => { srv.tidal.answer = onlyAccount(() => ({ status: 200, body: { account: { ...account, id: srv.tidal.admin.id, username: 'someone' } } })); }],
    ];
    for (const [name, on, off] of cases) {
      on();
      const before = calls();
      for (let i = 0; i < 3; i++) {
        await sleep(EVERY + 50);
        assert.equal(await status(c), 200, `${name}: /api/decks after check ${i + 1}`);
      }
      // Let the last check finish before looking.
      await waitFor(() => calls() > before, 2000, `${name}: Tidal was never asked`);
      assert.equal(await status(c), 200, name);
      assert.equal((await c('GET', '/api/me')).json.account.username, account.username, name);
      assert.ok(userRow(srv, account.id).tidal_grant_enc, name);
      (off ?? (() => { srv.tidal.answer = null; }))();
    }
  });

  test('a waiting account sees only /api/me', async () => {
    const account = srv.tidal.addAccount({ status: 'pending', username: 'waiting' });
    const c = client(srv.base, visitor());
    const r = await signIn(c, srv.base, account);
    assert.equal(r.status, 302);
    assert.equal(r.location, '/');
    assert.equal((await c('GET', '/api/me')).json.account.status, 'pending');
    for (const [method, url, body] of [
      ['GET', '/api/decks'], ['GET', '/api/settings'], ['POST', '/api/decks', { name: 'Nope' }], ['GET', '/api/study'],
      ['POST', '/api/account/sign-out-others'], ['DELETE', '/api/account', { confirm: 'DELETE' }], ['GET', '/api/nothing-here'],
    ]) {
      const reply = await c(method, url, body);
      assert.equal(reply.status, 403, `${method} ${url}`);
      assert.deepEqual(reply.json, { error: 'Your account is waiting for approval.' }, `${method} ${url}`);
    }
    assert.equal((await c('GET', '/media/x')).status, 403);
    assert.equal((await c('GET', '/api/health')).status, 200);
    assert.equal((await c('POST', '/api/logout')).status, 200);
    assert.equal((await c('GET', '/api/me')).json.account, null);
  });

  test('approval opens the app', async () => {
    const account = srv.tidal.addAccount({ status: 'pending' });
    const c = await signedIn(srv.base, visitor(), account);
    assert.equal(await status(c), 403);
    srv.tidal.setStatus(account.id, 'approved');
    await waitFor(async () => (await c('GET', '/api/me')).json.account?.status === 'approved', 4000, 'the approval was not seen');
    assert.equal(await status(c), 200);
    assert.equal(userRow(srv, account.id).tidal_status, 'approved');
  });

  test('a declined account\'s sessions end, whatever the page was doing', async () => {
    const account = srv.tidal.addAccount({ status: 'pending' });
    const c = await signedIn(srv.base, visitor(), account);
    srv.tidal.setStatus(account.id, 'declined');
    await sleep(EVERY + 100);
    await waitFor(async () => (await c('GET', '/api/me')).json.account === null, 4000, 'the decline was not seen');
    assert.equal(await status(c), 401);
  });

  test('a declined row ends the session at once', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    try { db.prepare("UPDATE users SET tidal_status = 'declined' WHERE tidal_account_id = ?").run(account.id); } finally { db.close(); }
    assert.equal(await status(c), 401);
    assert.equal((await c('GET', '/api/me')).json.account, null);
    assert.equal(count(srv, 'auth_sessions', 'user_id = ?', userRow(srv, account.id).id), 0);
  });

  test('a session for a user row that has gone is ended', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const id = userRow(srv, account.id).id;
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    try {
      db.pragma('foreign_keys = OFF');
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    } finally { db.close(); }
    assert.equal(await status(c), 401);
    assert.equal((await c('GET', '/api/me')).json.account, null);
    assert.equal(count(srv, 'auth_sessions', 'user_id = ?', id), 0);
  });

  test('the username and display name follow Tidal', async () => {
    const account = srv.tidal.addAccount({ username: 'before_name', displayName: 'Before Name' });
    const c = await signedIn(srv.base, visitor(), account);
    srv.tidal.accounts.get(account.id).username = 'after_name';
    srv.tidal.accounts.get(account.id).displayName = 'After Name';
    srv.tidal.accounts.get(account.id).role = 'admin';
    await sleep(EVERY + 100);
    await waitFor(async () => (await c('GET', '/api/me')).json.account.username === 'after_name', 4000, 'the new name was not seen');
    const me = (await c('GET', '/api/me')).json.account;
    assert.equal(me.displayName, 'After Name');
    assert.equal(me.role, 'admin');
    const row = userRow(srv, account.id);
    assert.equal(row.username, 'after_name');
    assert.equal(row.tidal_role, 'admin');
  });

  test('a Tidal username another row has is not taken (the existing row keeps its name)', async () => {
    const other = srv.tidal.addAccount({ username: 'Shared_Name' });
    await signedIn(srv.base, visitor(), other);
    const account = srv.tidal.addAccount({ username: 'my_own_name' });
    const c = await signedIn(srv.base, visitor(), account);
    srv.tidal.accounts.get(account.id).username = 'shared_name';
    await sleep(EVERY + 100);
    const before = calls();
    // /api/me waits for the check that is due, so its answer is the one after the check.
    assert.equal((await c('GET', '/api/me')).json.account.username, 'my_own_name');
    assert.equal(calls() - before, 1, 'Tidal was not asked');
    assert.equal(userRow(srv, other.id).username, 'Shared_Name');
  });

  test('one check at a time per account', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    srv.tidal.answer = onlyAccount(async () => { await sleep(400); });
    await sleep(EVERY + 100);
    const before = calls();
    await Promise.all([
      ...Array.from({ length: 10 }, () => c('GET', '/api/me')),
      ...Array.from({ length: 5 }, () => c('GET', '/api/decks')),
    ]);
    srv.tidal.answer = null;
    assert.equal(calls() - before, 1);
  });

  test('a reply about an old grant is ignored once the account has signed in again', async () => {
    const account = srv.tidal.addAccount();
    const first = await signedIn(srv.base, visitor(), account);
    let release;
    const held = new Promise(r => { release = r; });
    srv.tidal.answer = onlyAccount(async () => { await held; return { status: 403, body: { error: 'grant_ended', reason: 'revoked' } }; });
    await sleep(EVERY + 100);
    await first('GET', '/api/decks');   // starts a check that Tidal holds
    await waitFor(() => srv.tidal.calls.some(x => x.route === 'account' && x.accountId === account.id && x.grant), 2000);
    const second = await signedIn(srv.base, visitor(), account);   // a new grant
    release();
    await sleep(300);
    srv.tidal.answer = null;
    assert.equal(await status(second), 200, 'the new sign-in was ended by an answer about the old grant');
    assert.ok(userRow(srv, account.id).tidal_grant_enc);
  });

  test('the grant is never logged', async () => {
    const ids = [...srv.tidal.accounts.keys(), ...srv.tidal.deleted.map(d => d.id)];
    for (const grant of ids.flatMap(id => srv.tidal.grantsOf(id))) {
      assert.ok(!srv.output().includes(grant), 'a grant appears in the log');
    }
  });

  test('a grant that can\'t be read is tried once a minute and logged once', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const id = userRow(srv, account.id).id;
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    try { db.prepare("UPDATE users SET tidal_grant_enc = 'bm90IGEgZ3JhbnQ=' WHERE id = ?").run(id); } finally { db.close(); }
    const before = calls();
    const lines = () => srv.output().split('\n').filter(l => l.includes(`Account ${id}:`)).length;
    for (let i = 0; i < 3; i++) {
      await sleep(EVERY + 100);
      assert.equal(await status(c), 200);
      assert.equal((await c('GET', '/api/me')).status, 200);
    }
    assert.equal(calls(), before, 'Tidal was asked with a grant that could not be read');
    assert.equal(lines(), 1);
    assert.ok(userRow(srv, account.id).tidal_checked_at > Date.now() - 2000);
    assert.ok(!srv.output().includes('SyntaxError') && !srv.output().includes('Unsupported state'), 'an unhandled decrypt error was logged');
  });

  test('a hung Tidal holds nothing up', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    srv.tidal.answer = onlyAccount(() => new Promise(() => {}));
    await sleep(EVERY + 100);
    let t = Date.now();
    const me = await c('GET', '/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.account.status, 'approved');
    assert.ok(Date.now() - t < 3500, `/api/me took ${Date.now() - t} ms`);
    t = Date.now();
    assert.equal(await status(c), 200);
    assert.ok(Date.now() - t < 1000, `/api/decks took ${Date.now() - t} ms`);
    srv.tidal.answer = null;
  });
});

describe('the default interval', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('Tidal is asked at most once a minute', async () => {
    const c = await signedIn(srv.base, visitor());
    for (let i = 0; i < 10; i++) assert.equal(await status(c), 200);
    assert.equal(accountCalls(srv), 0, 'the sign-in counts as the check');
  });

  test('recent use is recorded at most hourly', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const at = userRow(srv, account.id).active_at;
    assert.ok(at > Date.now() - 60000);
    await sleep(50);
    for (let i = 0; i < 3; i++) await status(c);
    assert.equal(userRow(srv, account.id).active_at, at);
  });

  test('a use more than an hour after the last is recorded', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const old = Date.now() - 2 * 3600 * 1000;
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    try { db.prepare('UPDATE users SET active_at = ? WHERE tidal_account_id = ?').run(old, account.id); } finally { db.close(); }
    assert.equal(await status(c), 200);
    assert.ok(userRow(srv, account.id).active_at > Date.now() - 60000);
  });

  test('a swap reply that calls the account declined refuses the sign-in and changes nothing else', async () => {
    const account = srv.tidal.addAccount();
    const other = await signedIn(srv.base, visitor(), account);
    const before = userRow(srv, account.id);
    srv.tidal.answer = (route) => (route === 'token'
      ? { status: 200, body: { account: { id: account.id, username: account.username, displayName: account.displayName, status: 'declined', role: 'user' }, grant: 'g'.repeat(43) } }
      : undefined);
    const c = client(srv.base, visitor());
    const r = await signIn(c, srv.base, account);
    srv.tidal.answer = null;
    assert.equal(r.location, '/?signin=failed');
    assert.equal(await status(c), 401);
    // The row is as it was, and the account's other session carries on until Tidal itself refuses its grant.
    const after = userRow(srv, account.id);
    assert.equal(after.tidal_status, 'approved');
    assert.equal(after.tidal_grant_enc, before.tidal_grant_enc);
    assert.equal(await status(other), 200);
  });
});
