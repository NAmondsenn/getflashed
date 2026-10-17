// Shared helpers for the integration tests: start a real server on a throwaway
// database, talk to it with a cookie-keeping client, and fake the AI providers.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const rnd = () => crypto.randomBytes(9).toString('base64url');
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'getflashed-test-'));

function freePort() {
  return new Promise(resolve => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// AI providers default to a closed port, so a test can never reach the real APIs.
async function startServer(env = {}, dataDir = tempDir()) {
  const port = await freePort();
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir,
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      DATA_KEY: crypto.randomBytes(32).toString('hex'),
      ANTHROPIC_API_URL: 'http://127.0.0.1:9', OPENAI_API_URL: 'http://127.0.0.1:9',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (proc.exitCode !== null) throw new Error(`server exited early:\n${output}`);
    try { await fetch(base + '/api/health'); break; }
    catch { if (i > 150) throw new Error(`server did not start:\n${output}`); await new Promise(r => setTimeout(r, 100)); }
  }
  return {
    base, dataDir, proc, output: () => output,
    stop: () => new Promise(resolve => {
      if (proc.exitCode !== null) return resolve();
      proc.once('exit', resolve);
      proc.kill();
    }),
  };
}

// Minimal cookie-keeping client. `headers` are sent with every request.
function client(base, defaults = {}) {
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const h = { ...defaults, ...headers };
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

// Registers a fresh account and returns its signed-in client.
async function signedIn(base, defaults = {}) {
  const c = client(base, defaults);
  const creds = { username: 'u_' + crypto.randomBytes(4).toString('hex'), password: rnd() + rnd() };
  const r = await c('POST', '/api/auth/register', creds);
  if (r.status !== 200) throw new Error(`register failed: ${r.status} ${r.text}`);
  c.creds = creds;
  return c;
}

// A stand-in for the Anthropic and OpenAI APIs: keys containing "good" are accepted. A
// request to explain a card gets an explanation that quotes the prompt's question; any
// other message request gets two fixed cards back.
function startMockProvider() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const key = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
      res.setHeader('content-type', 'application/json');
      if (!key.includes('good')) { res.statusCode = 401; return res.end('{"error":{"type":"authentication_error"}}'); }
      if (req.method === 'GET' && req.url === '/v1/models') return res.end('{"data":[]}');
      if (req.method === 'POST' && req.url === '/v1/messages') {
        const prompt = JSON.parse(body).messages?.[0]?.content ?? '';
        if (prompt.includes('Explain the answer')) {
          const question = prompt.match(/Question:\n"""\n([\s\S]*?)\n"""/)?.[1] ?? '';
          return res.end(JSON.stringify({ content: [{ type: 'text', text: `**Because** of how "${question}" works.` }] }));
        }
        const cards = { cards: [{ front: 'Mitochondria', back: 'Makes ATP.' }, { front: 'Ribosome', back: 'Makes proteins.' }] };
        return res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(cards) }] }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(r => server.close(r)),
  })));
}

module.exports = { ROOT, rnd, tempDir, freePort, startServer, client, signedIn, startMockProvider };
