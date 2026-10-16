const express = require('express');
const session = require('express-session');
const SqliteStore = require('better-sqlite3-session-store')(session);
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ── Config ────────────────────────────────────────────────────────────────────
// Secrets come from the environment (or .env, created by `npm run setup`), never
// from the database, so a copy of data/ on its own can't forge sessions or
// decrypt stored API keys.
try { process.loadEnvFile(path.join(__dirname, '.env')); }
catch (e) { if (e.code !== 'ENOENT') throw e; }

const HOST            = process.env.HOST || '127.0.0.1';
const PORT            = Number(process.env.PORT) || 3000;
const DATA_DIR        = path.resolve(__dirname, process.env.DATA_DIR || 'data');
const SESSION_SECRET  = process.env.SESSION_SECRET || '';
const DATA_KEY_HEX    = process.env.DATA_KEY || '';
const ALLOW_SIGNUP    = process.env.ALLOW_SIGNUP;   // 'true' | 'false' | unset = first account only
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5';
const OPENAI_MODEL    = process.env.OPENAI_MODEL    || 'gpt-4o-mini';
const AI_TIMEOUT_MS   = 90 * 1000;
const DAY_MS          = 86400000;

if (SESSION_SECRET.length < 32 || !/^[0-9a-f]{64}$/i.test(DATA_KEY_HEX)) {
  console.error('SESSION_SECRET and DATA_KEY are missing or invalid. Run `npm run setup` to create .env.');
  process.exit(1);
}
const ENC_KEY = Buffer.from(DATA_KEY_HEX, 'hex');

// Upper bounds on everything users can store, so nobody can fill the disk.
const LIMITS = {
  username:      32,
  password:      256,
  deckName:      100,
  deckDesc:      1000,
  cardSide:      10000,
  bulkCards:     2000,
  examName:      200,
  examLocation:  200,
  examNotes:     2000,
  apiKey:        500,
  generateInput: 120000,
  searchQuery:   200,
};

fs.mkdirSync(DATA_DIR, { recursive: true });
const app = express();
const db = new Database(path.join(DATA_DIR, 'data.db'));

db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');

// ── Schema ────────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT    UNIQUE NOT NULL,
    password_hash TEXT    NOT NULL,
    created_at    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS decks (
    id           TEXT    PRIMARY KEY,
    user_id      INTEGER NOT NULL,
    name         TEXT    NOT NULL,
    description  TEXT    NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,
    last_studied INTEGER,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS cards (
    id         TEXT    PRIMARY KEY,
    deck_id    TEXT    NOT NULL,
    front      TEXT    NOT NULL,
    back       TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (deck_id) REFERENCES decks(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS exams (
    id           TEXT    PRIMARY KEY,
    user_id      INTEGER NOT NULL,
    name         TEXT    NOT NULL,
    location     TEXT    NOT NULL DEFAULT '',
    notes        TEXT    NOT NULL DEFAULT '',
    exam_at      INTEGER NOT NULL,
    duration_min INTEGER,
    created_at   INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_exams_user_when ON exams(user_id, exam_at);
  CREATE TABLE IF NOT EXISTS reviews (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id       TEXT    NOT NULL,
    user_id       INTEGER NOT NULL,
    rating        INTEGER NOT NULL,
    prev_interval INTEGER NOT NULL,
    new_interval  INTEGER NOT NULL,
    ts            INTEGER NOT NULL,
    FOREIGN KEY (card_id) REFERENCES cards(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_reviews_user_ts ON reviews(user_id, ts);
`);

// Add SR columns to cards table if missing (migration for existing DBs)
const cardCols = db.prepare("PRAGMA table_info(cards)").all().map(c => c.name);
const addCol = (name, def) => {
  if (!cardCols.includes(name)) db.exec(`ALTER TABLE cards ADD COLUMN ${name} ${def}`);
};
addCol('ease',        'REAL    NOT NULL DEFAULT 2.5');
addCol('interval',    'INTEGER NOT NULL DEFAULT 0');
addCol('due',         'INTEGER NOT NULL DEFAULT 0');
addCol('reviews',     'INTEGER NOT NULL DEFAULT 0');
addCol('lapses',      'INTEGER NOT NULL DEFAULT 0');
addCol('last_review', 'INTEGER');
db.exec(`CREATE INDEX IF NOT EXISTS idx_cards_due ON cards(deck_id, due);`);

// Add exam_id column to decks if missing (links a deck to an exam)
const deckCols = db.prepare("PRAGMA table_info(decks)").all().map(c => c.name);
if (!deckCols.includes('exam_id')) db.exec(`ALTER TABLE decks ADD COLUMN exam_id TEXT`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_decks_exam ON decks(exam_id);`);

// Migration: BYOK columns on users
const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if (!userCols.includes('api_key_enc'))  db.exec(`ALTER TABLE users ADD COLUMN api_key_enc TEXT`);
if (!userCols.includes('api_provider')) db.exec(`ALTER TABLE users ADD COLUMN api_provider TEXT NOT NULL DEFAULT 'anthropic'`);

// Usernames are unique regardless of case ("Alice" and "alice" are the same account).
try {
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE)`);
} catch (e) {
  console.warn('Could not enforce case-insensitive usernames (existing names differ only by case):', e.message);
}

// Migration: older versions kept the session secret and the API-key encryption key
// in this database, which made the encryption useless against a leaked copy. Drop
// them, along with the API keys they protected (treat those keys as exposed and
// revoke them with the provider), and the sessions signed with the old secret.
const legacySecrets = db.prepare("SELECT COUNT(*) AS n FROM config WHERE key IN ('session_secret', 'enc_key')").get().n;
if (legacySecrets) {
  const clearedKeys = db.transaction(() => {
    db.prepare("DELETE FROM config WHERE key IN ('session_secret', 'enc_key')").run();
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()) {
      db.prepare('DELETE FROM sessions').run();
    }
    return db.prepare('UPDATE users SET api_key_enc = NULL WHERE api_key_enc IS NOT NULL').run().changes;
  })();
  console.warn('Removed legacy secrets from the database; everyone will need to sign in again.'
    + (clearedKeys ? ` Also removed ${clearedKeys} saved API key(s): revoke them with the provider and add new ones in Settings.` : ''));
}

function encryptSecret(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}
function decryptSecret(b64) {
  const buf = Buffer.from(b64, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// ── Middleware ────────────────────────────────────────────────────────────────
app.disable('x-powered-by');
// Only a proxy on this machine (cloudflared) may set X-Forwarded-* headers.
app.set('trust proxy', 'loopback');

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc:     ["'self'"],
      scriptSrc:      ["'self'"],
      styleSrc:       ["'self'", 'https://fonts.googleapis.com'],
      fontSrc:        ["'self'", 'https://fonts.gstatic.com'],
      imgSrc:         ["'self'", 'data:', 'https:'],
      connectSrc:     ["'self'"],
      workerSrc:      ["'self'"],
      objectSrc:      ["'none'"],
      baseUri:        ["'self'"],
      formAction:     ["'self'"],
      frameAncestors: ["'none'"],
    },
  },
  strictTransportSecurity: { maxAge: 180 * 24 * 60 * 60, includeSubDomains: false },
}));

app.use(express.static(path.join(__dirname, 'public')));
// Browser libraries are served from node_modules (pinned by package-lock.json)
// instead of a CDN, so a compromised CDN can't inject code into the app.
const vendorDirs = {
  '/vendor/marked':    'marked/lib',
  '/vendor/dompurify': 'dompurify/dist',
  '/vendor/katex':     'katex/dist',
  '/vendor/pdfjs':     'pdfjs-dist/legacy/build',
};
for (const [url, dir] of Object.entries(vendorDirs)) {
  app.use(url, express.static(path.join(__dirname, 'node_modules', dir), { fallthrough: false }));
}
app.get('/vendor/mammoth/mammoth.browser.min.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules', 'mammoth', 'mammoth.browser.min.js')));

// Larger bodies only where they're needed; everything else is capped at 100 kB.
app.use('/api/decks/:id/generate',   express.json({ limit: '1mb' }));
app.use('/api/decks/:id/cards/bulk', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '100kb' }));

const SESSION_COOKIE = 'gf.sid';
app.use(session({
  name: SESSION_COOKIE,
  store: new SqliteStore({ client: db, expired: { clear: true, intervalMs: 15 * 60 * 1000 } }),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  // secure: 'auto' marks the cookie Secure whenever the request arrived over HTTPS
  // (e.g. through the Cloudflare tunnel) while still working on http://localhost.
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 14 * DAY_MS },
}));

// Browsers label where a request came from. Refuse state changes that didn't come
// from this app's own pages (CSRF), including bodiless ones like logout.
function sameOriginOnly(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const site = req.get('sec-fetch-site');
  let allowed = !site || site === 'same-origin' || site === 'none';
  const origin = req.get('origin');
  if (allowed && !site && origin) {
    try { allowed = new URL(origin).host === req.host; } catch { allowed = false; }
  }
  if (!allowed) return res.status(403).json({ error: 'Cross-site request blocked' });
  next();
}

// cloudflared connects from this machine and passes the visitor's address in
// CF-Connecting-IP; only trust that header on loopback connections.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const clientIp = req =>
  (LOOPBACK.has(req.socket.remoteAddress) && req.get('cf-connecting-ip')) || req.ip;

const limiter = (windowMs, limit, message, extra = {}) => rateLimit({
  windowMs, limit,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: req => ipKeyGenerator(clientIp(req)),
  message: { error: message },
  ...extra,
});
const apiLimiter          = limiter(60 * 1000, 300, 'Too many requests. Slow down a little.');
const loginIpLimiter      = limiter(15 * 60 * 1000, 10, 'Too many sign-in attempts. Try again in 15 minutes.',
  { skipSuccessfulRequests: true });
const loginAccountLimiter = limiter(60 * 60 * 1000, 20, 'Too many sign-in attempts for this account. Try again later.', {
  skipSuccessfulRequests: true,
  keyGenerator: req => 'account:' + String(req.body?.username ?? '').trim().toLowerCase().slice(0, 64),
});
const registerLimiter     = limiter(60 * 60 * 1000, 5, 'Too many accounts created. Try again later.');
const generateLimiter     = limiter(60 * 60 * 1000, 30, 'AI generation limit reached. Try again in an hour.', {
  keyGenerator: req => 'user:' + req.session.userId,
});

app.use('/api', sameOriginOnly, apiLimiter);

const uid = () => crypto.randomBytes(8).toString('hex');

const requireAuth = (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  next();
};

// ── Validation ────────────────────────────────────────────────────────────────
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

// Returns the trimmed string, or throws a 400. Non-strings are rejected rather
// than coerced, so malformed JSON never reaches code that expects text.
function textField(value, label, { max, required = true }) {
  if (value == null || value === '') {
    if (required) fail(400, `${label} required`);
    return '';
  }
  if (typeof value !== 'string') fail(400, `${label} must be text`);
  const s = value.trim();
  if (required && !s) fail(400, `${label} required`);
  if (s.length > max) fail(400, `${label} is too long (max ${max.toLocaleString('en')} characters)`);
  return s;
}

// ── Mappers ───────────────────────────────────────────────────────────────────
const mapDeck = (d, cardCount = 0, dueCount = 0) => ({
  id:          d.id,
  name:        d.name,
  description: d.description,
  createdAt:   d.created_at,
  lastStudied: d.last_studied ?? null,
  examId:      d.exam_id ?? null,
  cardCount,
  dueCount,
});

// Validate that examId (if given) belongs to this user. Returns valid id or null.
function resolveExamId(userId, examId) {
  if (typeof examId !== 'string' || examId === '') return null;
  const row = db.prepare('SELECT id FROM exams WHERE id = ? AND user_id = ?').get(examId, userId);
  return row ? row.id : null;
}

const mapExam = e => ({
  id:          e.id,
  name:        e.name,
  location:    e.location,
  notes:       e.notes,
  examAt:      e.exam_at,
  durationMin: e.duration_min ?? null,
  createdAt:   e.created_at,
});

const mapCard = c => ({
  id:         c.id,
  deckId:     c.deck_id,
  front:      c.front,
  back:       c.back,
  createdAt:  c.created_at,
  ease:       c.ease ?? 2.5,
  interval:   c.interval ?? 0,
  due:        c.due ?? 0,
  reviews:    c.reviews ?? 0,
  lapses:     c.lapses ?? 0,
  lastReview: c.last_review ?? null,
});

// ── SM-2 algorithm ────────────────────────────────────────────────────────────
function applySR(card, rating) {
  let { ease, interval, reviews, lapses } = {
    ease:     card.ease     ?? 2.5,
    interval: card.interval ?? 0,
    reviews:  card.reviews  ?? 0,
    lapses:   card.lapses   ?? 0,
  };
  if (rating === 1) {
    ease = Math.max(1.3, ease - 0.2);
    interval = 0;
    lapses += 1;
  } else if (rating === 2) {
    ease = Math.max(1.3, ease - 0.15);
    interval = interval === 0 ? 1 : Math.max(1, Math.round(interval * 1.2));
  } else if (rating === 3) {
    if (interval === 0)      interval = 1;
    else if (interval === 1) interval = 6;
    else                     interval = Math.round(interval * ease);
  } else if (rating === 4) {
    ease = Math.min(3.5, ease + 0.15);
    if (interval === 0) interval = 4;
    else                interval = Math.round(interval * ease * 1.3);
  }
  reviews += 1;
  const due = Date.now() + interval * DAY_MS;
  return { ease, interval, reviews, lapses, due };
}

// ── Auth ──────────────────────────────────────────────────────────────────────
// By default only the first account can be created; after that sign-up is closed
// unless ALLOW_SIGNUP=true.
function signupOpen() {
  if (ALLOW_SIGNUP === 'true')  return true;
  if (ALLOW_SIGNUP === 'false') return false;
  return !db.prepare('SELECT 1 FROM users LIMIT 1').get();
}

// scrypt runs on libuv's thread pool, so hashing never stalls other requests (pure-JS
// bcrypt did). Older bcrypt hashes still verify and are upgraded at the next sign-in.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SCRYPT_PREFIX = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$`;

function scrypt(password, salt, keylen, params = SCRYPT) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, keylen, { ...params, maxmem: SCRYPT.maxmem }, (err, key) => err ? reject(err) : resolve(key)));
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return SCRYPT_PREFIX + salt.toString('base64') + '$' + key.toString('base64');
}
async function verifyPassword(password, stored) {
  if (stored.startsWith('$2')) return bcrypt.compare(password, stored);
  const [scheme, N, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p });
  return crypto.timingSafeEqual(key, expected);
}

// Checked against when a username doesn't exist, so response time doesn't
// reveal which accounts exist.
const DUMMY_HASH = (() => {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(crypto.randomBytes(16), salt, 64, SCRYPT);
  return SCRYPT_PREFIX + salt.toString('base64') + '$' + key.toString('base64');
})();

// A fresh session id on every sign-in, so an id planted before login is useless after it.
function startSession(req, userId, username) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => {
      if (err) return reject(err);
      req.session.userId   = userId;
      req.session.username = username;
      resolve();
    });
  });
}

app.get('/api/auth/config', (req, res) => {
  res.json({ signupOpen: signupOpen() });
});

app.post('/api/auth/register', registerLimiter, async (req, res) => {
  if (!signupOpen()) fail(403, 'Sign-ups are closed on this server');
  const { username: rawUsername, password } = req.body ?? {};
  const username = textField(rawUsername, 'Username', { max: LIMITS.username });
  if (!/^[a-z0-9_.-]{3,32}$/i.test(username)) fail(400, 'Username must be 3–32 letters, numbers, dots, dashes or underscores');
  if (typeof password !== 'string' || !password) fail(400, 'Password required');
  if (password.length < 10)                       fail(400, 'Password must be at least 10 characters');
  if (password.length > LIMITS.password)          fail(400, `Password must be at most ${LIMITS.password} characters`);
  const hash = await hashPassword(password);
  if (!signupOpen()) fail(403, 'Sign-ups are closed on this server');   // re-check after the await
  let id;
  try {
    id = db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
      .run(username, hash, Date.now()).lastInsertRowid;
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') fail(409, 'Username already taken');
    throw e;
  }
  await startSession(req, id, username);
  res.json({ id, username });
});

app.post('/api/auth/login', loginIpLimiter, loginAccountLimiter, async (req, res) => {
  const { username: rawUsername, password } = req.body ?? {};
  const username = textField(rawUsername, 'Username', { max: 200 });
  if (typeof password !== 'string' || !password) fail(400, 'Password required');
  if (password.length > 1024) fail(401, 'Invalid username or password');
  // Exact-case match first, in case an old database holds names that differ only by case.
  const user = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE ORDER BY username = ? DESC LIMIT 1')
    .get(username, username);
  const ok = await verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) fail(401, 'Invalid username or password');
  if (!user.password_hash.startsWith(SCRYPT_PREFIX)) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), user.id);
  }
  await startSession(req, user.id, user.username);
  res.json({ id: user.id, username: user.username });
});

app.post('/api/auth/logout', (req, res, next) => {
  req.session.destroy(err => {
    if (err) return next(err);
    res.clearCookie(SESSION_COOKIE);
    res.json({ ok: true });
  });
});

app.get('/api/auth/me', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ id: req.session.userId, username: req.session.username });
});

// ── Decks ─────────────────────────────────────────────────────────────────────
app.get('/api/decks', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const now    = Date.now();
  const decks  = db.prepare('SELECT * FROM decks WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  const counts = db.prepare(`
    SELECT deck_id, COUNT(*) as count FROM cards
    WHERE deck_id IN (SELECT id FROM decks WHERE user_id = ?)
    GROUP BY deck_id
  `).all(userId);
  const due = db.prepare(`
    SELECT deck_id, COUNT(*) as count FROM cards
    WHERE due <= ? AND deck_id IN (SELECT id FROM decks WHERE user_id = ?)
    GROUP BY deck_id
  `).all(now, userId);
  const cMap = Object.fromEntries(counts.map(c => [c.deck_id, c.count]));
  const dMap = Object.fromEntries(due.map(c => [c.deck_id, c.count]));
  res.json(decks.map(d => mapDeck(d, cMap[d.id] || 0, dMap[d.id] || 0)));
});

app.post('/api/decks', requireAuth, (req, res) => {
  const body = req.body ?? {};
  const name        = textField(body.name,        'Name',        { max: LIMITS.deckName });
  const description = textField(body.description, 'Description', { max: LIMITS.deckDesc, required: false });
  const id = uid(); const now = Date.now();
  const linkedExam = resolveExamId(req.session.userId, body.examId);
  db.prepare('INSERT INTO decks (id, user_id, name, description, created_at, exam_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, req.session.userId, name, description, now, linkedExam);
  res.json(mapDeck({ id, name, description, created_at: now, last_studied: null, exam_id: linkedExam }, 0, 0));
});

app.put('/api/decks/:id', requireAuth, (req, res) => {
  const body = req.body ?? {};
  const name        = textField(body.name,        'Name',        { max: LIMITS.deckName });
  const description = textField(body.description, 'Description', { max: LIMITS.deckDesc, required: false });
  const linkedExam = resolveExamId(req.session.userId, body.examId);
  const r = db.prepare('UPDATE decks SET name = ?, description = ?, exam_id = ? WHERE id = ? AND user_id = ?')
    .run(name, description, linkedExam, req.params.id, req.session.userId);
  if (r.changes === 0) return res.status(404).json({ error: 'Deck not found' });
  res.json({ ok: true, examId: linkedExam });
});

app.delete('/api/decks/:id', requireAuth, (req, res) => {
  const r = db.prepare('DELETE FROM decks WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  if (r.changes === 0) return res.status(404).json({ error: 'Deck not found' });
  res.json({ ok: true });
});

// ── Cards ─────────────────────────────────────────────────────────────────────
app.get('/api/decks/:id/cards', requireAuth, (req, res) => {
  const deck = db.prepare('SELECT id FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });
  const cards = db.prepare('SELECT * FROM cards WHERE deck_id = ? ORDER BY created_at ASC').all(req.params.id);
  res.json(cards.map(mapCard));
});

app.post('/api/decks/:id/cards', requireAuth, (req, res) => {
  const deck = db.prepare('SELECT id FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });
  const body = req.body ?? {};
  const front = textField(body.front, 'Front', { max: LIMITS.cardSide });
  const back  = textField(body.back,  'Back',  { max: LIMITS.cardSide });
  const id = uid(); const now = Date.now();
  db.prepare('INSERT INTO cards (id, deck_id, front, back, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, req.params.id, front, back, now);
  res.json(mapCard({ id, deck_id: req.params.id, front, back, created_at: now }));
});

app.post('/api/decks/:id/cards/bulk', requireAuth, (req, res) => {
  const deck = db.prepare('SELECT id FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });
  const { cards } = req.body ?? {};
  if (!Array.isArray(cards) || cards.length === 0) return res.status(400).json({ error: 'No cards provided' });
  if (cards.length > LIMITS.bulkCards) fail(400, `Too many cards in one request (max ${LIMITS.bulkCards})`);
  // Cards with an empty side are skipped (the client reports "added n of m"); wrong types are rejected.
  const valid = cards.map((c, i) => {
    if (!c || typeof c !== 'object') fail(400, `Card ${i + 1} is invalid`);
    return {
      front: textField(c.front, `Card ${i + 1} front`, { max: LIMITS.cardSide, required: false }),
      back:  textField(c.back,  `Card ${i + 1} back`,  { max: LIMITS.cardSide, required: false }),
    };
  }).filter(c => c.front && c.back);
  const insert = db.prepare('INSERT INTO cards (id, deck_id, front, back, created_at) VALUES (?, ?, ?, ?, ?)');
  const created = [];
  const tx = db.transaction(() => {
    for (const { front, back } of valid) {
      const id = uid(); const now = Date.now();
      insert.run(id, req.params.id, front, back, now);
      created.push(mapCard({ id, deck_id: req.params.id, front, back, created_at: now }));
    }
  });
  tx();
  res.json({ created });
});

app.put('/api/decks/:id/cards/:cardId', requireAuth, (req, res) => {
  const deck = db.prepare('SELECT id FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });
  const body = req.body ?? {};
  const front = textField(body.front, 'Front', { max: LIMITS.cardSide });
  const back  = textField(body.back,  'Back',  { max: LIMITS.cardSide });
  const r = db.prepare('UPDATE cards SET front = ?, back = ? WHERE id = ? AND deck_id = ?')
    .run(front, back, req.params.cardId, req.params.id);
  if (r.changes === 0) return res.status(404).json({ error: 'Card not found' });
  res.json({ ok: true });
});

app.delete('/api/decks/:id/cards/:cardId', requireAuth, (req, res) => {
  const deck = db.prepare('SELECT id FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });
  db.prepare('DELETE FROM cards WHERE id = ? AND deck_id = ?').run(req.params.cardId, req.params.id);
  res.json({ ok: true });
});

// ── Reviews (spaced repetition) ───────────────────────────────────────────────
app.post('/api/cards/:id/review', requireAuth, (req, res) => {
  const { rating } = req.body ?? {};
  if (![1, 2, 3, 4].includes(rating)) return res.status(400).json({ error: 'Invalid rating (1-4)' });
  const card = db.prepare(`
    SELECT c.* FROM cards c
    JOIN decks d ON d.id = c.deck_id
    WHERE c.id = ? AND d.user_id = ?
  `).get(req.params.id, req.session.userId);
  if (!card) return res.status(404).json({ error: 'Card not found' });
  const prevInterval = card.interval ?? 0;
  const next = applySR(card, rating);
  const now = Date.now();
  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE cards SET ease = ?, interval = ?, due = ?, reviews = ?, lapses = ?, last_review = ?
      WHERE id = ?
    `).run(next.ease, next.interval, next.due, next.reviews, next.lapses, now, card.id);
    db.prepare(`
      INSERT INTO reviews (card_id, user_id, rating, prev_interval, new_interval, ts)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(card.id, req.session.userId, rating, prevInterval, next.interval, now);
    db.prepare(`UPDATE decks SET last_studied = ? WHERE id = ?`).run(now, card.deck_id);
  });
  tx();
  res.json({ ...next, lastReview: now });
});

// ── Stats ─────────────────────────────────────────────────────────────────────
app.get('/api/stats', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const now = Date.now();
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const todayMs = dayStart.getTime();

  const totalCards = db.prepare(`
    SELECT COUNT(*) as n FROM cards c JOIN decks d ON d.id = c.deck_id WHERE d.user_id = ?
  `).get(userId).n;

  const dueNow = db.prepare(`
    SELECT COUNT(*) as n FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND c.due <= ?
  `).get(userId, now).n;

  const newCards = db.prepare(`
    SELECT COUNT(*) as n FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND c.reviews = 0
  `).get(userId).n;

  const reviewsToday = db.prepare(`
    SELECT COUNT(*) as n FROM reviews WHERE user_id = ? AND ts >= ?
  `).get(userId, todayMs).n;

  const totalReviews = db.prepare(`SELECT COUNT(*) as n FROM reviews WHERE user_id = ?`).get(userId).n;

  const last7 = db.prepare(`
    SELECT SUM(CASE WHEN rating >= 3 THEN 1 ELSE 0 END) as good, COUNT(*) as total
    FROM reviews WHERE user_id = ? AND ts >= ?
  `).get(userId, now - 7 * DAY_MS);
  const accuracy = last7.total > 0 ? Math.round(100 * last7.good / last7.total) : null;

  // Streak: consecutive days (back from today) with at least 1 review
  const reviewDays = db.prepare(`
    SELECT DISTINCT date(ts/1000, 'unixepoch', 'localtime') as day
    FROM reviews WHERE user_id = ? ORDER BY day DESC
  `).all(userId).map(r => r.day);

  const today     = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
  let streak = 0;
  let cursor = reviewDays[0] === today ? today : (reviewDays[0] === yesterday ? yesterday : null);
  if (cursor) {
    const daySet = new Set(reviewDays);
    while (daySet.has(cursor)) {
      streak++;
      const d = new Date(cursor); d.setDate(d.getDate() - 1);
      cursor = d.toISOString().slice(0, 10);
    }
  }

  // Reviews per day for last 14 days (for sparkline)
  const sparkline = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const start = d.getTime();
    const end   = start + DAY_MS;
    const n = db.prepare(`SELECT COUNT(*) as n FROM reviews WHERE user_id = ? AND ts >= ? AND ts < ?`)
      .get(userId, start, end).n;
    sparkline.push(n);
  }

  res.json({ totalCards, newCards, dueNow, reviewsToday, totalReviews, accuracy, streak, sparkline });
});

// All due cards across all the user's decks (for the "review everything" mode)
app.get('/api/due', requireAuth, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  const cards = db.prepare(`
    SELECT c.*, d.name as deck_name FROM cards c
    JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND c.due <= ?
    ORDER BY c.due ASC LIMIT ?
  `).all(req.session.userId, Date.now(), limit);
  res.json(cards.map(c => ({ ...mapCard(c), deckName: c.deck_name })));
});

// ── Search ────────────────────────────────────────────────────────────────────
app.get('/api/search', requireAuth, (req, res) => {
  const raw = typeof req.query.q === 'string' ? req.query.q : '';
  const q = raw.trim().toLowerCase().slice(0, LIMITS.searchQuery);
  if (!q) return res.json({ decks: [], cards: [] });
  const like = `%${q}%`;
  const decks = db.prepare(`
    SELECT * FROM decks WHERE user_id = ? AND (lower(name) LIKE ? OR lower(description) LIKE ?)
    ORDER BY created_at DESC LIMIT 10
  `).all(req.session.userId, like, like).map(d => mapDeck(d, 0, 0));
  const cards = db.prepare(`
    SELECT c.*, d.name as deck_name FROM cards c
    JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND (lower(c.front) LIKE ? OR lower(c.back) LIKE ?)
    ORDER BY c.last_review DESC NULLS LAST, c.created_at DESC LIMIT 30
  `).all(req.session.userId, like, like).map(c => ({ ...mapCard(c), deckName: c.deck_name }));
  res.json({ decks, cards });
});

// ── Exams ─────────────────────────────────────────────────────────────────────
app.get('/api/exams', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM exams WHERE user_id = ? ORDER BY exam_at ASC').all(req.session.userId);
  res.json(rows.map(mapExam));
});

function validateExamInput(body) {
  const { name, examAt, location, notes, durationMin } = body ?? {};
  const ts = Number(examAt);
  if (!Number.isFinite(ts) || ts <= 0) fail(400, 'Valid date and time required');
  let dur = durationMin == null || durationMin === '' ? null : parseInt(durationMin, 10);
  if (dur != null && (!Number.isFinite(dur) || dur < 0 || dur > 24 * 60)) fail(400, 'Invalid duration');
  return {
    name:         textField(name,     'Name',     { max: LIMITS.examName }),
    location:     textField(location, 'Location', { max: LIMITS.examLocation, required: false }),
    notes:        textField(notes,    'Notes',    { max: LIMITS.examNotes,    required: false }),
    examAt:       ts,
    durationMin:  dur,
  };
}

app.post('/api/exams', requireAuth, (req, res) => {
  const v = validateExamInput(req.body);
  const id = uid(); const now = Date.now();
  db.prepare(`
    INSERT INTO exams (id, user_id, name, location, notes, exam_at, duration_min, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.session.userId, v.name, v.location, v.notes, v.examAt, v.durationMin, now);
  res.json(mapExam({ id, name: v.name, location: v.location, notes: v.notes, exam_at: v.examAt, duration_min: v.durationMin, created_at: now }));
});

app.put('/api/exams/:id', requireAuth, (req, res) => {
  const v = validateExamInput(req.body);
  const r = db.prepare(`
    UPDATE exams SET name = ?, location = ?, notes = ?, exam_at = ?, duration_min = ?
    WHERE id = ? AND user_id = ?
  `).run(v.name, v.location, v.notes, v.examAt, v.durationMin, req.params.id, req.session.userId);
  if (r.changes === 0) return res.status(404).json({ error: 'Exam not found' });
  res.json({ ok: true });
});

app.delete('/api/exams/:id', requireAuth, (req, res) => {
  const r = db.prepare('DELETE FROM exams WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  if (r.changes === 0) return res.status(404).json({ error: 'Exam not found' });
  res.json({ ok: true });
});

// ── Settings (BYOK API key) ───────────────────────────────────────────────────
app.get('/api/settings', requireAuth, (req, res) => {
  const u = db.prepare('SELECT api_key_enc, api_provider FROM users WHERE id = ?').get(req.session.userId);
  res.json({ hasKey: !!u?.api_key_enc, provider: u?.api_provider || 'anthropic' });
});

app.put('/api/settings/api-key', requireAuth, (req, res) => {
  const { apiKey, provider } = req.body ?? {};
  const trimmed = textField(apiKey, 'API key', { max: LIMITS.apiKey });
  const prov = provider === 'openai' ? 'openai' : 'anthropic';
  if (prov === 'anthropic' && !trimmed.startsWith('sk-ant-')) {
    return res.status(400).json({ error: 'Anthropic keys start with "sk-ant-"' });
  }
  if (prov === 'openai' && !trimmed.startsWith('sk-')) {
    return res.status(400).json({ error: 'OpenAI keys start with "sk-"' });
  }
  const enc = encryptSecret(trimmed);
  db.prepare('UPDATE users SET api_key_enc = ?, api_provider = ? WHERE id = ?')
    .run(enc, prov, req.session.userId);
  res.json({ hasKey: true, provider: prov });
});

app.delete('/api/settings/api-key', requireAuth, (req, res) => {
  db.prepare('UPDATE users SET api_key_enc = NULL WHERE id = ?').run(req.session.userId);
  res.json({ hasKey: false });
});

// ── AI flashcard generation ───────────────────────────────────────────────────
function extractCards(text) {
  if (!text) return [];
  let s = text.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const obj = s.match(/\{[\s\S]*\}/);
  if (obj) s = obj[0];
  let parsed;
  try { parsed = JSON.parse(s); } catch { return []; }
  const arr = Array.isArray(parsed?.cards) ? parsed.cards : (Array.isArray(parsed) ? parsed : []);
  return arr
    .filter(c => c && typeof c.front === 'string' && typeof c.back === 'string')
    .map(c => ({ front: c.front.trim(), back: c.back.trim() }))
    .filter(c => c.front && c.back && c.front.length <= 2000 && c.back.length <= 4000);
}

app.post('/api/decks/:id/generate', requireAuth, generateLimiter, async (req, res) => {
  const deck = db.prepare('SELECT id, name FROM decks WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });

  const user = db.prepare('SELECT api_key_enc, api_provider FROM users WHERE id = ?').get(req.session.userId);
  if (!user?.api_key_enc) return res.status(400).json({ error: 'No API key. Add one in Settings.' });

  const { mode, input, count } = req.body ?? {};
  const text = textField(input, 'Input', { max: LIMITS.generateInput });
  const n = Math.max(1, Math.min(40, parseInt(count, 10) || 15));
  const isTopic = mode === 'topic';

  let apiKey;
  try { apiKey = decryptSecret(user.api_key_enc); }
  catch { return res.status(400).json({ error: 'Could not read your saved API key. Re-enter it in Settings.' }); }

  const provider = user.api_provider || 'anthropic';
  const prompt = `You are generating study flashcards for the deck "${deck.name}".

${isTopic
    ? `Topic: ${text}\n\nGenerate exactly ${n} flashcards covering distinct sub-concepts of this topic.`
    : `Source material:\n"""\n${text}\n"""\n\nGenerate exactly ${n} flashcards drawn directly from this material. Use the material's own terminology and facts; do not invent content that is not present or directly implied.`}

Hard rules for every card:
- "front" is a short, specific prompt: a question, term, definition cue, or fill-the-blank. Max 12 words. No generic prompts like "What is <whole topic>?".
- "back" is the answer ONLY. ONE sentence. Max 20 words. No filler ("This is...", "It refers to..."). Get straight to the fact.
- For definitions, the back is just the definition phrase, not a full sentence (e.g. front: "Mitosis", back: "Cell division producing two genetically identical daughter cells.").
- Cover distinct ideas; never duplicate or restate the same fact.
- Plain text only. No markdown, no lists, no numbering, no parenthetical citations, no quotes around terms.

Output JSON only, no prose before or after, exactly:
{"cards":[{"front":"...","back":"..."}, ...]}`;

  try {
    let raw = '';
    if (provider === 'anthropic') {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: ANTHROPIC_MODEL,
          max_tokens: 8192,
          messages: [{ role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      });
      if (!resp.ok) {
        const t = await resp.text();
        return res.status(502).json({ error: `Anthropic API: ${resp.status}`, detail: t.slice(0, 300) });
      }
      const data = await resp.json();
      raw = data?.content?.[0]?.text || '';
    } else {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
        }),
        signal: AbortSignal.timeout(AI_TIMEOUT_MS),
      });
      if (!resp.ok) {
        const t = await resp.text();
        return res.status(502).json({ error: `OpenAI API: ${resp.status}`, detail: t.slice(0, 300) });
      }
      const data = await resp.json();
      raw = data?.choices?.[0]?.message?.content || '';
    }
    const cards = extractCards(raw);
    if (!cards.length) return res.status(502).json({ error: 'Model returned no valid cards. Try different input.' });
    res.json({ cards });
  } catch (e) {
    if (e?.name === 'TimeoutError') return res.status(504).json({ error: 'The AI provider took too long to respond. Try again.' });
    console.error('Generation failed:', e);
    res.status(502).json({ error: 'Could not reach the AI provider. Try again.' });
  }
});

// ── Errors ────────────────────────────────────────────────────────────────────
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Always JSON, never a stack trace. Express 5 routes rejected promises here too,
// so an exception in a route can no longer take the whole server down.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large' });
  if (err.expose && err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(`${req.method} ${req.originalUrl}:`, err);
  res.status(500).json({ error: 'Server error' });
});

// ── Start ─────────────────────────────────────────────────────────────────────
// Bound to localhost by default: cloudflared reaches it there, and nobody else on
// the network can. Set HOST=0.0.0.0 only if you really want LAN access.
const server = app.listen(PORT, HOST, err => {
  if (err) { console.error(err.message); process.exit(1); }
  console.log(`GetFlashed running at http://${HOST}:${PORT}`);
});

// Close the database cleanly so the WAL is checkpointed into data.db.
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
