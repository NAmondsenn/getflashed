// Security regression tests. Each suite starts a real server on a throwaway database.
// Run with: npm test
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const ROOT = path.join(__dirname, '..');
const rnd = () => crypto.randomBytes(9).toString('base64url');

function freePort() {
  return new Promise(resolve => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer(env = {}, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'getflashed-test-'))) {
  const port = await freePort();
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      DATA_KEY: crypto.randomBytes(32).toString('hex'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error(`server exited early:\n${output}`);
    try { await fetch(base + '/api/auth/config'); break; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  return {
    base, dataDir, proc, output: () => output,
    stop: () => new Promise(resolve => { proc.once('exit', resolve); proc.kill(); }),
  };
}

// Minimal cookie-keeping client.
function client(base) {
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const h = { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    if (cookie) h.cookie = cookie;
    const r = await fetch(base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text, headers: r.headers, setCookie };
  };
  call.cookie = () => cookie;
  return call;
}

describe('hardened server', () => {
  let srv, A;
  const alice = { username: 'Alice_' + rnd().slice(0, 4), password: rnd() + rnd() };

  before(async () => {
    srv = await startServer({ ALLOW_SIGNUP: 'true' });
    A = client(srv.base);
    const r = await A('POST', '/api/auth/register', alice);
    assert.equal(r.status, 200, r.text);
  });
  after(() => srv.stop());

  test('listens on localhost only and says so', () => {
    assert.match(srv.output(), /running at http:\/\/127\.0\.0\.1:/);
  });

  test('sends security headers and hides the framework', async () => {
    const r = await fetch(srv.base + '/');
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-powered-by'), null);
  });

  test('page has no inline scripts and no CDN scripts (CSP-compatible)', async () => {
    const html = await (await fetch(srv.base + '/')).text();
    assert.doesNotMatch(html, /<script>/);
    assert.doesNotMatch(html, /cdn\.jsdelivr/);
  });

  test('serves the self-hosted browser libraries', async () => {
    for (const url of ['/vendor/marked/marked.umd.js', '/vendor/dompurify/purify.min.js', '/vendor/katex/katex.min.js',
      '/vendor/katex/contrib/auto-render.min.js', '/vendor/katex/katex.min.css', '/vendor/pdfjs/pdf.min.mjs',
      '/vendor/pdfjs/pdf.worker.min.mjs', '/vendor/mammoth/mammoth.browser.min.js', '/app.js', '/app.css']) {
      const r = await fetch(srv.base + url);
      assert.equal(r.status, 200, url);
    }
    const mjs = await fetch(srv.base + '/vendor/pdfjs/pdf.min.mjs');
    assert.match(mjs.headers.get('content-type'), /javascript/);
    assert.equal((await fetch(srv.base + '/vendor/mammoth/package.json')).status, 404);
  });

  test('never serves the database or source', async () => {
    for (const url of ['/data.db', '/data/data.db', '/server.js', '/.env', '/package.json']) {
      assert.equal((await fetch(srv.base + url)).status, 404, url);
    }
  });

  test('session cookie is HttpOnly + SameSite=Lax and is replaced on login (no fixation)', async () => {
    const c = client(srv.base);
    const first = await c('POST', '/api/auth/login', alice);
    assert.equal(first.status, 200);
    assert.match(first.setCookie, /HttpOnly/i);
    assert.match(first.setCookie, /SameSite=Lax/i);
    const before = c.cookie();
    const again = await c('POST', '/api/auth/login', alice);
    assert.equal(again.status, 200);
    assert.notEqual(c.cookie(), before);
  });

  test('usernames are case-insensitive: login works, duplicates are refused', async () => {
    const c = client(srv.base);
    assert.equal((await c('POST', '/api/auth/login', { ...alice, username: alice.username.toLowerCase() })).status, 200);
    const dup = await client(srv.base)('POST', '/api/auth/register', { username: alice.username.toUpperCase(), password: rnd() + rnd() });
    assert.equal(dup.status, 409);
  });

  test('weak passwords and odd usernames are rejected at sign-up', async () => {
    const c = client(srv.base);
    assert.equal((await c('POST', '/api/auth/register', { username: 'bob_' + rnd().slice(0, 4), password: 'short' })).status, 400);
    assert.equal((await c('POST', '/api/auth/register', { username: 'bad name!', password: rnd() + rnd() })).status, 400);
  });

  test('malformed input gets a JSON 400, never a stack trace', async () => {
    const cases = [
      ['POST', '/api/auth/login', { username: 123, password: 'x' }],
      ['POST', '/api/decks', { name: ['array'] }],
      ['POST', '/api/exams', { name: { a: 1 }, examAt: Date.now() }],
    ];
    for (const [method, url, body] of cases) {
      const r = await A(method, url, body);
      assert.equal(r.status, 400, `${url} -> ${r.text}`);
      assert.ok(r.json?.error, url);
      assert.doesNotMatch(r.text, /at .*\.js:\d+/);
    }
    const deck = (await A('POST', '/api/decks', { name: 'D' })).json;
    const bulk = await A('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: [{ front: 5, back: 'x' }] });
    assert.equal(bulk.status, 400);
  });

  test('a malformed AI request no longer crashes the server', async () => {
    const deck = (await A('POST', '/api/decks', { name: 'AI' })).json;
    await A('PUT', '/api/settings/api-key', { apiKey: 'sk-ant-test-not-real', provider: 'anthropic' });
    const r = await A('POST', `/api/decks/${deck.id}/generate`, { input: { toString: 1 } });
    assert.equal(r.status, 400);
    assert.equal(srv.proc.exitCode, null, 'server process should still be running');
    assert.equal((await A('GET', '/api/auth/me')).status, 200);
  });

  test('enforces size limits', async () => {
    const deck = (await A('POST', '/api/decks', { name: 'Limits' })).json;
    const big = await A('POST', `/api/decks/${deck.id}/cards`, { front: 'x'.repeat(10001), back: 'y' });
    assert.equal(big.status, 400);
    const many = await A('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: Array.from({ length: 2001 }, () => ({ front: 'a', back: 'b' })) });
    assert.equal(many.status, 400);
    const ok = await A('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: Array.from({ length: 2000 }, (_, i) => ({ front: 'q' + i, back: 'a' })) });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.created.length, 2000);
    const tooLarge = await A('POST', '/api/decks', { name: 'n', description: 'z'.repeat(200 * 1024) });
    assert.equal(tooLarge.status, 413);
  });

  test('blocks cross-site state changes (CSRF), including logout', async () => {
    const cross = { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' };
    assert.equal((await A('POST', '/api/decks', { name: 'csrf' }, cross)).status, 403);
    assert.equal((await A('POST', '/api/auth/logout', undefined, cross)).status, 403);
    assert.equal((await A('POST', '/api/decks', { name: 'x' }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await A('GET', '/api/auth/me')).status, 200, 'still signed in');
    assert.equal((await A('POST', '/api/decks', { name: 'same' }, { 'sec-fetch-site': 'same-origin' })).status, 200);
  });

  test('unknown API routes return JSON 404', async () => {
    const r = await A('GET', '/api/nope');
    assert.equal(r.status, 404);
    assert.equal(r.json?.error, 'Not found');
  });

  test('other accounts still cannot touch your data', async () => {
    const deck = (await A('POST', '/api/decks', { name: 'Private' })).json;
    const card = (await A('POST', `/api/decks/${deck.id}/cards`, { front: 'f', back: 'b' })).json;
    const B = client(srv.base);
    assert.equal((await B('POST', '/api/auth/register', { username: 'b_' + rnd().slice(0, 6), password: rnd() + rnd() })).status, 200);
    assert.equal((await B('GET', `/api/decks/${deck.id}/cards`)).status, 404);
    assert.equal((await B('POST', `/api/cards/${card.id}/review`, { rating: 4 })).status, 404);
    assert.equal((await B('DELETE', `/api/decks/${deck.id}`)).status, 404);
  });

  test('password hashing does not stall other requests', async () => {
    // Distinct visitor IPs (as cloudflared would report them) so the sign-in limiter stays out of the way.
    const signIns = Array.from({ length: 8 }, (_, i) => fetch(srv.base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': `198.51.100.${i + 1}` },
      body: JSON.stringify({ username: 'nobody_' + i, password: 'wrong-password' }),
    }));
    const t = performance.now();
    await fetch(srv.base + '/api/auth/config');
    const latency = performance.now() - t;
    await Promise.all(signIns);
    assert.ok(latency < 300, `trivial request took ${latency.toFixed(0)} ms while sign-ins were hashing`);
  });

  test('logout ends the session', async () => {
    const c = client(srv.base);
    await c('POST', '/api/auth/login', alice);
    assert.equal((await c('POST', '/api/auth/logout')).status, 200);
    assert.equal((await c('GET', '/api/auth/me')).status, 401);
  });

  // Runs last: it exhausts this server's login allowance for 127.0.0.1.
  test('rate-limits failed sign-ins', async () => {
    const responses = [];
    for (let i = 0; i < 12; i++) {
      responses.push(await client(srv.base)('POST', '/api/auth/login', { username: alice.username, password: 'wrong-' + i }));
    }
    const statuses = responses.map(r => r.status);
    const firstLimited = statuses.indexOf(429);
    // At most 10 failures per 15 minutes (earlier tests may have used one or two).
    assert.ok(firstLimited >= 8 && firstLimited <= 10, statuses.join(','));
    assert.ok(statuses.slice(0, firstLimited).every(s => s === 401), statuses.join(','));
    assert.ok(statuses.slice(firstLimited).every(s => s === 429), statuses.join(','));
    assert.match(responses[firstLimited].json.error, /Too many sign-in attempts/);
    // The right password is refused too while limited, so guessing can't continue.
    assert.equal((await client(srv.base)('POST', '/api/auth/login', alice)).status, 429);
  });
});

describe('sign-up policy', () => {
  test('by default only the first account can be created', async () => {
    const srv = await startServer({ ALLOW_SIGNUP: '' });
    try {
      assert.deepEqual((await (await fetch(srv.base + '/api/auth/config')).json()), { signupOpen: true });
      assert.equal((await client(srv.base)('POST', '/api/auth/register', { username: 'owner', password: rnd() + rnd() })).status, 200);
      assert.deepEqual((await (await fetch(srv.base + '/api/auth/config')).json()), { signupOpen: false });
      assert.equal((await client(srv.base)('POST', '/api/auth/register', { username: 'stranger', password: rnd() + rnd() })).status, 403);
    } finally { await srv.stop(); }
  });

  test('ALLOW_SIGNUP=false closes sign-up entirely', async () => {
    const srv = await startServer({ ALLOW_SIGNUP: 'false' });
    try {
      assert.equal((await client(srv.base)('POST', '/api/auth/register', { username: 'owner', password: rnd() + rnd() })).status, 403);
    } finally { await srv.stop(); }
  });
});

describe('startup', () => {
  test('refuses to start without secrets', async () => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, SESSION_SECRET: '', DATA_KEY: '', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'getflashed-test-')), PORT: String(await freePort()) },
      stdio: 'ignore',
    });
    const code = await new Promise(resolve => proc.once('exit', resolve));
    assert.equal(code, 1);
  });

  test('accounts with an old bcrypt hash can sign in and are upgraded to scrypt', async () => {
    const first = await startServer({ ALLOW_SIGNUP: 'true' });
    await client(first.base)('POST', '/api/auth/register', { username: 'oldtimer', password: rnd() + rnd() });
    await first.stop();
    const password = 'old-bcrypt-password';
    const db = new Database(path.join(first.dataDir, 'data.db'));
    db.prepare("UPDATE users SET password_hash = ? WHERE username = 'oldtimer'").run(require('bcryptjs').hashSync(password, 10));
    db.close();

    const second = await startServer({}, first.dataDir);
    try {
      assert.equal((await client(second.base)('POST', '/api/auth/login', { username: 'oldtimer', password: 'wrong-password' })).status, 401);
      assert.equal((await client(second.base)('POST', '/api/auth/login', { username: 'oldtimer', password })).status, 200);
    } finally { await second.stop(); }
    const check = new Database(path.join(first.dataDir, 'data.db'), { readonly: true });
    assert.match(check.prepare("SELECT password_hash FROM users WHERE username = 'oldtimer'").get().password_hash, /^scrypt\$/);
    check.close();
  });

  test('removes secrets that older versions stored in the database', async () => {
    const first = await startServer({ ALLOW_SIGNUP: 'true' });
    await client(first.base)('POST', '/api/auth/register', { username: 'legacy', password: rnd() + rnd() });
    await first.stop();

    const db = new Database(path.join(first.dataDir, 'data.db'));
    db.prepare("INSERT INTO config (key, value) VALUES ('session_secret', 'old'), ('enc_key', 'old')").run();
    db.prepare("UPDATE users SET api_key_enc = 'encrypted-with-old-key'").run();
    db.close();

    const second = await startServer({}, first.dataDir);
    await second.stop();
    const check = new Database(path.join(first.dataDir, 'data.db'), { readonly: true });
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM config WHERE key IN ('session_secret', 'enc_key')").get().n, 0);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM users WHERE api_key_enc IS NOT NULL').get().n, 0);
    check.close();
    assert.match(second.output(), /Removed legacy secrets/);
  });
});
