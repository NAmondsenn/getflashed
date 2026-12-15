// Shared helpers for the integration tests: start a real server on a throwaway
// database, talk to it with a cookie-keeping client, and fake the AI providers.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { startFakeTidal, SUMMARY_KEY, SYNC_KEY } = require('./fake-tidal');

const ROOT = path.join(__dirname, '..');
const rnd = () => crypto.randomBytes(9).toString('base64url');

// Every throwaway folder is removed when the test process ends, so a run leaves nothing in
// the temp folder. A test file is one process, and its servers are stopped by then. A folder
// that can't be removed (a file still open on Windows) is skipped rather than failing the run.
const madeDirs = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'getflashed-test-'));
  madeDirs.push(dir);
  return dir;
};
process.on('exit', () => {
  for (const dir of madeDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left behind */ }
  }
});

function freePort() {
  return new Promise(resolve => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Which fake Tidal each running server was given, by its address (the sign-in helpers look it up).
const tidalOf = new Map();

// AI providers default to a closed port, so a test can never reach the real APIs. The Tidal settings
// default to a fake Tidal (one of its own, closed by stop(), unless `tidal` is passed in); `root` is the
// folder server.js runs from, so a test can run an older version.
async function startServer(env = {}, dataDir = tempDir(), { tidal = null, root = ROOT } = {}) {
  const ownTidal = !tidal;
  tidal ??= await startFakeTidal();
  const port = await freePort();
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      DATA_KEY: crypto.randomBytes(32).toString('hex'),
      ANTHROPIC_API_URL: 'http://127.0.0.1:9', OPENAI_API_URL: 'http://127.0.0.1:9',
      TIDAL_URL: tidal.url, TIDAL_PUBLIC_URL: tidal.url, TIDAL_APP_KEY: tidal.key,
      TIDAL_ADMIN_ACCOUNT_ID: tidal.admin.id, SUMMARY_KEY,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  const giveUp = async (message, exitCode = null) => {
    proc.kill();
    if (ownTidal) await tidal.close();
    throw Object.assign(new Error(message), { exitCode, output });
  };
  for (let i = 0; ; i++) {
    if (proc.exitCode !== null) return giveUp(`server exited early:\n${output}`, proc.exitCode);
    try { await fetch(base + '/api/health'); break; }
    catch { if (i > 150) return giveUp(`server did not start:\n${output}`); await new Promise(r => setTimeout(r, 100)); }
  }
  tidalOf.set(base, tidal);
  return {
    base, dataDir, proc, tidal, output: () => output,
    stop: async () => {
      if (proc.exitCode === null) await new Promise(resolve => { proc.once('exit', resolve); proc.kill(); });
      tidalOf.delete(base);
      if (ownTidal) await tidal.close();
    },
  };
}

// Minimal cookie-keeping client, like a browser's jar: cookies are kept by name, sent only on the paths they were
// set for, and removed when the server expires them. Redirects are not followed, so a test sees the 302 itself.
// `headers` are sent with every request. A reply has `setCookie` (every Set-Cookie line, joined with a newline, or null)
// and `location`. c.cookies() lists the jar, c.set(name, value) plants a cookie, c.clear() empties it.
function client(base, defaults = {}) {
  const jar = new Map(); // name -> { value, path }
  const header = path => [...jar].filter(([, c]) => path === c.path || path.startsWith(c.path === '/' ? '/' : c.path + '/'))
    .map(([name, c]) => `${name}=${c.value}`).join('; ');
  const absorb = line => {
    const [pair, ...attrs] = line.split(';').map(part => part.trim());
    const at = pair.indexOf('=');
    const name = pair.slice(0, at), value = pair.slice(at + 1);
    const attr = key => attrs.find(a => a.toLowerCase().startsWith(key + '='))?.slice(key.length + 1);
    const maxAge = attr('max-age'), expires = attr('expires');
    const gone = (maxAge !== undefined && Number(maxAge) <= 0) || (maxAge === undefined && expires !== undefined && Date.parse(expires) <= Date.now());
    if (gone) jar.delete(name); else jar.set(name, { value, path: attr('path') || '/' });
  };
  const call = async (method, url, body, headers = {}) => {
    const h = { ...defaults, ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    const cookie = header(new URL(url, base).pathname);
    if (cookie) h.cookie = cookie;
    const r = await fetch(base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const lines = r.headers.getSetCookie();
    for (const line of lines) absorb(line);
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text, headers: r.headers, setCookie: lines.length ? lines.join('\n') : null, location: r.headers.get('location') };
  };
  call.cookie = () => header('/');
  call.cookies = () => Object.fromEntries([...jar].map(([name, c]) => [name, c.value]));
  call.set = (name, value, path = '/') => jar.set(name, { value, path });
  call.clear = () => jar.clear();
  return call;
}

// Signs `account` (an account of the fake Tidal this server was started with) in through the whole hand-over: the
// start, what Tidal's approve does, and the callback. Returns the callback's reply.
async function signIn(c, base, account, via = 'password') {
  const fake = tidalOf.get(base);
  if (!fake) throw new Error('signIn: no fake Tidal is known for ' + base);
  const start = await c('GET', `/auth/start?via=${via}`);
  if (start.status !== 302 || !start.location?.startsWith(fake.url)) throw new Error(`sign-in did not start: ${start.status} ${start.location}`);
  const to = new URL(start.location);
  const state = to.searchParams.get('state');
  const code = fake.approve({ state, challenge: to.searchParams.get('code_challenge'), accountId: account.id });
  return c('GET', `/auth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
}

// A client signed in as `account`, or as a new approved account of the server's fake Tidal. `c.account` is it.
async function signedIn(base, defaults = {}, account = undefined) {
  const fake = tidalOf.get(base);
  if (!fake) throw new Error('signedIn: no fake Tidal is known for ' + base);
  account ??= fake.addAccount();
  const c = client(base, defaults);
  const r = await signIn(c, base, account);
  if (r.status !== 302 || r.location !== '/') throw new Error(`sign-in failed: ${r.status} ${r.location}`);
  c.account = account;
  return c;
}

// A stand-in for the Anthropic and OpenAI APIs: keys containing "good" are accepted. A
// request to explain a card gets an explanation that quotes the prompt's question; any
// other message request gets two fixed cards back. Every request is kept in `received`,
// and `handler(parsedBody, { openai })` may answer instead: return { status, json } or
// { status, text }, or nothing to fall through to the defaults (it may be async, to hold a request).
function startMockProvider() {
  const mock = { received: [], handler: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const key = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
      res.setHeader('content-type', 'application/json');
      if (!key.includes('good')) { res.statusCode = 401; return res.end('{"error":{"type":"authentication_error"}}'); }
      if (req.method === 'GET' && req.url === '/v1/models') return res.end('{"data":[]}');
      const openai = req.url === '/v1/chat/completions';
      if (req.method === 'POST' && (openai || req.url === '/v1/messages')) {
        const parsed = JSON.parse(body);
        mock.received.push({ url: req.url, headers: req.headers, body: parsed });
        return Promise.resolve(mock.handler?.(parsed, { openai })).then(custom => {
          if (custom) { res.statusCode = custom.status ?? 200; return res.end(custom.text ?? JSON.stringify(custom.json ?? {})); }
          const reply = text => res.end(JSON.stringify(openai ? { choices: [{ message: { content: text } }] } : { content: [{ type: 'text', text }] }));
          const prompt = parsed.messages?.[0]?.content ?? '';
          if (typeof prompt === 'string' && prompt.includes('Explain the answer')) {
            const question = prompt.match(/Question:\n"""\n([\s\S]*?)\n"""/)?.[1] ?? '';
            return reply(`**Because** of how "${question}" works.`);
          }
          const cards = { cards: [{ front: 'Mitochondria', back: 'Makes ATP.' }, { front: 'Ribosome', back: 'Makes proteins.' }] };
          return reply(JSON.stringify(cards));
        });
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(Object.assign(mock, {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  }))));
}

// A stand-in for ntfy/Discord/Slack that records what it's sent. /redirect answers 302,
// /broken 500, and /slow never answers.
function startHookServer() {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url === '/slow') return;
      received.push({ url: req.url, headers: req.headers, body });
      if (req.url === '/redirect') { res.writeHead(302, { location: 'http://example.com/' }); return res.end(); }
      res.writeHead(req.url === '/broken' ? 500 : 200);
      res.end('{}');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, received,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  })));
}

// Polls until check() is truthy (or an async check resolves truthy), failing after `ms`.
const waitFor = async (check, ms = 4000, what = 'timed out waiting') => {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise(r => setTimeout(r, 50))) if (await check()) return;
  throw new Error(what);
};

// ── Tidal, for the sync tests ─────────────────────────────────────────────────
const TIDAL_SERVER = path.join(process.env.TIDAL_SRC || path.join(ROOT, '..', 'tidal'), 'server', 'server.mjs');
const tidalAvailable = fs.existsSync(TIDAL_SERVER);
const TIDAL_ADMIN_PASSWORD = 'test-password-1';

// The real Tidal server on a free port with its own data folder. It is started without any TIDAL_* setting this machine may have
// (an ntfy address would send a phone notification), with the old sync key on, which the fake's bridge uses for the admin's
// data routes. `api` is its signed-in browser API (the admin, by username and password), `state()` what its page shows.
async function startTidal() {
  const dir = tempDir();
  const port = await freePort();
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TIDAL|FLASHCARDS)_/.test(name)));
  const proc = spawn(process.execPath, [TIDAL_SERVER], {
    env: { ...inherited, TIDAL_DATA: dir, TIDAL_PASSWORD: TIDAL_ADMIN_PASSWORD, TIDAL_SYNC_KEY: SYNC_KEY, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stderr.on('data', d => { output += d; });
  await new Promise((resolve, reject) => {
    proc.on('exit', code => reject(new Error(`Tidal exited early (${code}): ${output}`)));
    proc.stdout.on('data', d => { output += d; if (output.includes('Tidal is running')) resolve(); });
  });
  const url = `http://127.0.0.1:${port}`;
  const stop = () => new Promise(resolve => { proc.once('exit', () => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); }); proc.kill('SIGTERM'); });
  const login = await fetch(`${url}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'nathaniel', password: TIDAL_ADMIN_PASSWORD }),
  });
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).find(c => c.startsWith('tidal='));
  if (!cookie) {
    await stop();
    throw new Error(`signing in to the real Tidal failed: ${login.status}`);
  }
  const api = async (method, route, body) => {
    const r = await fetch(`${url}/api${route}`, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { url, key: SYNC_KEY, api, state: async () => (await api('GET', '/state')).body, stop };
}

module.exports = {
  ROOT, rnd, tempDir, freePort, startServer, tidalOf, client, signIn, signedIn, startMockProvider,
  startHookServer, waitFor, tidalAvailable, startTidal, startFakeTidal, SYNC_KEY,
};
