// Signing in through Tidal (sections 5.2, 5.4, 6.3 and 13.2 of the accounts design): the hand-over, the flow cookie, the
// session, the routes that replaced the passwords, and "Delete my GetFlashed data" and restore. Against a real server and
// the fake Tidal.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, client, signIn, signedIn } = require('./helpers');
const flowLib = require('../lib/auth-flow.js');
const { createTidalClient, endedReason, isAccount } = require('../lib/tidal-client.js');

const TZ = 'Europe/London';
let ipCounter = 0;
// A distinct address per client keeps the per-address limits out of the way.
const visitor = (extra = {}) => ({ 'cf-connecting-ip': `203.0.113.${++ipCounter}`, 'x-timezone': TZ, ...extra });
const FAILED = '/?signin=failed';

const open = srv => new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
function query(srv, sql, ...args) {
  const db = open(srv);
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
function change(srv, sql, ...args) {
  const db = new Database(path.join(srv.dataDir, 'data.db'));
  try { return db.prepare(sql).run(...args); } finally { db.close(); }
}
const count = (srv, table, where = '1', ...args) => query(srv, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args)[0].n;
const userRow = (srv, accountId) => query(srv, 'SELECT * FROM users WHERE tidal_account_id = ?', accountId)[0];
const setCookieLine = (r, name) => r.setCookie?.split('\n').find(l => l.startsWith(name + '='));

// Starts a sign-in and returns what Tidal would be sent, and what its approve step would do.
async function begin(c, srv, account, via = 'password') {
  const start = await c('GET', `/auth/start?via=${via}`);
  const to = new URL(start.location);
  const state = to.searchParams.get('state');
  const code = srv.tidal.approve({ state, challenge: to.searchParams.get('code_challenge'), accountId: account.id });
  return { start, to, state, code };
}
const callback = (c, code, state) => c('GET', `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);

describe('sign-in through Tidal', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('start sets the flow cookie and sends the browser to Tidal', async () => {
    const c = client(srv.base, visitor());
    const r = await c('GET', '/auth/start?via=password');
    assert.equal(r.status, 302);
    assert.ok(r.location.startsWith(`${srv.tidal.url}/connect?app=flashcards&state=`), r.location);
    const to = new URL(r.location);
    assert.match(to.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
    assert.match(to.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(to.searchParams.get('via'), 'password');
    assert.equal(to.searchParams.get('app'), 'flashcards');
    const line = setCookieLine(r, 'gf_flow');
    assert.ok(line, 'no gf_flow cookie');
    assert.match(line, /HttpOnly/i);
    assert.match(line, /SameSite=Lax/i);
    assert.match(line, /Path=\/auth(;|$)/);
    assert.match(line, /Max-Age=600(;|$)/);
    assert.doesNotMatch(line, /Domain=/i);
    assert.doesNotMatch(line, /Secure/i);
    assert.match(r.headers.get('cache-control'), /no-store/);
  });

  test('over HTTPS (through the tunnel) the flow cookie is Secure', async () => {
    const c = client(srv.base, visitor({ 'x-forwarded-proto': 'https' }));
    const r = await c('GET', '/auth/start?via=password');
    assert.match(setCookieLine(r, 'gf_flow'), /; Secure/i);
    assert.doesNotMatch(setCookieLine(r, 'gf_flow'), /Domain=/i);
  });

  test('google and signup pass through; anything else is a failed sign-in', async () => {
    for (const via of ['google', 'signup']) {
      const r = await client(srv.base, visitor())('GET', `/auth/start?via=${via}`);
      assert.equal(new URL(r.location).searchParams.get('via'), via);
    }
    for (const url of ['/auth/start?via=other', '/auth/start', '/auth/start?via=password&via=google', '/auth/start?via[]=password']) {
      const r = await client(srv.base, visitor())('GET', url);
      assert.equal(r.status, 302, url);
      assert.equal(r.location, FAILED, url);
      assert.equal(r.setCookie, null, `${url} must not start a flow`);
    }
  });

  test('start is limited to 30 per address in 15 minutes', async () => {
    const mine = { 'cf-connecting-ip': '198.51.100.77' };
    for (let i = 0; i < 30; i++) {
      const r = await client(srv.base, mine)('GET', '/auth/start?via=password');
      assert.ok(r.location.startsWith(srv.tidal.url), `start ${i + 1}`);
    }
    const over = await client(srv.base, mine)('GET', '/auth/start?via=password');
    assert.equal(over.status, 302);
    assert.equal(over.location, FAILED);
    assert.equal(over.setCookie, null);
    const other = await client(srv.base, { 'cf-connecting-ip': '198.51.100.78' })('GET', '/auth/start?via=password');
    assert.ok(other.location.startsWith(srv.tidal.url));
  });

  test('callback signs in, starts a 90-day session and clears the flow cookie', async () => {
    const account = srv.tidal.addAccount({ username: 'alice', displayName: 'Alice A' });
    const c = client(srv.base, visitor());
    const r = await signIn(c, srv.base, account);
    assert.equal(r.status, 302);
    assert.equal(r.location, '/');
    const flow = setCookieLine(r, 'gf_flow');
    assert.ok(flow, 'the flow cookie is not cleared');
    assert.match(flow, /Path=\/auth(;|$)/);
    assert.ok(/Max-Age=0(;|$)/.test(flow) || /Expires=Thu, 01 Jan 1970/.test(flow), flow);
    const sid = setCookieLine(r, 'gf.sid');
    assert.ok(sid, 'no session cookie');
    assert.match(sid, /HttpOnly/i);
    assert.match(sid, /SameSite=Lax/i);
    // express-session writes the end of the 90 days as an Expires date (it has no Max-Age).
    const expires = Date.parse(/Expires=([^;]+)/.exec(sid)?.[1]);
    assert.ok(Math.abs(expires - (Date.now() + 90 * 86400000)) < 60000, sid);
    assert.match(sid, /Path=\/(;|$)/);
    assert.doesNotMatch(sid, /Domain=/i);

    const me = await c('GET', '/api/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.json.account, { id: account.id, username: 'alice', displayName: 'Alice A', status: 'approved', role: 'user' });
    assert.equal(me.json.tidalUrl, srv.tidal.url);
    assert.match(me.headers.get('cache-control'), /no-store/);

    const row = userRow(srv, account.id);
    const [grant] = srv.tidal.grantsOf(account.id);
    assert.ok(row.tidal_grant_enc && row.tidal_grant_enc !== grant, 'the grant must be stored encrypted');
    assert.ok(!row.tidal_grant_enc.includes(grant));
    assert.match(row.password_hash, /^tidal\$/);
    assert.equal(row.tidal_status, 'approved');
    assert.equal(row.tidal_role, 'user');
    assert.equal(row.display_name, 'Alice A');
    assert.ok(row.tidal_checked_at > Date.now() - 60000 && row.active_at > Date.now() - 60000);
    // The session holds the Tidal account id.
    const sess = query(srv, 'SELECT data FROM auth_sessions WHERE user_id = ?', row.id).map(s => JSON.parse(s.data));
    assert.equal(sess.length, 1);
    assert.equal(sess[0].accountId, account.id);
    assert.ok(Math.abs(sess[0].signedInAt - Date.now()) < 60000);
  });

  test('a planted session id is replaced at sign-in', async () => {
    const c = client(srv.base, visitor());
    c.set('gf.sid', 's%3Aplanted');
    const r = await signIn(c, srv.base, srv.tidal.addAccount());
    assert.equal(r.location, '/');
    const sid = c.cookies()['gf.sid'];
    assert.ok(sid && sid !== 's%3Aplanted' && !sid.includes('planted'), 'the planted session id was kept');
  });

  test('signing in as another account on the same browser ends the old session for good', async () => {
    const first = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), first);
    const before = c.cookies()['gf.sid'];
    const old = client(srv.base, visitor());
    old.set('gf.sid', before);
    assert.equal((await old('GET', '/api/me')).json.account.id, first.id);
    const second = srv.tidal.addAccount();
    assert.equal((await signIn(c, srv.base, second)).location, '/');
    assert.notEqual(c.cookies()['gf.sid'], before);
    assert.equal((await c('GET', '/api/me')).json.account.id, second.id);
    assert.equal((await old('GET', '/api/me')).json.account, null, 'the old session id still works');
    assert.equal((await old('GET', '/api/decks')).status, 401);
  });

  test('callback failures all land on /?signin=failed and start no session', async () => {
    const account = srv.tidal.addAccount();
    const cases = {
      'a wrong state': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        return { c, ...f, run: () => callback(c, f.code, 'x'.repeat(43)) };
      },
      'no flow cookie': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        c.clear();
        return { c, ...f, run: () => callback(c, f.code, f.state) };
      },
      'a changed flow cookie': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        const value = c.cookies().gf_flow;
        const at = value.length - 10;
        c.set('gf_flow', value.slice(0, at) + (value[at] === 'A' ? 'B' : 'A') + value.slice(at + 1), '/auth');
        return { c, ...f, run: () => callback(c, f.code, f.state) };
      },
      'an unknown code': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        const code = crypto.randomBytes(32).toString('base64url');
        return { c, ...f, code, run: () => callback(c, code, f.state) };
      },
      'a code of the wrong shape': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        return { c, ...f, code: 'sh0rt-c0de', run: () => callback(c, 'sh0rt-c0de', f.state) };
      },
      'no code': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        return { c, ...f, run: () => c('GET', `/auth/callback?state=${f.state}`) };
      },
      'Tidal down': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        srv.tidal.down = true;
        return { c, ...f, run: () => callback(c, f.code, f.state) };
      },
      'a declined account': async () => {
        const declined = srv.tidal.addAccount({ status: 'declined' });
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, declined);
        return { c, ...f, run: () => callback(c, f.code, f.state) };
      },
      'a declined account Tidal let through': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        const grant = crypto.randomBytes(32).toString('base64url');
        srv.tidal.answer = async name => (name === 'token'
          ? { status: 200, body: { account: { id: crypto.randomUUID(), username: 'late', displayName: 'Late', status: 'declined', role: 'user' }, grant } } : undefined);
        return { c, ...f, run: () => callback(c, f.code, f.state), grant };
      },
      'an account that is not one': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        const grant = crypto.randomBytes(32).toString('base64url');
        srv.tidal.answer = async name => (name === 'token' ? { status: 200, body: { account: { id: 'not-a-uuid', username: 'x', displayName: 'X', status: 'approved', role: 'user' }, grant } } : undefined);
        return { c, ...f, run: () => callback(c, f.code, f.state), grant };
      },
      'a grant that is not one': async () => {
        const c = client(srv.base, visitor());
        const f = await begin(c, srv, account);
        srv.tidal.answer = async name => (name === 'token'
          ? { status: 200, body: { account: { id: account.id, username: 'x', displayName: 'X', status: 'approved', role: 'user' }, grant: 'short' } } : undefined);
        return { c, ...f, run: () => callback(c, f.code, f.state) };
      },
    };
    for (const [name, make] of Object.entries(cases)) {
      const { c, code, state, grant, run } = await make();
      const logged = srv.output().length;
      let r;
      try { r = await run(); } finally { srv.tidal.down = false; srv.tidal.answer = null; }
      assert.equal(r.status, 302, name);
      assert.equal(r.location, FAILED, name);
      const flow = setCookieLine(r, 'gf_flow');
      assert.ok(!flow || /Max-Age=0|Expires=Thu, 01 Jan 1970/.test(flow), `${name}: the flow cookie must not stay`);
      assert.ok(!setCookieLine(r, 'gf.sid') || !c.cookies()['gf.sid'], `${name}: a session started`);
      assert.equal((await c('GET', '/api/me')).json.account, null, name);
      assert.equal((await c('GET', '/api/decks')).status, 401, name);
      const out = srv.output().slice(logged);
      assert.match(out, /Sign-in through Tidal failed: /, name);
      for (const secret of [code, state, grant]) assert.ok(!secret || !out.includes(secret), `${name}: a code, state or grant is in the log`);
    }
    assert.equal(count(srv, 'users', 'tidal_account_id = ?', account.id), 0, 'a failed sign-in made a row');
  });

  test('a flow cookie a browser made up, with the right state, is refused', async () => {
    const account = srv.tidal.addAccount();
    const c = client(srv.base, visitor());
    const f = await begin(c, srv, account);
    // Expiry is covered by the unit test below (the secret that signs a real one isn't known here).
    c.set('gf_flow', Buffer.from(JSON.stringify({ state: f.state, verifier: 'v'.repeat(43), exp: Date.now() + 60000 })).toString('base64url') + '.' + 'A'.repeat(43), '/auth');
    assert.equal((await callback(c, f.code, f.state)).location, FAILED);
  });

  test('the same callback twice: the second fails and the first session still works (Review Focus 2)', async () => {
    const account = srv.tidal.addAccount();
    const c = client(srv.base, visitor());
    const f = await begin(c, srv, account);
    const flowValue = c.cookies().gf_flow;
    const first = await callback(c, f.code, f.state);
    assert.equal(first.location, '/');
    assert.equal((await c('GET', '/api/decks')).status, 200);
    // A reload: the browser has dropped the flow cookie, so there is nothing to check the state against.
    const again = await callback(c, f.code, f.state);
    assert.equal(again.location, FAILED);
    assert.equal((await c('GET', '/api/decks')).status, 200);
    // Even with the flow cookie replayed, the code is single use.
    c.set('gf_flow', flowValue, '/auth');
    const replay = await callback(c, f.code, f.state);
    assert.equal(replay.location, FAILED);
    assert.equal((await c('GET', '/api/decks')).status, 200, 'a refused callback ended the session');
    assert.equal(srv.tidal.grantsOf(account.id).length, 1, 'a second grant was issued');
  });

  test('a password-era session gets the preview, not an error (Review Focus 1)', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const row = userRow(srv, account.id);
    // Its row is gone: the browser still holds the cookie.
    change(srv, 'DELETE FROM auth_sessions WHERE user_id = ?', row.id);
    let me = await c('GET', '/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.account, null);
    assert.equal(me.json.tidalUrl, srv.tidal.url);
    assert.equal((await c('GET', '/api/decks')).status, 401);

    // And a session row from before the switch: a user id and a name, no Tidal account.
    const old = client(srv.base, visitor());
    await signIn(old, srv.base, account);
    change(srv, "UPDATE auth_sessions SET data = json_remove(data, '$.accountId', '$.signedInAt') WHERE user_id = ?", row.id);
    me = await old('GET', '/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.account, null);
    assert.equal((await old('GET', '/api/decks')).status, 401);
    assert.equal((await old('GET', '/api/settings')).status, 401);
  });

  test('a session for another account’s row is no session', async () => {
    const a = await signedIn(srv.base, visitor());
    const b = await signedIn(srv.base, visitor());
    const rowA = userRow(srv, a.account.id);
    // A session that names A's row but B's account: neither is trusted.
    change(srv, "UPDATE auth_sessions SET data = json_set(data, '$.accountId', ?) WHERE user_id = ?", b.account.id, rowA.id);
    assert.equal((await a('GET', '/api/me')).json.account, null);
    assert.equal((await a('GET', '/api/decks')).status, 401);
  });

  test('a Tidal username another row already has (Review Focus 3)', async () => {
    change(srv, "INSERT INTO users (username, password_hash, created_at) VALUES ('clash', 'x', 1)");
    const before = JSON.stringify(query(srv, "SELECT * FROM users WHERE username = 'clash'"));
    const account = srv.tidal.addAccount({ username: 'Clash' });
    const c = client(srv.base, visitor());
    const r = await signIn(c, srv.base, account);
    assert.equal(r.location, '/');
    assert.equal(userRow(srv, account.id).username, `Clash~${account.id.slice(0, 6)}`);
    assert.equal(JSON.stringify(query(srv, "SELECT * FROM users WHERE username = 'clash'")), before, 'the other row changed');
    assert.equal((await c('GET', '/api/me')).status, 200);
    // Signing in again keeps that name while the clash lasts.
    assert.equal((await signIn(client(srv.base, visitor()), srv.base, account)).location, '/');
    assert.equal(userRow(srv, account.id).username, `Clash~${account.id.slice(0, 6)}`);
  });

  test('an empty display name shows the username', async () => {
    const account = srv.tidal.addAccount({ username: 'no_display', displayName: '' });
    const c = await signedIn(srv.base, visitor(), account);
    assert.equal(userRow(srv, account.id).display_name, '', 'Tidal’s empty name is kept as it came');
    const me = await c('GET', '/api/me');
    assert.equal(me.json.account.displayName, 'no_display');
  });

  test('signing in again updates the username and keeps the data', async () => {
    const account = srv.tidal.addAccount({ username: 'before_name', displayName: 'Before' });
    const c = await signedIn(srv.base, visitor(), account);
    const id = userRow(srv, account.id).id;
    assert.equal((await c('POST', '/api/decks', { name: 'Kept' })).status, 200);
    account.username = 'after_name';
    account.displayName = 'After';
    const again = client(srv.base, visitor());
    assert.equal((await signIn(again, srv.base, account)).location, '/');
    const row = userRow(srv, account.id);
    assert.equal(row.id, id);
    assert.equal(row.username, 'after_name');
    assert.equal(row.display_name, 'After');
    assert.equal(count(srv, 'users', 'tidal_account_id = ?', account.id), 1);
    assert.deepEqual((await again('GET', '/api/decks')).json.map(d => d.name), ['Kept']);
    assert.equal((await again('GET', '/api/me')).json.account.username, 'after_name');
  });

  test('the password routes are gone', async () => {
    const c = await signedIn(srv.base, visitor());
    for (const [method, url] of [
      ['POST', '/api/auth/register'], ['POST', '/api/auth/login'], ['POST', '/api/auth/logout'], ['POST', '/api/account/password'],
      ['GET', '/api/auth/config'], ['GET', '/api/auth/me'],
    ]) {
      const r = await c(method, url, method === 'POST' ? {} : undefined);
      assert.equal(r.status, 404, `${method} ${url}`);
    }
  });

  test('logout ends this device only', async () => {
    const account = srv.tidal.addAccount();
    const one = await signedIn(srv.base, visitor(), account);
    const two = await signedIn(srv.base, visitor(), account);
    const cross = await one('POST', '/api/logout', undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(cross.status, 403);
    assert.equal((await one('GET', '/api/me')).json.account.id, account.id, 'a cross-site logout worked');
    const out = await one('POST', '/api/logout');
    assert.equal(out.status, 200);
    assert.equal((await one('GET', '/api/me')).json.account, null);
    assert.equal((await one('GET', '/api/decks')).status, 401);
    assert.equal((await two('GET', '/api/me')).json.account.id, account.id);
    assert.equal((await two('GET', '/api/decks')).status, 200);
    assert.equal((await client(srv.base, visitor())('POST', '/api/logout')).status, 200);
  });

  test('sign out other devices ends the others', async () => {
    const account = srv.tidal.addAccount();
    const one = await signedIn(srv.base, visitor(), account);
    const two = await signedIn(srv.base, visitor(), account);
    const r = await one('POST', '/api/account/sign-out-others');
    assert.equal(r.json.signedOut, 1);
    assert.equal((await one('GET', '/api/decks')).status, 200);
    assert.equal((await two('GET', '/api/decks')).status, 401);
  });

  test('the account routes refuse a cross-site request', async () => {
    const c = await signedIn(srv.base, visitor());
    for (const [method, url, body] of [['DELETE', '/api/account', { confirm: 'DELETE' }], ['POST', '/api/account/restore', { confirm: 'RESTORE', backup: {} }],
      ['POST', '/api/account/sign-out-others', undefined]]) {
      const r = await c(method, url, body, { 'sec-fetch-site': 'cross-site' });
      assert.equal(r.status, 403, url);
    }
    assert.equal((await c('GET', '/api/decks')).status, 200);
  });
});

describe('a waiting account', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('signs in, sees /api/me, and reaches nothing else', async () => {
    const account = srv.tidal.addAccount({ status: 'pending', username: 'waiting', displayName: 'Waiting W' });
    const c = client(srv.base, visitor());
    assert.equal((await signIn(c, srv.base, account)).location, '/');
    const me = await c('GET', '/api/me');
    assert.deepEqual(me.json.account, { id: account.id, username: 'waiting', displayName: 'Waiting W', status: 'pending', role: 'user' });
    const row = userRow(srv, account.id);
    assert.equal(row.tidal_status, 'pending');

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    for (const [method, url, body] of [
      ['GET', '/api/decks'], ['POST', '/api/decks', { name: 'Nope' }], ['GET', '/api/study'], ['GET', '/api/stats'], ['GET', '/api/exams'],
      ['POST', '/api/exams', { name: 'Nope', examAt: Date.now() + 1e9 }], ['GET', '/api/settings'], ['PUT', '/api/settings', { newPerDay: 3 }],
      ['PUT', '/api/settings/api-key', { apiKey: 'sk-ant-good', provider: 'anthropic' }], ['GET', '/api/account/export'],
      ['POST', '/api/account/restore', { confirm: 'RESTORE', backup: { format: 'getflashed-backup', version: 1 } }],
      ['DELETE', '/api/account', { confirm: 'DELETE' }], ['POST', '/api/account/sign-out-others'], ['GET', '/api/search?q=a'],
      ['GET', '/api/tidal'], ['POST', '/api/decks/import', {}], ['POST', '/api/cards/x/explain', {}],
    ]) {
      const r = await c(method, url, body);
      assert.equal(r.status, 403, `${method} ${url}`);
    }
    const upload = await fetch(srv.base + '/api/media', { method: 'POST', body: png, headers: { 'content-type': 'image/png', cookie: c.cookie(), 'cf-connecting-ip': '203.0.113.200' } });
    assert.equal(upload.status, 403);
    const media = await fetch(srv.base + '/media/anything', { headers: { cookie: c.cookie() } });
    assert.equal(media.status, 403);
    assert.equal(count(srv, 'decks', 'user_id = ?', row.id), 0);
    assert.equal(count(srv, 'exams', 'user_id = ?', row.id), 0);
    assert.equal(count(srv, 'media', 'user_id = ?', row.id), 0);

    // Once Tidal approves (the status check writes this) the same session opens the app.
    change(srv, "UPDATE users SET tidal_status = 'approved' WHERE id = ?", row.id);
    assert.equal((await c('GET', '/api/decks')).status, 200);
    // And a decline ends the session (the account gate), so it is no session at all.
    change(srv, "UPDATE users SET tidal_status = 'declined' WHERE id = ?", row.id);
    assert.equal((await c('GET', '/api/decks')).status, 401);
  });

  test('can sign out', async () => {
    const c = client(srv.base, visitor());
    await signIn(c, srv.base, srv.tidal.addAccount({ status: 'pending' }));
    assert.equal((await c('POST', '/api/logout')).status, 200);
    assert.equal((await c('GET', '/api/me')).json.account, null);
  });
});

describe('the flow cookie', () => {
  const secret = 's'.repeat(40);
  const flip = (text, at) => text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1);

  test('is signed and expires', () => {
    const f = flowLib.newFlow(secret);
    assert.match(f.state, /^[A-Za-z0-9_-]{43}$/);
    assert.match(f.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(f.state, f.verifier);
    assert.equal(f.challenge, crypto.createHash('sha256').update(f.verifier).digest('base64url'));
    assert.deepEqual(flowLib.readFlow(secret, f.cookie), { state: f.state, verifier: f.verifier });
    assert.equal(flowLib.readFlow(secret, flowLib.newFlow(secret, Date.now() - 601_000).cookie), null);
    assert.ok(flowLib.readFlow(secret, flowLib.newFlow(secret, Date.now() - 590_000).cookie));
    const [payload, signature] = f.cookie.split('.');
    assert.equal(flowLib.readFlow(secret, `${flip(payload, 10)}.${signature}`), null);
    assert.equal(flowLib.readFlow(secret, `${payload}.${flip(signature, 5)}`), null);
    assert.equal(flowLib.readFlow('t'.repeat(40), f.cookie), null);
    for (const bad of ['garbage', '', '.', 'a.b.c', `${payload}.`, `.${signature}`, null, undefined, 42]) assert.equal(flowLib.readFlow(secret, bad), null, String(bad));
    // A correctly signed payload that is not a flow is not one either.
    const odd = Buffer.from(JSON.stringify({ state: 'short', verifier: 'short', exp: Date.now() + 60000 })).toString('base64url');
    const mac = crypto.createHmac('sha256', crypto.createHmac('sha256', secret).update('gf_flow').digest()).update(odd).digest('base64url');
    assert.equal(flowLib.readFlow(secret, `${odd}.${mac}`), null);
  });

  test('is signed with a key of its own', () => {
    // The signature is HMAC-SHA256 under HMAC-SHA256(secret, 'gf_flow'), and not under the secret itself.
    const f = flowLib.newFlow(secret);
    const [payload, signature] = f.cookie.split('.');
    const key = crypto.createHmac('sha256', secret).update('gf_flow').digest();
    assert.equal(signature, crypto.createHmac('sha256', key).update(payload).digest('base64url'));
    assert.notEqual(signature, crypto.createHmac('sha256', secret).update(payload).digest('base64url'));
  });

  test('every flow has a state and a verifier of its own', () => {
    const a = flowLib.newFlow(secret), b = flowLib.newFlow(secret);
    assert.notEqual(a.state, b.state);
    assert.notEqual(a.verifier, b.verifier);
  });

  test('readCookie finds a cookie by name', () => {
    const req = { headers: { cookie: 'a=1; gf_flow=abc.def; b=2' } };
    assert.equal(flowLib.readCookie(req, 'gf_flow'), 'abc.def');
    assert.equal(flowLib.readCookie(req, 'gf'), null);
    assert.equal(flowLib.readCookie({ headers: {} }, 'a'), null);
  });
});

describe('the Tidal client', () => {
  let srv, tidal;
  before(async () => {
    srv = await startServer();
    tidal = createTidalClient({ url: srv.tidal.url, key: srv.tidal.key, timeoutMs: 1500 });
  });
  after(() => srv.stop());

  const grantFor = async account => {
    const pkce = flowLib.newFlow('x'.repeat(40));
    const code = srv.tidal.approve({ state: pkce.state, challenge: pkce.challenge, accountId: account.id });
    return tidal.token(code, pkce.verifier);
  };

  test('token gives the account and the grant, and null only for an invalid code', async () => {
    const account = srv.tidal.addAccount();
    const got = await grantFor(account);
    assert.equal(got.account.id, account.id);
    assert.match(got.grant, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await tidal.token(crypto.randomBytes(32).toString('base64url'), 'v'.repeat(43)), null);
    srv.tidal.down = true;
    try { await assert.rejects(tidal.token('c', 'v'), /answered 503/); } finally { srv.tidal.down = false; }
    await assert.rejects(createTidalClient({ url: 'http://127.0.0.1:9', key: srv.tidal.key }).token('c', 'v'), /could not be reached/);
    const wrong = createTidalClient({ url: srv.tidal.url, key: 'z'.repeat(40) });
    await assert.rejects(wrong.token('c', 'v'), /answered 401/);
  });

  test('token refuses a reply that is not { account, grant }', async () => {
    for (const out of [{ status: 200, body: {} }, { status: 200, body: { account: {}, grant: 5 } }, { status: 200, body: [] }, { status: 400, body: { error: 'other' } }]) {
      srv.tidal.answer = async name => (name === 'token' ? out : undefined);
      try { await assert.rejects(tidal.token('c', 'v'), /answered|not usable/, JSON.stringify(out)); } finally { srv.tidal.answer = null; }
    }
  });

  test('account says who the grant belongs to, or why it ended, or that nothing is known', async () => {
    const account = srv.tidal.addAccount();
    const { grant } = await grantFor(account);
    assert.equal((await tidal.account(grant)).account.id, account.id);
    assert.deepEqual(await tidal.account('g'.repeat(43)), { error: 'Tidal answered 401' });
    srv.tidal.down = true;
    try { assert.match((await tidal.account(grant)).error, /503/); } finally { srv.tidal.down = false; }
    assert.match((await createTidalClient({ url: 'http://127.0.0.1:9', key: 'k'.repeat(40) }).account(grant)).error, /could not be reached/);
    srv.tidal.endGrants(account.id, 'revoked');
    assert.deepEqual(await tidal.account(grant), { ended: 'revoked' });
    const waiting = srv.tidal.addAccount({ status: 'pending' });
    const pending = await grantFor(waiting);
    assert.equal((await tidal.account(pending.grant)).account.status, 'pending');
  });

  test('call passes the grant and the key, and says what Tidal answered', async () => {
    const account = srv.tidal.addAccount();
    const { grant } = await grantFor(account);
    const r = await tidal.call(grant, 'GET', '/internal/timer?app=flashcards');
    assert.equal(r.status, 200);
    const sent = srv.tidal.calls.filter(c => c.route === 'timer').at(-1);
    assert.equal(sent.grant, grant);
    assert.equal(sent.accountId, account.id);
    const refused = await tidal.call('g'.repeat(43), 'GET', '/internal/timer?app=flashcards');
    assert.deepEqual([refused.status, refused.body], [401, { error: 'unknown_grant' }]);
    await assert.rejects(createTidalClient({ url: 'http://127.0.0.1:9', key: 'k'.repeat(40) }).call(grant, 'GET', '/internal/timer'), /could not be reached/);
  });

  test('deletedAccounts lists them, and throws unless the reply has exactly that shape', async () => {
    const gone = srv.tidal.addAccount();
    srv.tidal.deleteAccount(gone.id);
    const list = await tidal.deletedAccounts();
    assert.ok(list.some(a => a.id === gone.id && Number.isFinite(a.deletedAt)));
    for (const body of [{ accounts: [{ id: gone.id }] }, { accounts: 'x' }, { accounts: [], extra: 1 }, { accounts: [{ id: 'nope', deletedAt: 1 }] }, [], {}]) {
      srv.tidal.answer = async name => (name === 'deleted' ? { status: 200, body } : undefined);
      try { await assert.rejects(tidal.deletedAccounts(), /not usable/, JSON.stringify(body)); } finally { srv.tidal.answer = null; }
    }
    srv.tidal.answer = async name => (name === 'deleted' ? { status: 500, body: {} } : undefined);
    try { await assert.rejects(tidal.deletedAccounts(), /answered 500/); } finally { srv.tidal.answer = null; }
  });

  test('a Tidal that never answers is given up on', async () => {
    srv.tidal.answer = () => new Promise(() => {});
    const slow = createTidalClient({ url: srv.tidal.url, key: srv.tidal.key, timeoutMs: 300 });
    try {
      const started = Date.now();
      await assert.rejects(slow.token('c', 'v'), /did not answer in time/);
      assert.ok(Date.now() - started < 3000);
      assert.match((await slow.account('g'.repeat(43))).error, /did not answer in time/);
    } finally { srv.tidal.answer = null; }
  });

  test('endedReason ends a session only for an explicit refusal', () => {
    for (const reason of ['revoked', 'declined', 'deleted']) assert.equal(endedReason(403, { error: 'grant_ended', reason }), reason);
    for (const [status, body] of [
      [403, { error: 'grant_ended', reason: 'pending' }], [403, { error: 'grant_ended', reason: 'other' }], [403, { error: 'grant_ended' }],
      [403, { error: 'Not for this app.' }], [401, { error: 'unknown_grant' }], [401, { error: 'grant_ended', reason: 'revoked' }],
      [500, { error: 'grant_ended', reason: 'revoked' }], [503, null], [200, { error: 'grant_ended', reason: 'revoked' }], [403, null], [403, 'x'],
    ]) assert.equal(endedReason(status, body), null, `${status} ${JSON.stringify(body)}`);
  });

  test('isAccount checks the contract', () => {
    const good = { id: crypto.randomUUID(), username: 'abc', displayName: 'Abc', status: 'approved', role: 'user' };
    assert.ok(isAccount(good));
    assert.ok(isAccount({ ...good, displayName: '' }));
    assert.ok(isAccount({ ...good, username: 'u'.repeat(64), displayName: 'd'.repeat(100), status: 'pending', role: 'admin' }));
    for (const bad of [
      null, 'x', [], {}, { ...good, id: 'nope' }, { ...good, id: crypto.randomUUID().toUpperCase() }, { ...good, id: 5 }, { ...good, username: '' },
      { ...good, username: 'u'.repeat(65) }, { ...good, username: 5 }, { ...good, displayName: 'd'.repeat(101) }, { ...good, displayName: null },
      { ...good, status: 'banned' }, { ...good, status: undefined }, { ...good, role: 'root' }, { ...good, role: undefined },
    ]) assert.equal(isAccount(bad), false, JSON.stringify(bad));
  });
});

describe('Delete my GetFlashed data', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

  async function fill(c) {
    const deck = (await c('POST', '/api/decks', { name: 'Biology' })).json;
    const card = (await c('POST', `/api/decks/${deck.id}/cards`, { front: 'Q', back: 'A' })).json;
    assert.equal((await c('POST', `/api/cards/${card.id}/review`, { rating: 3, clientId: crypto.randomBytes(8).toString('hex') })).status, 200);
    assert.equal((await c('POST', '/api/exams', { name: 'Final', examAt: Date.now() + 20 * 86400000 })).status, 200);
    const up = await fetch(c.base + '/api/media', { method: 'POST', body: PNG, headers: { 'content-type': 'image/png', cookie: c.cookie(), 'cf-connecting-ip': '198.51.100.99' } });
    assert.equal(up.status, 200);
    assert.equal((await c('PUT', '/api/settings', { newPerDay: 3, desiredRetention: 0.85 })).status, 200);
    assert.equal((await c('PUT', '/api/settings/api-key', { apiKey: 'sk-ant-good-key', provider: 'anthropic' })).status, 200);
    assert.equal((await c('PUT', '/api/settings/reminders', { url: 'https://ntfy.sh/a-topic', service: 'ntfy', time: '07:30' })).status, 200);
  }

  test('asks for the word DELETE, then empties the account and keeps the sign-in', async () => {
    const mine = srv.tidal.addAccount();
    const theirs = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), mine);
    const other = await signedIn(srv.base, visitor(), theirs);
    c.base = other.base = srv.base;
    await fill(c);
    await fill(other);
    const row = userRow(srv, mine.id), rowOther = userRow(srv, theirs.id);
    const tables = ['decks', 'reviews', 'exams', 'media'];
    for (const t of tables) assert.ok(count(srv, t, 'user_id = ?', row.id) > 0, t);
    assert.ok(count(srv, 'cards', 'deck_id IN (SELECT id FROM decks WHERE user_id = ?)', row.id) > 0);
    const othersBefore = Object.fromEntries(tables.map(t => [t, count(srv, t, 'user_id = ?', rowOther.id)]));

    for (const body of [undefined, {}, { confirm: 'delete' }, { confirm: 'Delete' }, { confirm: ' DELETE' }, { confirm: true }, { password: 'x' }]) {
      const r = await c('DELETE', '/api/account', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.error, 'Type DELETE to confirm');
    }
    assert.ok(count(srv, 'decks', 'user_id = ?', row.id) > 0, 'a refused delete removed data');

    const callsBefore = srv.tidal.calls.length;
    const r = await c('DELETE', '/api/account', { confirm: 'DELETE' });
    assert.equal(r.status, 200);
    for (const t of tables) assert.equal(count(srv, t, 'user_id = ?', row.id), 0, t);
    assert.equal(count(srv, 'cards', 'deck_id IN (SELECT id FROM decks WHERE user_id = ?)', row.id), 0);
    assert.equal(count(srv, 'exam_tombstones', 'user_id = ?', row.id), 0);
    const settings = (await c('GET', '/api/settings')).json;
    assert.equal(settings.hasKey, false);
    assert.equal(settings.provider, 'anthropic');
    assert.equal(settings.newPerDay, 20);
    assert.equal(settings.desiredRetention, 0.9);
    assert.equal(settings.fsrsParams, null);
    assert.equal(settings.reminders.hasUrl, false);
    assert.equal(settings.reminders.time, '');
    assert.equal(settings.reminders.examReminders, true);
    // The account itself is Tidal's: the row, the sign-in and the grant stay.
    assert.equal((await c('GET', '/api/me')).json.account.id, mine.id);
    assert.equal((await c('GET', '/api/decks')).status, 200);
    assert.equal(userRow(srv, mine.id).id, row.id);
    assert.ok(userRow(srv, mine.id).tidal_grant_enc);
    // Another account is untouched.
    for (const t of tables) assert.equal(count(srv, t, 'user_id = ?', rowOther.id), othersBefore[t], `another account’s ${t}`);
    assert.equal((await other('GET', '/api/settings')).json.hasKey, true);
    // Tidal is told no deletion: the data goes, the subjects stay where they are (the ordinary rounds still run).
    const told = srv.tidal.calls.slice(callsBefore).filter(x => x.accountId === mine.id && x.body && (x.route === 'subjects' || x.route === 'exams'));
    assert.equal(told.filter(x => x.body.deleted.length > 0).length, 0);
  });
});

describe('restore', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('needs a sign-in in the last 10 minutes and the word RESTORE', async () => {
    const c = await signedIn(srv.base, visitor());
    assert.equal((await c('POST', '/api/decks', { name: 'Biology' })).status, 200);
    const backup = (await c('GET', '/api/account/export')).json;

    for (const body of [{ backup }, { confirm: 'restore', backup }, { confirm: 'RESTORE ', backup }, { password: 'x', backup }]) {
      const r = await c('POST', '/api/account/restore', body);
      assert.equal(r.status, 400, JSON.stringify(Object.keys(body)));
      assert.equal(r.json.error, 'Type RESTORE to confirm');
    }
    assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 200);

    const sid = decodeURIComponent(c.cookies()['gf.sid']).slice(2).split('.')[0];
    const eleven = Date.now() - 11 * 60 * 1000;
    change(srv, "UPDATE auth_sessions SET data = json_set(data, '$.signedInAt', ?) WHERE sid = ?", eleven, sid);
    const late = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
    assert.equal(late.status, 403);
    assert.deepEqual(late.json, { error: 'Sign in again to restore.' });
    // The word is checked before the time, so a typing mistake isn't blamed on the sign-in.
    assert.equal((await c('POST', '/api/account/restore', { backup })).status, 400);
    // 9 minutes is fine.
    change(srv, "UPDATE auth_sessions SET data = json_set(data, '$.signedInAt', ?) WHERE sid = ?", Date.now() - 9 * 60 * 1000, sid);
    assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 200);
    change(srv, "UPDATE auth_sessions SET data = json_set(data, '$.signedInAt', ?) WHERE sid = ?", eleven, sid);
    assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 403);
    // A session with no sign-in time (older than this version) can't restore either.
    change(srv, "UPDATE auth_sessions SET data = json_remove(data, '$.signedInAt') WHERE sid = ?", sid);
    assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 403);

    assert.equal((await signIn(c, srv.base, c.account)).location, '/');
    assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 200);
    assert.deepEqual((await c('GET', '/api/decks')).json.map(d => d.name), ['Biology']);
  });

  test('a restore without a sign-in is refused', async () => {
    const c = client(srv.base, visitor());
    const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup: {} });
    assert.equal(r.status, 401);
  });
});
