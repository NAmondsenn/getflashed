// A fake Tidal for tests: the server-to-server side of section 13.3 of the accounts design. It answers as the real Tidal's
// /internal routes do (status codes and bodies copied from its internal(), swapCode() and checkGrant()), including the order
// the checks come in, so a test that passes here would pass there. Test code only; it never ships.
// It is for GetFlashed's key: Notes' timer or reconcile route is the 403 the real Tidal gives.
const http = require('node:http');
const crypto = require('node:crypto');

const APP_KEY = 'a'.repeat(40);
const SYNC_KEY = 'k'.repeat(40);

const APP = 'flashcards';
const CODE_MS = 60_000;
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const GRANTS_PER_APP = 50;
const REASONS = ['revoked', 'declined', 'deleted'];
const WRONG_KEY = { error: 'Wrong key.' };
const NOT_FOUND = { error: 'Not found.' };
const NO_TIMER = { timer: { active: false, paused: false, elapsedMs: 0 }, subjects: [] };
// What the old sync key can still reach, as in the real Tidal.
const OLD_ROUTE = /^\/(timer|reconcile\/(notes|flashcards)|exams\/flashcards)$/;

const sameSecret = (given, secret) =>
  crypto.timingSafeEqual(crypto.createHash('sha256').update(String(given)).digest(), crypto.createHash('sha256').update(secret).digest());
const accountOf = (a) => ({ id: a.id, username: a.username, displayName: a.displayName, status: a.status, role: a.role });

// Which of the calls a request is (the recorded `route`), or null when it is none of them.
function routeOf(method, route) {
  if (route === '/connect/token' && method === 'POST') return 'token';
  if (route === '/account' && method === 'GET') return 'account';
  if (route === '/deleted-accounts' && method === 'GET') return 'deleted';
  if (route === '/timer' && (method === 'GET' || method === 'POST')) return 'timer';
  if (/^\/reconcile\/(notes|flashcards)$/.test(route) && method === 'POST') return 'subjects';
  if (route === '/exams/flashcards' && method === 'POST') return 'exams';
  if (route === '/ai' && method === 'POST') return 'ai';
  return null;
}

/**
 * @param {{ key?: string, syncKey?: string | null, forward?: { url: string, key: string } | null }} [options]
 *   `key` is the app's key; `syncKey` the old shared key (null: the old contract is off); `forward` sends the admin's timer,
 *   reconcile and exams calls on to a real Tidal with `Bearer <forward.key>` and no grant, and passes its answer back.
 */
async function startFakeTidal({ key = APP_KEY, syncKey = SYNC_KEY, forward = null } = {}) {
  const codes = new Map(); // code -> { accountId, challenge, expiresAt }
  const grants = new Map(); // grant -> { accountId, revokedReason: string | null }, oldest first

  const admin = { id: crypto.randomUUID(), username: 'nathaniel', displayName: 'Nathaniel', status: 'approved', role: 'admin' };
  const fake = {
    url: '', key, syncKey, admin,
    accounts: new Map([[admin.id, admin]]),
    deleted: [], // [{ id, deletedAt }]
    calls: [],
    down: false,
    // What Tidal's public GET /api/auth-options says (no key needed), and the headers each such request carried.
    google: false,
    optionCalls: [],
    failFor: new Set(),
    // POST /internal/ai: what each call carried ({ accountId, body, headers }), and an optional `aiHandler(body, { accountId })`
    // that may answer instead: return { status, body } (or { text } for a 200), or nothing for the default answer.
    aiSeen: [],
    aiHandler: null,
    answer: null,
    // The clock, so a test can run a code out without waiting a minute.
    now: () => Date.now(),
    reply: () => ({}),
    subjectReply: () => ({}),
    timerState: () => structuredClone(NO_TIMER),

    addAccount(over = {}) {
        const username = over.username ?? `u_${crypto.randomBytes(4).toString('hex')}`;
      const account = { id: crypto.randomUUID(), username, displayName: username, status: 'approved', role: 'user', ...over };
      fake.accounts.set(account.id, account);
      return account;
    },

    /** What POST /api/connect/approve does: a one-time code for this app, bound to the account and the challenge. */
    approve({ state, challenge, accountId }) {
      if (!fake.accounts.has(accountId)) throw new Error('approve: no such account');
      const code = crypto.randomBytes(32).toString('base64url');
      codes.set(code, { accountId, challenge, expiresAt: fake.now() + CODE_MS });
      return code;
    },

    setStatus(accountId, status) {
      const account = fake.accounts.get(accountId);
      if (!account) throw new Error('setStatus: no such account');
      account.status = status;
      // As Tidal's changeStatus: a decline ends the grants for good, and approving again does not bring them back.
      if (status === 'declined') endLive(accountId, 'declined');
    },

    /** Ends the account's live grants with `reason`; one that had already ended keeps its own reason. */
    endGrants(accountId, reason) {
      if (!REASONS.includes(reason)) throw new TypeError(`Expected a reason of ${REASONS.join(', ')}, but got ${String(reason)}.`);
      // A decline and a deletion do more than end grants, as they do in Tidal.
      if (reason === 'deleted') return fake.deleteAccount(accountId);
      if (reason === 'declined') return fake.setStatus(accountId, 'declined');
      endLive(accountId, reason);
    },

    /** Deletes the account, ends its grants as `deleted` and lists it at /internal/deleted-accounts. Its grants keep answering. */
    deleteAccount(accountId, deletedAt = fake.now()) {
      endLive(accountId, 'deleted');
      fake.accounts.delete(accountId);
      if (!fake.deleted.some((d) => d.id === accountId)) fake.deleted.push({ id: accountId, deletedAt });
    },

    /** Every grant given to the account so far (ended ones included, pruned ones not), oldest first. */
    grantsOf(accountId) {
      return [...grants].filter(([, row]) => row.accountId === accountId).map(([grant]) => grant);
    },

    exams: () => fake.calls.filter((c) => c.route === 'exams').map((c) => c.body),

    close() {
      server.closeAllConnections();
      return new Promise((resolve) => (server.listening ? server.close(resolve) : resolve()));
    },
  };

  const endLive = (accountId, reason) => {
    for (const row of grants.values()) if (row.accountId === accountId && row.revokedReason === null) row.revokedReason = reason;
  };

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  // Tidal's checkGrant: { account } or the refusal { status, body }. A grant is only ever this app's here.
  function checkGrant(grant, { allowPending = false } = {}) {
    const unknown = { status: 401, body: { error: 'unknown_grant' } };
    if (typeof grant !== 'string' || grant === '') return unknown;
    const row = grants.get(grant);
    if (!row) return unknown;
    const ended = (reason) => ({ status: 403, body: { error: 'grant_ended', reason } });
    if (row.revokedReason !== null) return ended(row.revokedReason);
    const account = fake.accounts.get(row.accountId);
    if (!account) return ended('deleted');
    if (account.status === 'declined') return ended('declined');
    if (account.status === 'pending' && !allowPending) return ended('pending');
    return { account };
  }

  // Tidal's issueGrant: a new grant, and the oldest live ones beyond GRANTS_PER_APP are dropped (they then answer unknown_grant).
  function issueGrant(accountId) {
    const grant = crypto.randomBytes(32).toString('base64url');
    grants.set(grant, { accountId, revokedReason: null });
    const live = [...grants].filter(([, row]) => row.accountId === accountId && row.revokedReason === null);
    for (const [old] of live.slice(0, Math.max(0, live.length - GRANTS_PER_APP))) grants.delete(old);
    return grant;
  }

  // Tidal's readJson: no body is {}; text that is not JSON throws its 400. `null` JSON is left for the caller's `?? {}`.
  function parseBody(raw) {
    if (raw === '') return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw Object.assign(new Error('Not valid JSON'), { status: 400 });
    }
  }

  async function forwardOn(res, req, pathAndQuery, raw) {
    let answer;
    try {
      answer = await fetch(forward.url + pathAndQuery, {
        method: req.method,
        headers: { Authorization: `Bearer ${forward.key}`, ...(raw === '' ? {} : { 'Content-Type': 'application/json' }) },
        body: req.method === 'GET' ? undefined : raw,
      });
    } catch {
      return send(res, 502, { error: 'The real Tidal could not be reached.' });
    }
    const text = await answer.text();
    res.writeHead(answer.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
  }

  async function handle(req, res, raw) {
    const url = new URL(req.url ?? '/', 'http://tidal');
    // Public: asked without a key, and answered like Tidal's authOptions() (GET only).
    if (url.pathname === '/api/auth-options') {
      fake.optionCalls.push({ method: req.method, headers: { ...req.headers } });
      if (fake.down) return send(res, 503, { error: 'Tidal is down.' });
      if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed.' });
      return send(res, 200, { google: fake.google });
    }
    if (!url.pathname.startsWith('/internal/')) return send(res, 404, NOT_FOUND);
    const route = url.pathname.slice(9);
    // The tunnel adds this header: these routes are for the servers on this network, whatever else the request carries.
    if (req.headers['cf-connecting-ip'] !== undefined) return send(res, 403, { error: 'Internal routes are not open from outside.' });

    // Who is calling: the app's own key, or the old shared one while it is set. A key that is not set is never compared.
    const header = String(req.headers.authorization ?? '');
    const given = header.startsWith('Bearer ') ? header.slice(7) : null;
    let old = false;
    if (given === null || !(fake.key && sameSecret(given, fake.key))) {
      old = given !== null && Boolean(fake.syncKey) && sameSecret(given, fake.syncKey);
      if (!old) return send(res, 401, WRONG_KEY);
    }
    const grant = req.headers['x-tidal-grant'];

    // From here the request is one the fake was sent and answered for: it is recorded, and the switches act.
    const name = routeOf(req.method, route);
    const record = { route: name, accountId: null, grant: grant ?? null, body: null, status: undefined, headers: req.headers };
    if (name) {
      fake.calls.push(record);
      record.accountId = old ? fake.admin.id : (grants.get(grant)?.accountId ?? null);
      if (req.method === 'POST') { try { record.body = parseBody(raw); } catch { /* reported where Tidal reports it */ } }
    }
    const reply = (status, body) => { record.status = status; return send(res, status, body); };
    if (fake.down) return reply(503, { error: 'Tidal is down.' });
    if (fake.answer) {
      const out = await fake.answer(name ?? route, { method: req.method, url: req.url, headers: req.headers, body: record.body, accountId: record.accountId, grant: record.grant });
      if (out) return reply(out.status, out.body);
    }

    if (old) {
      // The old key must never be mixed with a grant, and reaches only the study routes.
      if (grant !== undefined) return reply(400, { error: 'The sync key takes no grant.' });
      if (!OLD_ROUTE.test(route)) return reply(401, WRONG_KEY);
      return study(req, res, reply, route, url, raw, record, fake.admin.id, null);
    }

    if (route === '/connect/token' && req.method === 'POST') {
      const body = parseBody(raw) ?? {};
      // The code is taken, and so used up, before anything about the attempt is checked.
      const row = typeof body.code === 'string' && body.code !== '' ? codes.get(body.code) : undefined;
      if (row) codes.delete(body.code);
      const matches = row && fake.now() < row.expiresAt && typeof body.codeVerifier === 'string'
        && crypto.createHash('sha256').update(body.codeVerifier).digest('base64url') === row.challenge;
      const account = matches ? fake.accounts.get(row.accountId) : null;
      if (!account || account.status === 'declined') return reply(400, { error: 'invalid_code' });
      record.accountId = account.id;
      return reply(200, { account: accountOf(account), grant: issueGrant(account.id) });
    }
    if (route === '/account' && req.method === 'GET') {
      if (fake.failFor.has(record.accountId)) return reply(503, { error: 'Tidal failed for this account.' });
      const checked = checkGrant(grant, { allowPending: true });
      if (!checked.account) return reply(checked.status, checked.body);
      return reply(200, { account: accountOf(checked.account) });
    }
    if (route === '/deleted-accounts' && req.method === 'GET') {
      const since = fake.now() - KEEP_MS;
      const accounts = fake.deleted.filter((d) => d.deletedAt > since).sort((a, b) => a.deletedAt - b.deletedAt || (a.id < b.id ? -1 : 1));
      return reply(200, { accounts: accounts.map((d) => ({ id: d.id, deletedAt: d.deletedAt })) });
    }

    if (name === 'ai') return ai(reply, grant, raw, record);

    // The app a per-account route is for is checked before the grant, so one app's key never looks at another's grants.
    let wanted;
    let body;
    if (route === '/timer' && req.method === 'GET') {
      wanted = url.searchParams.get('app');
    } else if (route === '/timer' && req.method === 'POST') {
      body = parseBody(raw) ?? {};
      wanted = body.app;
    } else if (name === 'subjects') {
      wanted = route.slice('/reconcile/'.length);
    } else if (name === 'exams') {
      wanted = APP;
    } else {
      return reply(404, NOT_FOUND);
    }
    if (wanted !== 'notes' && wanted !== 'flashcards') return reply(400, { error: 'Unknown app.' });
    if (wanted !== APP) return reply(403, { error: 'Not for this app.' });
    if (fake.failFor.has(record.accountId)) return reply(503, { error: 'Tidal failed for this account.' });
    // A body that is not JSON is only reported once the grant is good, so a bad grant is answered as it always was.
    let bodyError;
    if (body === undefined) {
      try { body = parseBody(raw) ?? {}; } catch (err) { bodyError = err; }
    }
    const checked = checkGrant(grant);
    if (!checked.account) return reply(checked.status, checked.body);
    if (bodyError) return reply(bodyError.status, { error: bodyError.message });
    return study(req, res, reply, route, url, raw, record, checked.account.id, body);
  }

  // Tidal's POST /internal/ai: the grant is checked first, then the body; an explain prompt gets an answer that quotes its
  // question, anything else two fixed cards (as JSON text).
  async function ai(reply, grant, raw, record) {
    const checked = checkGrant(grant);
    if (!checked.account) return reply(checked.status, checked.body);
    let body;
    try { body = parseBody(raw) ?? {}; } catch (err) { return reply(400, { error: 'bad_request', message: err.message }); }
    fake.aiSeen.push({ accountId: checked.account.id, body, headers: record.headers });
    const custom = await fake.aiHandler?.(body, { accountId: checked.account.id });
    if (custom) return reply(custom.status ?? 200, custom.body ?? { text: custom.text });
    const prompt = body.content?.[0]?.text ?? '';
    if (prompt.includes('Explain the answer')) {
      const question = prompt.match(/Question:\n"""\n([\s\S]*?)\n"""/)?.[1] ?? '';
      return reply(200, { text: `**Because** of how "${question}" works.` });
    }
    return reply(200, { text: JSON.stringify({ cards: [{ front: 'Mitochondria', back: 'Makes ATP.' }, { front: 'Ribosome', back: 'Makes proteins.' }] }) });
  }

  // The timer, reconcile and exams routes, on the study data of `accountId`.
  async function study(req, res, reply, route, url, raw, record, accountId, body) {
    // As Tidal's accountRoutes: the timer takes GET and POST, the others POST; anything else is not a route.
    const methods = route === '/timer' ? ['GET', 'POST'] : ['POST'];
    if (!methods.includes(req.method)) return reply(404, NOT_FOUND);
    if (fake.failFor.has(accountId)) return reply(503, { error: 'Tidal failed for this account.' });
    if (forward && accountId === fake.admin.id && route !== '/account') {
      const answered = await forwardOn(res, req, req.url, raw);
      record.status = res.statusCode;
      return answered;
    }
    if (route === '/timer') {
      if (req.method === 'GET') {
        if (!['notes', 'flashcards'].includes(url.searchParams.get('app'))) return reply(400, { error: 'Unknown app.' });
        return reply(200, await fake.timerState(accountId));
      }
      body = body ?? parseBody(raw) ?? {};
      if (!['notes', 'flashcards'].includes(body.app)) return reply(400, { error: 'Unknown app.' });
      return reply(200, await fake.timerState(accountId, body));
    }
    body = body ?? parseBody(raw) ?? {};
    const script = route === '/exams/flashcards' ? fake.reply : fake.subjectReply;
    const actions = { create: [], update: [], remove: [], ...(await script(body, accountId)) };
    return reply(200, { actions });
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      handle(req, res, Buffer.concat(chunks).toString('utf8')).catch((err) => {
        const status = Number.isInteger(err?.status) ? err.status : 500;
        if (status === 500) console.error(err);
        if (!res.headersSent) send(res, status, status === 500 ? { error: 'Something went wrong on the server.' } : { error: err.message });
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${server.address().port}`;
  return fake;
}

module.exports = { startFakeTidal, APP_KEY, SYNC_KEY };
