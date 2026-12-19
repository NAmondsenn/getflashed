// Security regression tests. Each suite starts a real server on a throwaway database.
// Run with: npm test
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { ROOT, tempDir, freePort, startServer, client, signIn, signedIn } = require('./helpers');

describe('hardened server', () => {
  let srv, A;

  before(async () => {
    srv = await startServer();
    A = await signedIn(srv.base);
  });
  after(() => srv.stop());

  test('listens on localhost only and says so', () => {
    assert.match(srv.output(), /running at http:\/\/127\.0\.0\.1:/);
  });

  test('page files ask the server each load, so a deploy is never mixed with old scripts', async () => {
    for (const p of ['/', '/app.js', '/app.css', '/vendor/katex/katex.min.js', '/vendor/mammoth/mammoth.browser.min.js']) {
      const r = await fetch(srv.base + p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get('cache-control'), 'no-cache', p);
      assert.ok(r.headers.get('etag') || r.headers.get('last-modified'), p);
    }
  });

  test('the page links its own files by a hash of their contents, so a deploy changes their addresses', async () => {
    const html = await (await fetch(srv.base + '/')).text();
    const app = html.match(/src="\/app\.js\?v=([0-9a-f]{12})"/);
    assert.ok(app, 'app.js is versioned');
    const want = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'public', 'app.js'))).digest('hex').slice(0, 12);
    assert.equal(app[1], want);
    assert.match(html, /href="\/app\.css\?v=[0-9a-f]{12}"/);
    assert.match(html, /src="\/vendor\/katex\/katex\.min\.js\?v=[0-9a-f]{12}"/);
    assert.match(html, /src="\/vendor\/mammoth\/mammoth\.browser\.min\.js\?v=[0-9a-f]{12}"/);
    assert.doesNotMatch(html, /(src|href)="\/[^"?]+\.(js|css)"/, 'every local script and style is versioned');
    const r = await fetch(srv.base + '/app.js?v=' + app[1]);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /javascript/);
    assert.equal((await fetch(srv.base + '/index.html')).headers.get('cache-control'), 'no-cache');
  });

  test('sends security headers and hides the framework', async () => {
    const r = await fetch(srv.base + '/');
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    // The page's own style attributes (KaTeX, SVG icons) are allowed; style elements and stylesheets are not.
    assert.match(csp, /style-src-attr 'unsafe-inline'/);
    assert.doesNotMatch(csp.match(/style-src [^;]*/)[0], /unsafe-inline/);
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
      '/vendor/pdfjs/pdf.worker.min.mjs', '/vendor/mammoth/mammoth.browser.min.js', '/app.js', '/app.css',
      '/icon.svg', '/favicon-32.png', '/apple-touch-icon.png', '/icon-512.png']) {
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

  test('session cookie is HttpOnly + SameSite=Lax and is replaced on sign-in (no fixation)', async () => {
    const c = client(srv.base);
    const first = await signIn(c, srv.base, A.account);
    assert.equal(first.status, 302);
    assert.match(first.setCookie, /gf\.sid=[^;]+; Path=\/; Expires=[^;]+; HttpOnly; SameSite=Lax/i);
    assert.doesNotMatch(first.setCookie, /Domain=/i);
    const before = c.cookie();
    const again = await signIn(c, srv.base, A.account);
    assert.equal(again.status, 302);
    assert.notEqual(c.cookie(), before);
  });

  test('malformed input gets a JSON 400, never a stack trace', async () => {
    const cases = [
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
    const r = await A('POST', `/api/decks/${deck.id}/generate`, { input: { toString: 1 } });
    assert.equal(r.status, 400);
    assert.equal(srv.proc.exitCode, null, 'server process should still be running');
    assert.equal((await A('GET', '/api/me')).status, 200);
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
    assert.equal((await A('POST', '/api/logout', undefined, cross)).status, 403);
    assert.equal((await A('POST', '/api/decks', { name: 'x' }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await A('GET', '/api/me')).json.account.id, A.account.id, 'still signed in');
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
    const B = await signedIn(srv.base);
    assert.equal((await B('GET', `/api/decks/${deck.id}/cards`)).status, 404);
    assert.equal((await B('POST', `/api/cards/${card.id}/review`, { rating: 4 })).status, 404);
    assert.equal((await B('DELETE', `/api/decks/${deck.id}`)).status, 404);
  });

  test('logout ends the session', async () => {
    const c = await signedIn(srv.base);
    assert.equal((await c('POST', '/api/logout')).status, 200);
    assert.equal((await c('GET', '/api/me')).json.account, null);
    assert.equal((await c('GET', '/api/decks')).status, 401);
  });
});

describe('startup', () => {
  test('refuses to start without secrets', async () => {
    const proc = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, SESSION_SECRET: '', DATA_KEY: '', DATA_DIR: tempDir(), PORT: String(await freePort()) },
      stdio: 'ignore',
    });
    const code = await new Promise(resolve => proc.once('exit', resolve));
    assert.equal(code, 1);
  });

  test('removes secrets that older versions stored in the database', async () => {
    const first = await startServer();
    await signedIn(first.base);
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

describe('npm run backup', () => {
  test('leaves signed-in sessions out of the backup and the live database alone', async () => {
    const srv = await startServer();
    await signedIn(srv.base);   // signing in leaves an auth_sessions row
    await srv.stop();

    const count = (file, table) => {
      const db = new Database(file, { readonly: true });
      try { return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; } finally { db.close(); }
    };
    const live = path.join(srv.dataDir, 'data.db');
    assert.ok(count(live, 'auth_sessions') >= 1);

    const backupDir = tempDir();
    const run = spawnSync(process.execPath, ['scripts/backup.js'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, DATA_DIR: srv.dataDir, BACKUP_DIR: backupDir },
    });
    assert.equal(run.status, 0, run.stderr);
    const [name] = fs.readdirSync(backupDir).filter(f => /^manual-.*\.db$/.test(f));
    assert.ok(name, 'no backup was written');
    const copy = path.join(backupDir, name);
    assert.equal(count(copy, 'auth_sessions'), 0);
    assert.equal(count(copy, 'users'), 1);                        // still a real copy of the data
    assert.ok(count(live, 'auth_sessions') >= 1);                 // the server's own database is untouched
  });
});
