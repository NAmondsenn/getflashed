// The fake Tidal, checked against what the real Tidal's /internal routes answer (section 13.3). Plain fetch, no GetFlashed server.
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startFakeTidal, APP_KEY, SYNC_KEY, SUMMARY_KEY } = require('./fake-tidal');

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const pair = () => { const v = b64(crypto.randomBytes(32)); return { verifier: v, challenge: b64(crypto.createHash('sha256').update(v).digest()) }; };
const pending = [];

async function call(fake, method, route, { key = APP_KEY, grant, body, headers = {} } = {}) {
  const h = { ...headers };
  if (key !== null) h.Authorization = `Bearer ${key}`;
  if (grant !== undefined) h['X-Tidal-Grant'] = grant;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(fake.url + route, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json };
}

// Signs `acc` in the way the app does: approve, then swap the code. Returns the grant.
async function signIn(fake, acc) {
  const { verifier, challenge } = pair();
  const code = fake.approve({ state: b64(crypto.randomBytes(32)), challenge, accountId: acc.id });
  const r = await call(fake, 'POST', '/internal/connect/token', { body: { code, codeVerifier: verifier } });
  assert.equal(r.status, 200);
  return r.body.grant;
}

describe('fake Tidal', () => {
  let fake;
  beforeEach(async () => { fake = await startFakeTidal(); pending.push(fake); });
  after(async () => { for (const f of pending) await f.close(); });

  test('exports the constants', () => {
    assert.equal(APP_KEY, 'a'.repeat(40));
    assert.equal(SYNC_KEY, 'k'.repeat(40));
    assert.equal(SUMMARY_KEY, 's'.repeat(40));
    assert.equal(fake.key, APP_KEY);
    assert.equal(fake.syncKey, SYNC_KEY);
    assert.deepEqual(Object.keys(fake.admin).sort(), ['displayName', 'id', 'role', 'status', 'username']);
    assert.equal(fake.admin.role, 'admin');
    const acc = fake.addAccount();
    assert.match(acc.username, /^u_[0-9a-f]{8}$/);
    assert.equal(acc.status, 'approved');
    assert.equal(acc.role, 'user');
  });

  test('the token route swaps a code once and checks the verifier', async () => {
    const acc = fake.addAccount();
    const { verifier, challenge } = pair();
    assert.equal(verifier.length, 43);
    const code = fake.approve({ state: 's', challenge, accountId: acc.id });
    const ok = await call(fake, 'POST', '/internal/connect/token', { body: { code, codeVerifier: verifier } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.account.id, acc.id);
    assert.deepEqual(Object.keys(ok.body.account).sort(), ['displayName', 'id', 'role', 'status', 'username']);
    assert.match(ok.body.grant, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(fake.grantsOf(acc.id), [ok.body.grant]);
    const again = await call(fake, 'POST', '/internal/connect/token', { body: { code, codeVerifier: verifier } });
    assert.equal(again.status, 400);
    assert.deepEqual(again.body, { error: 'invalid_code' });

    const second = fake.approve({ state: 's', challenge, accountId: acc.id });
    const wrong = await call(fake, 'POST', '/internal/connect/token', { body: { code: second, codeVerifier: b64(crypto.randomBytes(32)) } });
    assert.equal(wrong.status, 400);
    assert.deepEqual(wrong.body, { error: 'invalid_code' });
    const used = await call(fake, 'POST', '/internal/connect/token', { body: { code: second, codeVerifier: verifier } });
    assert.equal(used.status, 400, 'a code is used up even when the verifier was wrong');
    assert.deepEqual(used.body, { error: 'invalid_code' });
  });

  test('the token route refuses unknown, missing and expired codes and a missing verifier', async () => {
    const acc = fake.addAccount();
    const { verifier, challenge } = pair();
    for (const body of [{}, { code: 'nope', codeVerifier: verifier }, { code: 5, codeVerifier: verifier }]) {
      const r = await call(fake, 'POST', '/internal/connect/token', { body });
      assert.deepEqual([r.status, r.body], [400, { error: 'invalid_code' }]);
    }
    const noVerifier = fake.approve({ state: 's', challenge, accountId: acc.id });
    assert.deepEqual((await call(fake, 'POST', '/internal/connect/token', { body: { code: noVerifier } })).body, { error: 'invalid_code' });
    // an empty body is {} in the real Tidal, not an error
    assert.equal((await call(fake, 'POST', '/internal/connect/token', {})).status, 400);
    // a body that is not JSON is the real Tidal's 400 'Not valid JSON'
    const junk = await call(fake, 'POST', '/internal/connect/token', { body: '{nope' });
    assert.deepEqual([junk.status, junk.body], [400, { error: 'Not valid JSON' }]);
    // 60 seconds, then the code is dead
    let now = Date.now();
    fake.now = () => now;
    const late = fake.approve({ state: 's', challenge, accountId: acc.id });
    now += 60_000;
    assert.deepEqual((await call(fake, 'POST', '/internal/connect/token', { body: { code: late, codeVerifier: verifier } })).body, { error: 'invalid_code' });
    const fresh = fake.approve({ state: 's', challenge, accountId: acc.id });
    now += 59_999;
    assert.equal((await call(fake, 'POST', '/internal/connect/token', { body: { code: fresh, codeVerifier: verifier } })).status, 200);
  });

  test('a declined or deleted account answers invalid_code at the swap, a pending one gets in', async () => {
    const { verifier, challenge } = pair();
    const swap = async (acc) => call(fake, 'POST', '/internal/connect/token', { body: { code: fake.approve({ state: 's', challenge, accountId: acc.id }), codeVerifier: verifier } });
    const declined = fake.addAccount({ status: 'declined' });
    assert.deepEqual((await swap(declined)).body, { error: 'invalid_code' });
    const gone = fake.addAccount();
    const code = fake.approve({ state: 's', challenge, accountId: gone.id });
    fake.deleteAccount(gone.id);
    assert.deepEqual((await call(fake, 'POST', '/internal/connect/token', { body: { code, codeVerifier: verifier } })).body, { error: 'invalid_code' });
    const waiting = fake.addAccount({ status: 'pending' });
    const r = await swap(waiting);
    assert.equal(r.status, 200);
    assert.equal(r.body.account.status, 'pending');
  });

  test('per-account routes need the key and the grant', async () => {
    const acc = fake.addAccount();
    const grant = await signIn(fake, acc);
    const noKey = await call(fake, 'GET', '/internal/account', { key: null, grant });
    assert.deepEqual([noKey.status, noKey.body], [401, { error: 'Wrong key.' }]);
    const wrongKey = await call(fake, 'GET', '/internal/account', { key: 'x'.repeat(40), grant });
    assert.deepEqual([wrongKey.status, wrongKey.body], [401, { error: 'Wrong key.' }]);
    const empty = await call(fake, 'GET', '/internal/account', { key: '', grant });
    assert.equal(empty.status, 401);
    const noGrant = await call(fake, 'GET', '/internal/timer?app=flashcards');
    assert.deepEqual([noGrant.status, noGrant.body], [401, { error: 'unknown_grant' }]);
    const bad = await call(fake, 'GET', '/internal/account', { grant: 'nonsense' });
    assert.deepEqual([bad.status, bad.body], [401, { error: 'unknown_grant' }]);
    const ip = await call(fake, 'GET', '/internal/account', { grant, headers: { 'cf-connecting-ip': '203.0.113.9' } });
    assert.equal(ip.status, 403);
    const ipWrongKey = await call(fake, 'GET', '/internal/account', { key: 'x', headers: { 'cf-connecting-ip': '203.0.113.9' } });
    assert.equal(ipWrongKey.status, 403, 'the tunnel header is checked before the key');
    const ok = await call(fake, 'GET', '/internal/account', { grant });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { account: acc });
  });

  test('the app is checked before the grant, and unknown routes are 404', async () => {
    const acc = fake.addAccount();
    const grant = await signIn(fake, acc);
    const t = async (method, route, opts = {}) => { const r = await call(fake, method, route, opts); return [r.status, r.body]; };
    assert.deepEqual(await t('GET', '/internal/timer?app=zzz'), [400, { error: 'Unknown app.' }]);
    assert.deepEqual(await t('GET', '/internal/timer'), [400, { error: 'Unknown app.' }]);
    assert.deepEqual(await t('GET', '/internal/timer?app=notes', { grant }), [403, { error: 'Not for this app.' }]);
    assert.deepEqual(await t('GET', '/internal/timer?app=notes'), [403, { error: 'Not for this app.' }], 'no grant needed to be told it is not for this app');
    assert.deepEqual(await t('POST', '/internal/timer', { grant, body: { app: 'notes', action: 'start' } }), [403, { error: 'Not for this app.' }]);
    assert.deepEqual(await t('POST', '/internal/timer', { grant, body: { action: 'start' } }), [400, { error: 'Unknown app.' }]);
    assert.deepEqual(await t('POST', '/internal/reconcile/notes', { grant, body: {} }), [403, { error: 'Not for this app.' }]);
    assert.deepEqual(await t('POST', '/internal/timer', { grant, body: '{bad' }), [400, { error: 'Not valid JSON' }]);
    // a body that is not JSON on a reconcile is only reported once the grant is good
    assert.deepEqual(await t('POST', '/internal/reconcile/flashcards', { grant: 'bad', body: '{bad' }), [401, { error: 'unknown_grant' }]);
    assert.deepEqual(await t('POST', '/internal/reconcile/flashcards', { grant, body: '{bad' }), [400, { error: 'Not valid JSON' }]);
    // the wrong method or an unknown route is 404 (the account and token routes are not for the others' methods)
    assert.deepEqual(await t('GET', '/internal/nothing', { grant }), [404, { error: 'Not found.' }]);
    assert.deepEqual(await t('POST', '/internal/account', { grant, body: {} }), [404, { error: 'Not found.' }]);
    assert.deepEqual(await t('GET', '/internal/connect/token', { grant }), [404, { error: 'Not found.' }]);
    assert.deepEqual(await t('GET', '/internal/reconcile/flashcards', { grant }), [404, { error: 'Not found.' }]);
    assert.deepEqual(await t('POST', '/internal/deleted-accounts', { body: {} }), [404, { error: 'Not found.' }]);
    assert.deepEqual(await t('GET', '/api/me'), [404, { error: 'Not found.' }]);
  });

  test('ended, pending and deleted grants answer the contract refusals', async () => {
    const a = fake.addAccount();
    const grantA = await signIn(fake, a);
    fake.endGrants(a.id, 'revoked');
    const r = await call(fake, 'GET', '/internal/account', { grant: grantA });
    assert.deepEqual([r.status, r.body], [403, { error: 'grant_ended', reason: 'revoked' }]);
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { grant: grantA })).body.reason, 'revoked');
    // a grant that has ended keeps the reason it ended with
    fake.endGrants(a.id, 'declined');
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: grantA })).body.reason, 'revoked');

    const p = fake.addAccount();
    const grantP = await signIn(fake, p);
    fake.setStatus(p.id, 'pending');
    const acct = await call(fake, 'GET', '/internal/account', { grant: grantP });
    assert.equal(acct.status, 200);
    assert.equal(acct.body.account.status, 'pending');
    for (const [method, route, body] of [['GET', '/internal/timer?app=flashcards'], ['POST', '/internal/timer', { app: 'flashcards' }], ['POST', '/internal/reconcile/flashcards', {}], ['POST', '/internal/exams/flashcards', {}]]) {
      const x = await call(fake, method, route, { grant: grantP, body });
      assert.deepEqual([x.status, x.body], [403, { error: 'grant_ended', reason: 'pending' }], route);
    }

    const d = fake.addAccount();
    const grantD = await signIn(fake, d);
    fake.setStatus(d.id, 'declined');
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: grantD })).body.reason, 'declined');
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { grant: grantD })).body.reason, 'declined');

    const g = fake.addAccount();
    const grantG = await signIn(fake, g);
    const at = Date.now() - 1000;
    fake.deleteAccount(g.id, at);
    assert.deepEqual((await call(fake, 'GET', '/internal/account', { grant: grantG })).body, { error: 'grant_ended', reason: 'deleted' });
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { grant: grantG })).body.reason, 'deleted');
    const list = await call(fake, 'GET', '/internal/deleted-accounts', { grant: 'ignored' });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, { accounts: [{ id: g.id, deletedAt: at }] });
    assert.equal((await call(fake, 'GET', '/internal/deleted-accounts', { key: null })).status, 401);
  });

  test('the deleted list covers 90 days, oldest first', async () => {
    const day = 24 * 60 * 60 * 1000;
    const [x, y, z] = [fake.addAccount(), fake.addAccount(), fake.addAccount()];
    fake.deleteAccount(x.id, Date.now() - 91 * day);
    fake.deleteAccount(y.id, Date.now() - 10 * day);
    fake.deleteAccount(z.id, Date.now() - 20 * day);
    const list = (await call(fake, 'GET', '/internal/deleted-accounts')).body.accounts;
    assert.deepEqual(list.map((a) => a.id), [z.id, y.id]);
    // a deleted account is gone for good: its grants still answer deleted, and a new code for it is no use
    assert.equal(fake.accounts.has(x.id), false);
  });

  test('the old contract acts on the admin', async () => {
    const r = await call(fake, 'POST', '/internal/reconcile/flashcards', { key: SYNC_KEY, body: { subjects: [] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { actions: { create: [], update: [], remove: [] } });
    const [c] = fake.calls;
    assert.equal(c.route, 'subjects');
    assert.equal(c.accountId, fake.admin.id);
    assert.equal(c.grant, null);
    assert.deepEqual(c.body, { subjects: [] });
    // the old key reaches the study routes and no others, and takes no grant
    const g = await call(fake, 'GET', '/internal/timer?app=flashcards', { key: SYNC_KEY, grant: 'x' });
    assert.deepEqual([g.status, g.body], [400, { error: 'The sync key takes no grant.' }]);
    for (const [method, route] of [['GET', '/internal/account'], ['GET', '/internal/deleted-accounts'], ['POST', '/internal/connect/token'], ['GET', '/internal/nothing']]) {
      const x = await call(fake, method, route, { key: SYNC_KEY, body: method === 'POST' ? {} : undefined });
      assert.deepEqual([x.status, x.body], [401, { error: 'Wrong key.' }], route);
    }
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { key: SYNC_KEY })).status, 200);
    assert.equal((await call(fake, 'POST', '/internal/exams/flashcards', { key: SYNC_KEY, body: {} })).status, 200);
    // the admin's status does not matter to the old key
    fake.setStatus(fake.admin.id, 'pending');
    assert.equal((await call(fake, 'POST', '/internal/exams/flashcards', { key: SYNC_KEY, body: {} })).status, 200);
  });

  test('the old key takes only the methods the real routes take', async () => {
    const t = async (method, route) => { const r = await call(fake, method, route, { key: SYNC_KEY, body: method === 'GET' ? undefined : {} }); return [r.status, r.body]; };
    assert.deepEqual(await t('GET', '/internal/reconcile/flashcards'), [404, { error: 'Not found.' }]);
    assert.deepEqual(await t('GET', '/internal/exams/flashcards'), [404, { error: 'Not found.' }]);
    assert.deepEqual(await t('PUT', '/internal/timer?app=flashcards'), [404, { error: 'Not found.' }]);
    assert.equal((await t('POST', '/internal/exams/flashcards'))[0], 200);
    assert.equal((await t('GET', '/internal/timer?app=flashcards'))[0], 200);
  });

  test('a decline ends grants for good, approving again does not bring them back', async () => {
    const acc = fake.addAccount();
    const old = await signIn(fake, acc);
    fake.setStatus(acc.id, 'declined');
    fake.setStatus(acc.id, 'approved');
    const r = await call(fake, 'GET', '/internal/account', { grant: old });
    assert.deepEqual([r.status, r.body], [403, { error: 'grant_ended', reason: 'declined' }]);
    const fresh = await signIn(fake, acc);
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: fresh })).status, 200);
    // the same through endGrants
    fake.endGrants(acc.id, 'declined');
    fake.setStatus(acc.id, 'approved');
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: fresh })).body.reason, 'declined');
  });

  test('deleteAccount stamps the fake clock by default', async () => {
    fake.now = () => 1_700_000_000_000;
    const acc = fake.addAccount();
    fake.deleteAccount(acc.id);
    assert.deepEqual((await call(fake, 'GET', '/internal/deleted-accounts')).body, { accounts: [{ id: acc.id, deletedAt: 1_700_000_000_000 }] });
  });

  test('the old contract can be switched off', async () => {
    const off = await startFakeTidal({ syncKey: null });
    pending.push(off);
    assert.equal((await call(off, 'GET', '/internal/timer?app=flashcards', { key: SYNC_KEY })).status, 401);
    assert.equal((await call(off, 'GET', '/internal/timer?app=flashcards', { key: 'null' })).status, 401);
    assert.equal((await call(off, 'GET', '/internal/timer?app=flashcards', { key: null })).status, 401);
  });

  test('a fake with its own app key', async () => {
    const other = await startFakeTidal({ key: 'z'.repeat(40) });
    pending.push(other);
    assert.equal((await call(other, 'GET', '/internal/deleted-accounts', { key: APP_KEY })).status, 401);
    assert.equal((await call(other, 'GET', '/internal/deleted-accounts', { key: 'z'.repeat(40) })).status, 200);
  });

  test('timer, subjects and exams answer from their scripts, and calls are recorded', async () => {
    const acc = fake.addAccount();
    const grant = await signIn(fake, acc);
    assert.deepEqual(fake.calls.map((c) => [c.route, c.accountId, c.grant]), [['token', acc.id, null]], 'the swap is recorded with the account it made');
    fake.calls.length = 0;
    const timer = await call(fake, 'GET', '/internal/timer?app=flashcards', { grant });
    assert.deepEqual(timer.body, { timer: { active: false, paused: false, elapsedMs: 0 }, subjects: [] });
    fake.timerState = (id) => ({ timer: { active: true, paused: false, elapsedMs: 5 }, subjects: [{ id, name: 'x' }] });
    const t2 = await call(fake, 'POST', '/internal/timer', { grant, body: { app: 'flashcards', action: 'start' } });
    assert.equal(t2.body.timer.active, true);
    assert.equal(t2.body.subjects[0].id, acc.id);
    fake.subjectReply = (body, id) => ({ create: [{ id: 's1', name: `for ${id === acc.id}` }] });
    const subj = await call(fake, 'POST', '/internal/reconcile/flashcards', { grant, body: { subjects: [1] } });
    assert.deepEqual(subj.body, { actions: { create: [{ id: 's1', name: 'for true' }], update: [], remove: [] } });
    fake.reply = async (body) => ({ remove: [body.n] });
    const ex = await call(fake, 'POST', '/internal/exams/flashcards', { grant, body: { n: 7 } });
    assert.deepEqual(ex.body, { actions: { create: [], update: [], remove: [7] } });
    assert.deepEqual(fake.calls.map((c) => c.route), ['timer', 'timer', 'subjects', 'exams']);
    assert.ok(fake.calls.every((c) => c.accountId === acc.id && c.grant === grant));
    assert.deepEqual(fake.exams(), [{ n: 7 }]);
    assert.deepEqual(fake.calls[2].body, { subjects: [1] });
    // tokens, account checks and deleted-account reads are recorded too
    await call(fake, 'GET', '/internal/account', { grant });
    await call(fake, 'GET', '/internal/deleted-accounts');
    assert.deepEqual(fake.calls.slice(4).map((c) => c.route), ['account', 'deleted']);
    assert.ok(fake.calls.every((c) => typeof c.status === 'number'));
  });

  test('refused requests are recorded too, with the status they got', async () => {
    await call(fake, 'GET', '/internal/account', { grant: 'nonsense' });
    await call(fake, 'GET', '/internal/account', { key: 'wrong' });
    await call(fake, 'GET', '/internal/account', { headers: { 'cf-connecting-ip': '1.1.1.1' } });
    assert.equal(fake.calls.length, 1, 'only requests that carried the key and came from inside are recorded');
    assert.equal(fake.calls[0].status, 401);
    assert.equal(fake.calls[0].accountId, null);
    assert.equal(fake.calls[0].grant, 'nonsense');
  });

  test('grants: 50 newest live ones are kept per account', async () => {
    const acc = fake.addAccount();
    const first = await signIn(fake, acc);
    for (let i = 0; i < 50; i += 1) await signIn(fake, acc);
    assert.equal(fake.grantsOf(acc.id).length, 50);
    assert.deepEqual((await call(fake, 'GET', '/internal/account', { grant: first })).body, { error: 'unknown_grant' });
  });

  test('switches: down, failFor and answer', async () => {
    const a = fake.addAccount();
    const b = fake.addAccount();
    const ga = await signIn(fake, a);
    const gb = await signIn(fake, b);

    fake.failFor.add(a.id);
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { grant: ga })).status, 503);
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: ga })).status, 503);
    assert.equal((await call(fake, 'POST', '/internal/reconcile/flashcards', { grant: ga, body: {} })).status, 503);
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { grant: gb })).status, 200, 'other accounts are untouched');
    assert.equal((await signIn(fake, a)).length, 43, 'the token route is untouched');
    assert.equal((await call(fake, 'GET', '/internal/deleted-accounts')).status, 200);
    fake.failFor.delete(a.id);
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { grant: ga })).status, 200);
    // the old key's account is the admin
    fake.failFor.add(fake.admin.id);
    assert.equal((await call(fake, 'GET', '/internal/timer?app=flashcards', { key: SYNC_KEY })).status, 503);
    fake.failFor.clear();

    fake.down = true;
    for (const [method, route, body] of [['GET', '/internal/account'], ['GET', '/internal/deleted-accounts'], ['POST', '/internal/connect/token', {}], ['GET', '/internal/timer?app=flashcards']]) {
      assert.equal((await call(fake, method, route, { grant: ga, body })).status, 503, route);
    }
    fake.down = false;
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: ga })).status, 200);

    const seen = [];
    fake.answer = (route, req) => { seen.push([route, req.method, req.accountId]); return route === 'exams' ? { status: 500, body: { error: 'boom' } } : null; };
    const boom = await call(fake, 'POST', '/internal/exams/flashcards', { grant: ga, body: {} });
    assert.deepEqual([boom.status, boom.body], [500, { error: 'boom' }]);
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: ga })).status, 200, 'a null answer falls through to the real reply');
    assert.deepEqual(seen, [['exams', 'POST', a.id], ['account', 'GET', a.id]]);
    fake.answer = async () => ({ status: 418, body: { teapot: true } });
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: ga })).status, 418);

    // a promise that never settles is a hung Tidal; closing the fake lets go of it
    fake.answer = () => new Promise(() => {});
    const hung = AbortSignal.timeout(300);
    await assert.rejects(fetch(`${fake.url}/internal/account`, { headers: { Authorization: `Bearer ${APP_KEY}`, 'X-Tidal-Grant': ga }, signal: hung }));
    fake.answer = null;
    assert.equal((await call(fake, 'GET', '/internal/account', { grant: ga })).status, 200);
  });

  test('the admin can be bridged to a real Tidal', async () => {
    const real = await startFakeTidal({ key: 'r'.repeat(40), syncKey: 'q'.repeat(40) });
    pending.push(real);
    const bridged = await startFakeTidal({ forward: { url: real.url, key: 'q'.repeat(40) } });
    pending.push(bridged);
    real.reply = () => ({ remove: ['far'] });
    // the admin through the old key and through a grant both go on
    const viaOld = await call(bridged, 'POST', '/internal/exams/flashcards', { key: SYNC_KEY, body: { n: 1 } });
    assert.deepEqual(viaOld.body, { actions: { create: [], update: [], remove: ['far'] } });
    const grant = await signIn(bridged, bridged.admin);
    const viaGrant = await call(bridged, 'GET', '/internal/timer?app=flashcards', { grant });
    assert.equal(viaGrant.status, 200);
    assert.deepEqual(real.calls.map((c) => [c.route, c.grant, c.accountId]), [['exams', null, real.admin.id], ['timer', null, real.admin.id]]);
    assert.deepEqual(bridged.calls.map((c) => c.route), ['exams', 'token', 'timer']);
    assert.deepEqual(real.exams(), [{ n: 1 }]);
    // another account is answered here, not forwarded
    const other = bridged.addAccount();
    const og = await signIn(bridged, other);
    await call(bridged, 'POST', '/internal/reconcile/flashcards', { grant: og, body: {} });
    assert.equal(real.calls.length, 2);
    // the real one's refusals come back as they are
    real.down = true;
    assert.equal((await call(bridged, 'POST', '/internal/exams/flashcards', { grant, body: {} })).status, 503);
    // a real Tidal that cannot be reached is a 502
    await real.close();
    assert.equal((await call(bridged, 'POST', '/internal/exams/flashcards', { grant, body: {} })).status, 502);
  });
});
