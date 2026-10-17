const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const Scheduler = require('./public/scheduler.js');
const Notes = require('./public/notes.js');
const { hashPassword, verifyPassword, needsRehash, passwordProblem, DUMMY_HASH } = require('./lib/passwords.js');
const { MIN_REVIEWS: MIN_OPTIMIZE_REVIEWS } = require('./lib/fsrs-optimizer.js');

// ── Config ────────────────────────────────────────────────────────────────────
// Secrets come from the environment (or .env, created by `npm run setup`), never
// from the database, so a copy of data/ on its own can't forge sessions or
// decrypt stored API keys.
try { process.loadEnvFile(path.join(__dirname, '.env')); }
catch (e) { if (e.code !== 'ENOENT') throw e; }

const HOST              = process.env.HOST || '127.0.0.1';
const PORT              = Number(process.env.PORT) || 3000;
const DATA_DIR          = path.resolve(__dirname, process.env.DATA_DIR || 'data');
const BACKUP_DIR        = process.env.BACKUP_DIR ? path.resolve(__dirname, process.env.BACKUP_DIR) : path.join(DATA_DIR, 'backups');
const BACKUP_KEEP       = Number.isFinite(parseInt(process.env.BACKUP_KEEP, 10)) ? parseInt(process.env.BACKUP_KEEP, 10) : 14;
const SESSION_SECRET    = process.env.SESSION_SECRET || '';
const DATA_KEY_HEX      = process.env.DATA_KEY || '';
const ALLOW_SIGNUP      = process.env.ALLOW_SIGNUP;   // 'true' | 'false' | unset = first account only
const ANTHROPIC_MODEL   = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5';
const OPENAI_MODEL      = process.env.OPENAI_MODEL    || 'gpt-4o-mini';
const ANTHROPIC_API_URL = (process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
const OPENAI_API_URL    = (process.env.OPENAI_API_URL    || 'https://api.openai.com').replace(/\/+$/, '');
const MEDIA_QUOTA_MB    = Number.isFinite(parseFloat(process.env.MEDIA_QUOTA_MB)) ? parseFloat(process.env.MEDIA_QUOTA_MB) : 200;
const AI_TIMEOUT_MS     = 90 * 1000;
const DAY_MS            = 86400000;
const MINUTE_MS         = 60 * 1000;
const SERVER_TZ         = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

if (SESSION_SECRET.length < 32 || !/^[0-9a-f]{64}$/i.test(DATA_KEY_HEX)) {
  console.error('SESSION_SECRET and DATA_KEY are missing or invalid. Run `npm run setup` to create .env.');
  process.exit(1);
}
const ENC_KEY = Buffer.from(DATA_KEY_HEX, 'hex');

// Upper bounds on everything users can store, so nobody can fill the disk.
const LIMITS = {
  username:      32,
  deckName:      100,
  deckDesc:      1000,
  cardSide:      10000,
  clozes:        50,      // cards from one cloze note
  bulkCards:     2000,
  importCards:   10000,
  cardIds:       5000,
  queue:         500,
  newPerDay:     9999,
  examName:      200,
  examLocation:  200,
  examNotes:     2000,
  apiKey:        500,
  generateInput: 120000,
  searchQuery:   200,
  imageBytes:    5 * 1024 * 1024,
};

fs.mkdirSync(DATA_DIR, { recursive: true });
const app = express();
const db = new Database(path.join(DATA_DIR, 'data.db'));

db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');

// Case- and accent-insensitive text for search (SQLite's lower() only handles ASCII).
const fold = s => s == null ? null : String(s).normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
db.function('fold', { deterministic: true }, fold);

// ── Backups ───────────────────────────────────────────────────────────────────
// VACUUM INTO writes a complete, consistent copy (including anything still in the
// WAL) to a single file, even while the server is running.
const stamp = (d = new Date()) => {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
function backupDatabase(name) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, name);
  if (!fs.existsSync(file)) db.prepare('VACUUM INTO ?').run(file);
  return file;
}
// One backup per day while the server runs, keeping the newest BACKUP_KEEP (0 turns this off).
function dailyBackup() {
  if (BACKUP_KEEP <= 0 || !db.prepare('SELECT 1 FROM users LIMIT 1').get()) return;
  try {
    backupDatabase(`daily-${stamp()}.db`);
    const daily = fs.readdirSync(BACKUP_DIR).filter(f => /^daily-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().reverse();
    for (const old of daily.slice(BACKUP_KEEP)) fs.rmSync(path.join(BACKUP_DIR, old), { force: true });
  } catch (e) {
    console.error('Daily backup failed:', e.message);
  }
}

// ── Schema ────────────────────────────────────────────────────────────────────
// Numbered migrations; PRAGMA user_version records how many have run. Never edit
// one that has shipped: add a new one instead.
const MIGRATIONS = [
  // 1: the schema as of May 2026. Written to be safe on databases that already
  //    have some of it, since earlier versions changed the schema ad hoc.
  () => {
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
    const columns = table => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    const addColumns = (table, defs) => {
      const have = columns(table);
      for (const [name, def] of Object.entries(defs)) {
        if (!have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
      }
    };
    addColumns('cards', {
      ease:        'REAL    NOT NULL DEFAULT 2.5',
      interval:    'INTEGER NOT NULL DEFAULT 0',
      due:         'INTEGER NOT NULL DEFAULT 0',
      reviews:     'INTEGER NOT NULL DEFAULT 0',
      lapses:      'INTEGER NOT NULL DEFAULT 0',
      last_review: 'INTEGER',
    });
    addColumns('decks', { exam_id: 'TEXT' });
    addColumns('users', { api_key_enc: 'TEXT', api_provider: "TEXT NOT NULL DEFAULT 'anthropic'" });
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cards_due  ON cards(deck_id, due);
      CREATE INDEX IF NOT EXISTS idx_decks_exam ON decks(exam_id);
    `);
    // Usernames are unique regardless of case ("Alice" and "alice" are the same account).
    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE)`);
    } catch (e) {
      console.warn('Could not enforce case-insensitive usernames (existing names differ only by case):', e.message);
    }
  },

  // 2: learning steps, a review log that survives card deletion and supports undo
  //    and safe retries, exam unlinking, daily new-card limits, app-managed sessions.
  () => {
    db.exec(`
      ALTER TABLE cards ADD COLUMN state TEXT NOT NULL DEFAULT 'new';
      ALTER TABLE cards ADD COLUMN step  INTEGER NOT NULL DEFAULT 0;
      UPDATE cards SET state = 'review' WHERE reviews > 0 AND interval > 0;
      UPDATE cards SET state    = CASE WHEN lapses > 0 THEN 'relearning' ELSE 'learning' END,
                       interval = CASE WHEN lapses > 0 THEN 1 ELSE 0 END
        WHERE reviews > 0 AND interval = 0;
      CREATE INDEX idx_cards_deck_state_due ON cards(deck_id, state, due);

      CREATE TABLE reviews_v2 (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id       TEXT    REFERENCES cards(id) ON DELETE SET NULL,
        user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rating        INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
        kind          TEXT    NOT NULL CHECK (kind IN ('new', 'learning', 'review', 'relearning', 'practice')),
        prev_interval INTEGER NOT NULL,
        new_interval  INTEGER NOT NULL,
        ts            INTEGER NOT NULL,
        client_id     TEXT,
        prev_card     TEXT
      );
      INSERT INTO reviews_v2 (id, card_id, user_id, rating, kind, prev_interval, new_interval, ts)
        SELECT id, card_id, user_id, rating, CASE WHEN prev_interval = 0 THEN 'learning' ELSE 'review' END,
               prev_interval, new_interval, ts
        FROM reviews WHERE rating BETWEEN 1 AND 4;
      DROP TABLE reviews;
      ALTER TABLE reviews_v2 RENAME TO reviews;
      CREATE INDEX idx_reviews_user_ts ON reviews(user_id, ts);
      CREATE INDEX idx_reviews_card    ON reviews(card_id);
      CREATE UNIQUE INDEX idx_reviews_client ON reviews(user_id, client_id) WHERE client_id IS NOT NULL;

      UPDATE decks SET exam_id = NULL WHERE exam_id IS NOT NULL AND exam_id NOT IN (SELECT id FROM exams);
      CREATE TRIGGER exams_unlink_decks AFTER DELETE ON exams
        BEGIN UPDATE decks SET exam_id = NULL WHERE exam_id = OLD.id; END;

      ALTER TABLE users ADD COLUMN new_per_day INTEGER NOT NULL DEFAULT 20;

      DROP TABLE IF EXISTS sessions;
      CREATE TABLE auth_sessions (
        sid     TEXT    PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        data    TEXT    NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE INDEX idx_auth_sessions_user    ON auth_sessions(user_id);
      CREATE INDEX idx_auth_sessions_expires ON auth_sessions(expires);
    `);
  },

  // 3: FSRS memory state per card, each learner's target recall and fitted parameters,
  //    and how long each answer took.
  () => {
    db.exec(`
      ALTER TABLE cards   ADD COLUMN stability  REAL;
      ALTER TABLE cards   ADD COLUMN difficulty REAL;
      ALTER TABLE users   ADD COLUMN desired_retention REAL NOT NULL DEFAULT 0.9;
      ALTER TABLE users   ADD COLUMN fsrs_params TEXT;
      ALTER TABLE users   ADD COLUMN fsrs_optimized_at INTEGER;
      ALTER TABLE reviews ADD COLUMN duration_ms INTEGER;
    `);
    // Cards studied under the old scheduler: replay their answers, or estimate the memory
    // state from interval and ease when there's no history.
    const history = db.prepare("SELECT rating, ts FROM reviews WHERE card_id = ? AND kind != 'practice' ORDER BY ts");
    const update  = db.prepare('UPDATE cards SET stability = ?, difficulty = ? WHERE id = ?');
    for (const c of db.prepare("SELECT id, interval, ease FROM cards WHERE state != 'new'").all()) {
      const answers = history.all(c.id);
      const memory = answers.length ? Scheduler.replay(answers, SERVER_TZ) : {
        stability:  Math.max(c.interval, 0.5),
        difficulty: Math.min(10, Math.max(1, 11 - (c.ease - 1.3) / 2.2 * 9)),
      };
      if (memory) update.run(memory.stability, memory.difficulty, c.id);
    }
  },

  // 4: notes and card types. Cards sharing a note_id are siblings made from one note (its
  //    text and tags are copied to each); template and ord say which side each one asks.
  //    Plus suspending (left out of studying until unsuspended) and burying (until a time).
  () => {
    db.exec(`
      ALTER TABLE cards ADD COLUMN note_id      TEXT;
      ALTER TABLE cards ADD COLUMN template     TEXT    NOT NULL DEFAULT 'basic' CHECK (template IN ('basic', 'reverse', 'cloze'));
      ALTER TABLE cards ADD COLUMN ord          INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE cards ADD COLUMN tags         TEXT    NOT NULL DEFAULT '';
      ALTER TABLE cards ADD COLUMN suspended    INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE cards ADD COLUMN buried_until INTEGER NOT NULL DEFAULT 0;
      UPDATE cards SET note_id = id;
      CREATE UNIQUE INDEX idx_cards_note ON cards(note_id, ord);
    `);
  },

  // 5: sub-decks (deleting a deck deletes the decks inside it), and images pasted into
  //    cards, kept in the database so a backup holds everything.
  () => {
    db.exec(`
      ALTER TABLE decks ADD COLUMN parent_id TEXT REFERENCES decks(id) ON DELETE CASCADE;
      CREATE INDEX idx_decks_parent ON decks(parent_id);
      CREATE TABLE media (
        id         TEXT    PRIMARY KEY,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mime       TEXT    NOT NULL,
        size       INTEGER NOT NULL,
        sha256     TEXT    NOT NULL,
        data       BLOB    NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_media_user_hash ON media(user_id, sha256);
    `);
  },
];

// Older versions kept the session secret and the API-key encryption key in this
// database, which made the encryption useless against a leaked copy. Drop them,
// along with the API keys they protected (treat those keys as exposed and revoke
// them with the provider). Runs before migrating, so backups never contain them.
function removeLegacySecrets() {
  const hasTable = name => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (!hasTable('config')) return;
  const legacy = db.prepare("SELECT COUNT(*) AS n FROM config WHERE key IN ('session_secret', 'enc_key')").get().n;
  if (!legacy) return;
  const hasKeyColumn = hasTable('users') && db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'api_key_enc');
  const clearedKeys = db.transaction(() => {
    db.prepare("DELETE FROM config WHERE key IN ('session_secret', 'enc_key')").run();
    if (hasTable('sessions')) db.prepare('DELETE FROM sessions').run();
    return hasKeyColumn ? db.prepare('UPDATE users SET api_key_enc = NULL WHERE api_key_enc IS NOT NULL').run().changes : 0;
  })();
  console.warn('Removed legacy secrets from the database; everyone will need to sign in again.'
    + (clearedKeys ? ` Also removed ${clearedKeys} saved API key(s): revoke them with the provider and add new ones in Settings.` : ''));
}

function migrate() {
  const version = db.pragma('user_version', { simple: true });
  if (version >= MIGRATIONS.length) return;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get()) {
    const file = backupDatabase(`pre-migration-v${version}-${stamp()}-${Date.now()}.db`);
    console.log(`Upgrading the database; a copy of the old one is in ${file}`);
  }
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.pragma('foreign_keys = OFF');   // table rebuilds need this; it can't change inside a transaction
    try {
      db.transaction(() => {
        MIGRATIONS[v]();
        const broken = db.pragma('foreign_key_check');
        if (broken.length) throw new Error(`Migration ${v + 1} left ${broken.length} broken reference(s)`);
        db.pragma(`user_version = ${v + 1}`);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
}
removeLegacySecrets();
migrate();
dailyBackup();
setInterval(dailyBackup, 60 * MINUTE_MS).unref();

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

// ── Sessions ──────────────────────────────────────────────────────────────────
// Kept in auth_sessions with the user id alongside, so "sign out everywhere else"
// and account deletion can find a user's sessions.
class SessionStore extends session.Store {
  constructor() {
    super();
    this.getStmt     = db.prepare('SELECT data FROM auth_sessions WHERE sid = ? AND expires > ?');
    this.setStmt     = db.prepare(`
      INSERT INTO auth_sessions (sid, user_id, data, expires) VALUES (?, ?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET user_id = excluded.user_id, data = excluded.data, expires = excluded.expires`);
    this.touchStmt   = db.prepare('UPDATE auth_sessions SET expires = ? WHERE sid = ?');
    this.destroyStmt = db.prepare('DELETE FROM auth_sessions WHERE sid = ?');
    this.othersStmt  = db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND sid != ?');
    this.purgeStmt   = db.prepare('DELETE FROM auth_sessions WHERE expires <= ?');
    setInterval(() => this.purgeStmt.run(Date.now()), 15 * MINUTE_MS).unref();
  }
  static expiry(sess) {
    const e = sess?.cookie?.expires;
    return e ? new Date(e).getTime() : Date.now() + 14 * DAY_MS;
  }
  run(cb, fn) {
    let result;
    try { result = fn(); } catch (e) { return cb?.(e); }
    cb?.(null, result);
  }
  get(sid, cb)         { this.run(cb, () => { const row = this.getStmt.get(sid, Date.now()); return row ? JSON.parse(row.data) : null; }); }
  set(sid, sess, cb)   { this.run(cb, () => { this.setStmt.run(sid, sess.userId ?? null, JSON.stringify(sess), SessionStore.expiry(sess)); }); }
  touch(sid, sess, cb) { this.run(cb, () => { this.touchStmt.run(SessionStore.expiry(sess), sid); }); }
  destroy(sid, cb)     { this.run(cb, () => { this.destroyStmt.run(sid); }); }
  destroyOthers(userId, keepSid) { return this.othersStmt.run(userId, keepSid).changes; }
}
const sessionStore = new SessionStore();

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
app.use('/api/decks/import',         express.json({ limit: '8mb' }));
app.use('/api/decks/:id/generate',   express.json({ limit: '1mb' }));
app.use('/api/decks/:id/cards/bulk', express.json({ limit: '2mb' }));
app.use(express.json({ limit: '100kb' }));

const SESSION_COOKIE = 'gf.sid';
app.use(session({
  name: SESSION_COOKIE,
  store: sessionStore,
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

// The browser sends its IANA time zone, so "today", streaks and due dates follow
// the learner's clock rather than the server's.
function timeZone(req, res, next) {
  const tz = req.get('x-timezone');
  req.tz = tz && tz.length <= 64 && Scheduler.isValidTimeZone(tz) ? tz : SERVER_TZ;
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
const passwordLimiter     = limiter(15 * 60 * 1000, 10, 'Too many password attempts. Try again in 15 minutes.', {
  skipSuccessfulRequests: true,
  keyGenerator: req => 'user:' + req.session.userId,
});
const generateLimiter     = limiter(60 * 60 * 1000, 30, 'AI generation limit reached. Try again in an hour.', {
  keyGenerator: req => 'user:' + req.session.userId,
});

app.use('/api', sameOriginOnly, apiLimiter, timeZone);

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

// A list of tags as text ("a b c") or an array; wrong types are rejected.
function tagsField(value, label) {
  if (value == null || value === '') return [];
  if (typeof value === 'string' ? value.length > 2000 : !(Array.isArray(value) && value.length <= 200 && value.every(t => typeof t === 'string'))) {
    fail(400, `${label} tags are invalid`);
  }
  return Notes.parseTags(value);
}

// { template, front, back, tags } from a request, with `problem` saying why it can't be
// saved (an empty side, a cloze note without clozes), or null.
function noteInput(body, label = 'Card') {
  if (!body || typeof body !== 'object') fail(400, `${label} is invalid`);
  const template = body.template ?? 'basic';
  if (!Notes.TEMPLATES.includes(template)) fail(400, `${label}: unknown card type`);
  const note = {
    template,
    front: textField(body.front, `${label} front`, { max: LIMITS.cardSide, required: false }),
    back:  textField(body.back,  `${label} back`,  { max: LIMITS.cardSide, required: false }),
    tags:  tagsField(body.tags, label),
  };
  note.problem = Notes.problem(template, note.front, note.back);
  if (!note.problem && Notes.ordsFor(template, note.front).length > LIMITS.clozes) fail(400, `${label}: too many clozes (max ${LIMITS.clozes})`);
  return note;
}
const requireValidNote = note => { if (note.problem) fail(400, note.problem); return note; };

// [{front, back, template?, tags?}] → validated notes; ones with an empty side are skipped
// (the client reports "added n of m"), wrong types are rejected.
function noteList(items, max) {
  if (!Array.isArray(items)) fail(400, 'Cards must be a list');
  if (items.length > max) fail(400, `Too many cards in one request (max ${max.toLocaleString('en')})`);
  return items.map((c, i) => noteInput(c, `Card ${i + 1}`)).filter(n => !n.problem);
}

// A list of card ids for bulk actions.
function idList(ids) {
  if (!Array.isArray(ids) || ids.length === 0) fail(400, 'No cards selected');
  if (ids.length > LIMITS.cardIds) fail(400, `Too many cards selected (max ${LIMITS.cardIds})`);
  if (!ids.every(id => typeof id === 'string' && id.length <= 64)) fail(400, 'Invalid card id');
  return JSON.stringify(ids);
}

function checkNewPassword(password) {
  const problem = passwordProblem(password);
  if (problem) fail(400, problem);
}

// ── Mappers ───────────────────────────────────────────────────────────────────
const newPerDay = userId => db.prepare('SELECT new_per_day FROM users WHERE id = ?').get(userId)?.new_per_day ?? 20;

// ── Deck tree ─────────────────────────────────────────────────────────────────
// A deck and every deck inside it, at any depth.
function subtree(userId, deckId) {
  return db.prepare(`WITH RECURSIVE sub(id, depth) AS (
      SELECT id, 0 FROM decks WHERE id = ? AND user_id = ?
      UNION ALL SELECT d.id, sub.depth + 1 FROM decks d JOIN sub ON d.parent_id = sub.id WHERE sub.depth < 100)
    SELECT id FROM sub`).all(deckId, userId).map(r => r.id);
}

// The exam a deck is studying for: its own, or else its nearest parent's (sub-decks inherit it).
function deckExam(deckId) {
  return db.prepare(`WITH RECURSIVE up(id, parent_id, exam_id, depth) AS (
      SELECT id, parent_id, exam_id, 0 FROM decks WHERE id = ?
      UNION ALL SELECT d.id, d.parent_id, d.exam_id, up.depth + 1 FROM decks d JOIN up ON d.id = up.parent_id WHERE up.depth < 100)
    SELECT e.* FROM up JOIN exams e ON e.id = up.exam_id ORDER BY up.depth LIMIT 1`).get(deckId) ?? null;
}
// The same for all of a user's decks at once: Map deck id → exam row or null.
function deckExams(userId) {
  const decks = new Map(db.prepare('SELECT id, parent_id, exam_id FROM decks WHERE user_id = ?').all(userId).map(d => [d.id, d]));
  const exams = new Map(db.prepare('SELECT * FROM exams WHERE user_id = ?').all(userId).map(e => [e.id, e]));
  const out = new Map();
  for (const d of decks.values()) {
    let at = d;
    for (let depth = 0; at && !at.exam_id && depth < 100; depth++) at = decks.get(at.parent_id);
    out.set(d.id, (at?.exam_id && exams.get(at.exam_id)) || null);
  }
  return out;
}

// Reviews in a deck studying for an upcoming exam are brought forward so they land no later
// than the day before it. Returns the start of that day, or null.
function examDueBy(deckId, tz) {
  const exam = deckExam(deckId);
  return exam && exam.exam_at > Date.now() ? Scheduler.addStudyDays(exam.exam_at, -1, tz) : null;
}

// The deck a deck may go inside: one of the user's own, and not the deck itself or one inside it.
function resolveParentId(userId, parentId, deckId = null) {
  if (parentId == null || parentId === '') return null;
  if (typeof parentId !== 'string' || !ownedDeck(parentId, userId)) fail(404, 'Parent deck not found');
  if (deckId && subtree(userId, deckId).includes(parentId)) fail(400, 'A deck can’t go inside itself or one of its own sub-decks');
  return parentId;
}

// The learner's scheduling preferences: FSRS parameters (null = defaults) and target recall.
function schedulingPrefs(userId) {
  const u = db.prepare('SELECT fsrs_params, desired_retention FROM users WHERE id = ?').get(userId);
  let params = null;
  try { params = u?.fsrs_params ? JSON.parse(u.fsrs_params) : null; } catch {}
  return { params, retention: u?.desired_retention ?? Scheduler.CONFIG.defaultRetention };
}

// Enough new cards a day to have started every one before the deck's exam: the cards that
// were still new at the start of today, spread over the study days left before exam day.
function examPace(d, now, tz) {
  if (!d.exam_at || d.exam_at <= now) return null;
  const left = (d.new_total ?? 0) + (d.new_today ?? 0);
  if (!left) return null;
  const days = Math.max(1, Scheduler.studyDaysBetween(now, d.exam_at, tz));
  return { perDay: Math.ceil(left / days), days, examId: d.effective_exam_id ?? d.exam_id, examAt: d.exam_at };
}

// d is a decks row, optionally with the counts that deckSummaries() selects. A deck with an
// exam coming up learns at least enough new cards a day to be ready for it.
const mapDeck = (d, limit = 0, now = null, tz = null) => {
  const pace = now == null ? null : examPace(d, now, tz);
  const newLimit = Math.max(limit, pace?.perDay ?? 0);
  const newCount = Math.max(0, Math.min(d.new_ready ?? 0, newLimit - (d.new_today ?? 0)));
  return {
    id:            d.id,
    name:          d.name,
    description:   d.description,
    createdAt:     d.created_at,
    lastStudied:   d.last_studied ?? null,
    parentId:      d.parent_id ?? null,
    examId:        d.exam_id ?? null,             // the deck's own exam
    effectiveExamId: d.effective_exam_id ?? d.exam_id ?? null,   // its own, or inherited from a parent
    cardCount:     d.card_count ?? 0,
    suspendedCount: d.suspended_count ?? 0,
    newCount,                                  // new cards available to learn today
    newLimit,                                  // today's new-card limit for this deck
    newTotal:      d.new_total ?? 0,
    learningCount: d.learning_due ?? 0,
    reviewCount:   d.review_due ?? 0,
    dueCount:      (d.learning_due ?? 0) + (d.review_due ?? 0),
    examPace:      pace,                       // { perDay, days, examId, examAt } or null
  };
};

// Which cards can be studied now (in SQL, for a card `c`; needs @now and @dayStart):
//   - not suspended or buried;
//   - siblings (cards of the same note) are never studied on the same day: once one has
//     been answered today, the others wait until tomorrow;
//   - a new card waits while a sibling is due, and only one new card per note is offered.
const AVAILABLE = 'c.suspended = 0 AND c.buried_until <= @now';
const SIBLING_STUDIED_TODAY = `EXISTS (SELECT 1 FROM cards s JOIN reviews r ON r.card_id = s.id
  WHERE s.note_id = c.note_id AND s.id != c.id AND r.kind != 'practice' AND r.ts >= @dayStart)`;
const SIBLING_DUE = `EXISTS (SELECT 1 FROM cards s WHERE s.note_id = c.note_id AND s.id != c.id
  AND s.state != 'new' AND s.due <= @now AND s.suspended = 0 AND s.buried_until <= @now)`;
const FIRST_NEW_OF_NOTE = `c.ord = (SELECT MIN(s.ord) FROM cards s WHERE s.note_id = c.note_id
  AND s.state = 'new' AND s.suspended = 0 AND s.buried_until <= @now)`;
const REVIEW_READY = `c.state = 'review' AND c.due <= @now AND ${AVAILABLE} AND NOT ${SIBLING_STUDIED_TODAY}`;
const NEW_READY = `c.state = 'new' AND ${AVAILABLE} AND ${FIRST_NEW_OF_NOTE} AND NOT ${SIBLING_STUDIED_TODAY} AND NOT ${SIBLING_DUE}`;

// Decks (all of the user's, or those in `deckIds`) with their own card counts as of `now`
// in the learner's time zone. Counts don't include sub-decks; the browser adds those up.
function deckSummaries(userId, now, tz, deckIds = null) {
  const params = { userId, now, dayStart: Scheduler.studyDayStart(now, tz), deckIds: JSON.stringify(deckIds ?? []) };
  const rows = db.prepare(`
    SELECT d.*,
      (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id) AS card_count,
      (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND c.suspended = 1) AS suspended_count,
      (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND c.state = 'new' AND c.suspended = 0) AS new_total,
      (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND ${NEW_READY}) AS new_ready,
      (SELECT COUNT(*) FROM cards c WHERE c.deck_id = d.id AND c.state IN ('learning', 'relearning') AND c.due <= @now AND ${AVAILABLE}) AS learning_due,
      (SELECT COUNT(DISTINCT c.note_id) FROM cards c WHERE c.deck_id = d.id AND ${REVIEW_READY}) AS review_due,
      (SELECT COUNT(DISTINCT r.card_id) FROM reviews r JOIN cards c ON c.id = r.card_id
         WHERE c.deck_id = d.id AND r.kind = 'new' AND r.ts >= @dayStart) AS new_today
    FROM decks d
    WHERE d.user_id = @userId ${deckIds ? 'AND d.id IN (SELECT value FROM json_each(@deckIds))' : ''}
    ORDER BY d.created_at DESC
  `).all(params);
  const limit = newPerDay(userId);
  const exams = deckExams(userId);
  return rows.map(d => {
    const exam = exams.get(d.id);
    return mapDeck({ ...d, effective_exam_id: exam?.id ?? null, exam_at: exam?.exam_at ?? null }, limit, now, tz);
  });
}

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
  noteId:     c.note_id ?? c.id,
  template:   c.template ?? 'basic',
  ord:        c.ord ?? 0,
  front:      c.front,
  back:       c.back,
  tags:       Notes.tagList(c.tags),
  suspended:  !!c.suspended,
  buriedUntil: c.buried_until || null,
  createdAt:  c.created_at,
  state:      c.state ?? 'new',
  step:       c.step ?? 0,
  ease:       c.ease ?? 2.5,
  stability:  c.stability ?? null,
  difficulty: c.difficulty ?? null,
  interval:   c.interval ?? 0,
  due:        c.due ?? 0,
  reviews:    c.reviews ?? 0,
  lapses:     c.lapses ?? 0,
  lastReview: c.last_review ?? null,
});

const ownedCard = (cardId, userId) => db.prepare(`
  SELECT c.* FROM cards c JOIN decks d ON d.id = c.deck_id WHERE c.id = ? AND d.user_id = ?
`).get(cardId, userId);
const ownedDeck = (deckId, userId) =>
  db.prepare('SELECT id, name FROM decks WHERE id = ? AND user_id = ?').get(deckId, userId);

// ── Notes ─────────────────────────────────────────────────────────────────────
// A note's cards, in ord order, if the note is the user's.
const noteCards = (noteId, userId) => db.prepare(`
  SELECT c.* FROM cards c JOIN decks d ON d.id = c.deck_id WHERE c.note_id = ? AND d.user_id = ? ORDER BY c.ord
`).all(noteId, userId);

const insertCard = () => db.prepare(`INSERT INTO cards (id, deck_id, front, back, created_at, note_id, template, ord, tags)
  VALUES (@id, @deckId, @front, @back, @createdAt, @noteId, @template, @ord, @tags)`);

// Creates the cards for a validated note in a deck (call inside a transaction for several).
// Returns the new card ids.
function createNote(deckId, note, createdAt = Date.now(), stmt = insertCard()) {
  const noteId = uid();
  return Notes.ordsFor(note.template, note.front).map(ord => {
    const id = uid();
    stmt.run({ id, deckId, front: note.front, back: note.back, createdAt, noteId, template: note.template, ord, tags: Notes.tagString(note.tags) });
    return id;
  });
}
const cardsById = ids => {
  const rows = db.prepare('SELECT * FROM cards WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids));
  const byId = new Map(rows.map(r => [r.id, r]));
  return ids.map(id => byId.get(id)).filter(Boolean);
};

// Saves a note's text, type and tags to all its cards. Cards the note no longer needs (a
// removed cloze, reverse switched off) are deleted; ones it now needs are added. Each
// surviving card keeps its schedule.
function updateNote(noteId, userId, note) {
  const cards = noteCards(noteId, userId);
  if (!cards.length) fail(404, 'Card not found');
  const ords = Notes.ordsFor(note.template, note.front);
  const have = new Set(cards.map(c => c.ord));
  const first = cards[0];
  db.transaction(() => {
    const remove = db.prepare('DELETE FROM cards WHERE id = ?');
    for (const c of cards) if (!ords.includes(c.ord)) remove.run(c.id);
    db.prepare('UPDATE cards SET front = ?, back = ?, template = ?, tags = ? WHERE note_id = ?')
      .run(note.front, note.back, note.template, Notes.tagString(note.tags), noteId);
    const stmt = insertCard();
    for (const ord of ords) {
      if (!have.has(ord)) {
        stmt.run({ id: uid(), deckId: first.deck_id, front: note.front, back: note.back, createdAt: first.created_at,
          noteId, template: note.template, ord, tags: Notes.tagString(note.tags) });
      }
    }
  })();
  return noteCards(noteId, userId);
}

// ── Auth ──────────────────────────────────────────────────────────────────────
// By default only the first account can be created; after that sign-up is closed
// unless ALLOW_SIGNUP=true.
function signupOpen() {
  if (ALLOW_SIGNUP === 'true')  return true;
  if (ALLOW_SIGNUP === 'false') return false;
  return !db.prepare('SELECT 1 FROM users LIMIT 1').get();
}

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
function endSession(req, res) {
  return new Promise((resolve, reject) => {
    req.session.destroy(err => {
      if (err) return reject(err);
      res.clearCookie(SESSION_COOKIE);
      resolve();
    });
  });
}

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/auth/config', (req, res) => {
  res.json({ signupOpen: signupOpen() });
});

app.post('/api/auth/register', registerLimiter, async (req, res) => {
  if (!signupOpen()) fail(403, 'Sign-ups are closed on this server');
  const { username: rawUsername, password } = req.body ?? {};
  const username = textField(rawUsername, 'Username', { max: LIMITS.username });
  if (!/^[a-z0-9_.-]{3,32}$/i.test(username)) fail(400, 'Username must be 3–32 letters, numbers, dots, dashes or underscores');
  checkNewPassword(password);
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
  if (needsRehash(user.password_hash)) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(password), user.id);
  }
  await startSession(req, user.id, user.username);
  res.json({ id: user.id, username: user.username });
});

app.post('/api/auth/logout', async (req, res) => {
  await endSession(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  res.json({ id: req.session.userId, username: req.session.username });
});

// ── Account ───────────────────────────────────────────────────────────────────
async function confirmPassword(userId, password) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) fail(401, 'Not authenticated');
  if (typeof password !== 'string' || !password || password.length > 1024 || !(await verifyPassword(password, user.password_hash))) {
    fail(400, 'Current password is incorrect');
  }
  return user;
}

app.post('/api/account/password', requireAuth, passwordLimiter, async (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  const user = await confirmPassword(req.session.userId, currentPassword);
  checkNewPassword(newPassword);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(newPassword), user.id);
  sessionStore.destroyOthers(user.id, req.sessionID);
  await startSession(req, user.id, user.username);
  res.json({ ok: true });
});

app.post('/api/account/sign-out-others', requireAuth, (req, res) => {
  res.json({ signedOut: sessionStore.destroyOthers(req.session.userId, req.sessionID) });
});

app.delete('/api/account', requireAuth, passwordLimiter, async (req, res) => {
  const user = await confirmPassword(req.session.userId, req.body?.password);
  db.prepare('DELETE FROM users WHERE id = ?').run(user.id);   // cascades to everything the user owns
  await endSession(req, res);
  res.json({ ok: true });
});

// ── Decks ─────────────────────────────────────────────────────────────────────
app.get('/api/decks', requireAuth, (req, res) => {
  res.json(deckSummaries(req.session.userId, Date.now(), req.tz));
});

// { name, description, examId?, parentId? }; parentId puts the new deck inside another.
app.post('/api/decks', requireAuth, (req, res) => {
  const body = req.body ?? {};
  const userId = req.session.userId;
  const name        = textField(body.name,        'Name',        { max: LIMITS.deckName });
  const description = textField(body.description, 'Description', { max: LIMITS.deckDesc, required: false });
  const parentId = resolveParentId(userId, body.parentId);
  const id = uid(); const now = Date.now();
  const linkedExam = resolveExamId(userId, body.examId);
  db.prepare('INSERT INTO decks (id, user_id, name, description, created_at, exam_id, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, name, description, now, linkedExam, parentId);
  res.json(deckSummaries(userId, now, req.tz, [id])[0]);
});

// A whole deck in one transaction, so a failed import never leaves an empty deck behind.
app.post('/api/decks/import', requireAuth, (req, res) => {
  const body = req.body ?? {};
  const userId = req.session.userId;
  const name        = textField(body.name,        'Name',        { max: LIMITS.deckName });
  const description = textField(body.description, 'Description', { max: LIMITS.deckDesc, required: false });
  const parentId = resolveParentId(userId, body.parentId);
  const notes = noteList(body.cards ?? [], LIMITS.importCards);
  const id = uid(); const now = Date.now();
  db.transaction(() => {
    db.prepare('INSERT INTO decks (id, user_id, name, description, created_at, parent_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, userId, name, description, now, parentId);
    const stmt = insertCard();
    for (const n of notes) createNote(id, n, now, stmt);
  })();
  res.json({ deck: deckSummaries(userId, Date.now(), req.tz, [id])[0], created: notes.length });
});

// { name, description, examId, parentId? }: parentId moves the deck (null = top level); left
// out, the deck stays where it is.
app.put('/api/decks/:id', requireAuth, (req, res) => {
  const body = req.body ?? {};
  const userId = req.session.userId;
  if (!ownedDeck(req.params.id, userId)) fail(404, 'Deck not found');
  const name        = textField(body.name,        'Name',        { max: LIMITS.deckName });
  const description = textField(body.description, 'Description', { max: LIMITS.deckDesc, required: false });
  const linkedExam = resolveExamId(userId, body.examId);
  db.prepare('UPDATE decks SET name = ?, description = ?, exam_id = ? WHERE id = ? AND user_id = ?')
    .run(name, description, linkedExam, req.params.id, userId);
  if (body.parentId !== undefined) {
    db.prepare('UPDATE decks SET parent_id = ? WHERE id = ?').run(resolveParentId(userId, body.parentId, req.params.id), req.params.id);
  }
  res.json({ ok: true, examId: linkedExam });
});

// Deletes the deck and every deck inside it.
app.delete('/api/decks/:id', requireAuth, (req, res) => {
  const r = db.prepare('DELETE FROM decks WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  if (r.changes === 0) return res.status(404).json({ error: 'Deck not found' });
  res.json({ ok: true });
});

// ── Cards ─────────────────────────────────────────────────────────────────────
// A deck's cards; with ?subdecks=1, those of the decks inside it too.
app.get('/api/decks/:id/cards', requireAuth, (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'Deck not found' });
  const deckIds = req.query.subdecks === '1' ? subtree(req.session.userId, req.params.id) : [req.params.id];
  const cards = db.prepare(`SELECT * FROM cards WHERE deck_id IN (SELECT value FROM json_each(?))
    ORDER BY created_at ASC, rowid ASC`).all(JSON.stringify(deckIds));
  res.json(cards.map(mapCard));
});

// A basic card (front → back). New notes of any type go to POST /api/decks/:id/notes.
app.post('/api/decks/:id/cards', requireAuth, (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'Deck not found' });
  const body = req.body ?? {};
  const note = {
    template: 'basic',
    front: textField(body.front, 'Front', { max: LIMITS.cardSide }),
    back:  textField(body.back,  'Back',  { max: LIMITS.cardSide }),
    tags:  tagsField(body.tags, 'Card'),
  };
  const [id] = createNote(req.params.id, note);
  res.json(mapCard(cardsById([id])[0]));
});

// A note of any type: { template: 'basic' | 'reverse' | 'cloze', front, back, tags }.
app.post('/api/decks/:id/notes', requireAuth, (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'Deck not found' });
  const note = requireValidNote(noteInput(req.body));
  const cards = cardsById(db.transaction(() => createNote(req.params.id, note))());
  res.json({ noteId: cards[0].note_id, cards: cards.map(mapCard) });
});

app.put('/api/notes/:noteId', requireAuth, (req, res) => {
  const note = requireValidNote(noteInput(req.body));
  res.json({ cards: updateNote(req.params.noteId, req.session.userId, note).map(mapCard) });
});

app.post('/api/decks/:id/cards/bulk', requireAuth, (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'Deck not found' });
  const { cards } = req.body ?? {};
  if (!Array.isArray(cards) || cards.length === 0) return res.status(400).json({ error: 'No cards provided' });
  const notes = noteList(cards, LIMITS.bulkCards);
  const ids = db.transaction(() => {
    const stmt = insertCard();
    return notes.flatMap(n => createNote(req.params.id, n, Date.now(), stmt));
  })();
  res.json({ created: cardsById(ids).map(mapCard), notes: notes.length });
});

// Edits a card's note (all its cards), keeping its type and tags unless given.
app.put('/api/decks/:id/cards/:cardId', requireAuth, (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'Deck not found' });
  const card = db.prepare('SELECT * FROM cards WHERE id = ? AND deck_id = ?').get(req.params.cardId, req.params.id);
  if (!card) return res.status(404).json({ error: 'Card not found' });
  const body = req.body ?? {};
  const note = requireValidNote(noteInput({
    template: body.template ?? card.template, front: body.front, back: body.back, tags: body.tags ?? Notes.tagList(card.tags),
  }));
  res.json({ ok: true, cards: updateNote(card.note_id, req.session.userId, note).map(mapCard) });
});

app.delete('/api/decks/:id/cards/:cardId', requireAuth, (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'Deck not found' });
  db.prepare('DELETE FROM cards WHERE id = ? AND deck_id = ?').run(req.params.cardId, req.params.id);
  res.json({ ok: true });
});

// Bulk actions on selected cards. Only the user's own cards are ever affected.
const OWN_CARDS = `id IN (SELECT value FROM json_each(@ids))
  AND deck_id IN (SELECT id FROM decks WHERE user_id = @userId)`;

app.post('/api/cards/delete', requireAuth, (req, res) => {
  const ids = idList(req.body?.ids);
  const r = db.prepare(`DELETE FROM cards WHERE ${OWN_CARDS}`).run({ ids, userId: req.session.userId });
  res.json({ deleted: r.changes });
});

app.post('/api/cards/move', requireAuth, (req, res) => {
  const ids = idList(req.body?.ids);
  const target = typeof req.body?.deckId === 'string' && ownedDeck(req.body.deckId, req.session.userId);
  if (!target) fail(404, 'Deck not found');
  const r = db.prepare(`UPDATE cards SET deck_id = @deckId WHERE ${OWN_CARDS}`)
    .run({ ids, userId: req.session.userId, deckId: target.id });
  res.json({ moved: r.changes });
});

app.post('/api/cards/reset', requireAuth, (req, res) => {
  const ids = idList(req.body?.ids);
  const r = db.prepare(`
    UPDATE cards SET state = 'new', step = 0, ease = 2.5, interval = 0, due = 0, reviews = 0, lapses = 0, last_review = NULL,
      stability = NULL, difficulty = NULL
    WHERE ${OWN_CARDS}
  `).run({ ids, userId: req.session.userId });
  res.json({ reset: r.changes });
});

// Suspended cards are left out of studying until they're unsuspended.
app.post('/api/cards/suspend', requireAuth, (req, res) => {
  const ids = idList(req.body?.ids);
  if (typeof req.body?.suspended !== 'boolean') fail(400, 'Say whether to suspend or unsuspend');
  const r = db.prepare(`UPDATE cards SET suspended = @suspended WHERE ${OWN_CARDS}`)
    .run({ ids, userId: req.session.userId, suspended: req.body.suspended ? 1 : 0 });
  res.json({ changed: r.changes });
});

// Buried cards wait until the next study day.
app.post('/api/cards/bury', requireAuth, (req, res) => {
  const ids = idList(req.body?.ids);
  if (typeof req.body?.buried !== 'boolean') fail(400, 'Say whether to bury or unbury');
  const until = req.body.buried ? Scheduler.addStudyDays(Date.now(), 1, req.tz) : 0;
  const r = db.prepare(`UPDATE cards SET buried_until = @until WHERE ${OWN_CARDS}`).run({ ids, userId: req.session.userId, until });
  res.json({ changed: r.changes, buriedUntil: until || null });
});

// ── Images ────────────────────────────────────────────────────────────────────
// Pasted images live in the database (so backups hold them) and are only ever served to
// their owner. The type comes from the file's first bytes, not from what the browser says,
// and only formats browsers show as plain pictures are accepted (no SVG, which can hold script).
function imageType(buf) {
  const starts = (sig, at = 0) => buf.length >= at + sig.length && sig.every((b, i) => buf[at + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x47, 0x49, 0x46, 0x38]) && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return 'image/gif';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

// Stores an image for a user, or returns the one already stored with the same contents.
// Throws a 415 for other file types and a 413 past the size limit or the user's quota.
function storeImage(userId, buf) {
  const mime = imageType(buf);
  if (!mime) fail(415, 'Only PNG, JPEG, GIF and WebP images can be added');
  if (buf.length > LIMITS.imageBytes) fail(413, 'Images can be at most 5 MB');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const existing = db.prepare('SELECT id, mime, size FROM media WHERE user_id = ? AND sha256 = ?').get(userId, sha256);
  if (existing) return existing;
  const used = db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM media WHERE user_id = ?').get(userId).n;
  if (used + buf.length > MEDIA_QUOTA_MB * 1024 * 1024) fail(413, `Your images already use the ${MEDIA_QUOTA_MB} MB allowed. Remove some from cards; unused ones are deleted after a day.`);
  const id = uid();
  db.prepare('INSERT INTO media (id, user_id, mime, size, sha256, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, mime, buf.length, sha256, buf, Date.now());
  return { id, mime, size: buf.length };
}

app.post('/api/media', requireAuth, express.raw({ type: () => true, limit: LIMITS.imageBytes }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) fail(400, 'No image received');
  const image = storeImage(req.session.userId, req.body);
  res.json({ ...image, url: `/media/${image.id}` });
});

app.get('/media/:id', (req, res) => {
  if (!req.session.userId) return res.status(401).type('text/plain').send('Not signed in');
  const image = db.prepare('SELECT mime, data FROM media WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!image) return res.status(404).type('text/plain').send('Not found');
  res.set({
    'Content-Type': image.mime,
    'Cache-Control': 'private, max-age=31536000, immutable',   // an id always means the same image
    'Content-Security-Policy': "default-src 'none'",
    'Content-Disposition': 'inline',
  }).send(image.data);
});

// Deletes images no card uses any more. Ones added in the last day are kept, so an image
// pasted into a card that hasn't been saved yet isn't lost.
function cleanUpImages(now = Date.now()) {
  const r = db.prepare(`DELETE FROM media WHERE created_at < ? AND NOT EXISTS (
    SELECT 1 FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = media.user_id AND (instr(c.front, '/media/' || media.id) > 0 OR instr(c.back, '/media/' || media.id) > 0))`)
    .run(now - DAY_MS);
  if (r.changes) console.log(`Deleted ${r.changes} unused image(s)`);
}
cleanUpImages();
setInterval(cleanUpImages, DAY_MS).unref();

// ── Studying ──────────────────────────────────────────────────────────────────
// Keeps the first card of each note.
function onePerNote(cards, seen = new Set()) {
  return cards.filter(c => {
    const note = c.note_id ?? c.noteId ?? c.id;
    if (seen.has(note)) return false;
    seen.add(note);
    return true;
  });
}

// What to study now: learning cards (including ones due within the learn-ahead
// window), reviews due today, and new cards up to each deck's daily limit; at most one
// card per note. A deck's queue includes the decks inside it.
function studyQueue(userId, now, tz, deckId = null) {
  const deckIds = deckId ? subtree(userId, deckId) : null;
  const decks = deckSummaries(userId, now, tz, deckIds);
  const scope = { userId, now, dayStart: Scheduler.studyDayStart(now, tz), deckIds: JSON.stringify(deckIds ?? []) };
  const inScope = deckIds ? 'AND c.deck_id IN (SELECT value FROM json_each(@deckIds))' : '';
  const base = `SELECT c.*, d.name AS deck_name FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = @userId ${inScope}`;
  const learnAhead = now + Scheduler.CONFIG.learnAheadMinutes * MINUTE_MS;
  const learning = db.prepare(`${base} AND c.state IN ('learning', 'relearning') AND c.due <= @until AND ${AVAILABLE}
    ORDER BY c.due LIMIT ${LIMITS.queue}`).all({ ...scope, until: learnAhead });
  const seen = new Set(learning.map(c => c.note_id));
  const review = onePerNote(db.prepare(`${base} AND ${REVIEW_READY} ORDER BY c.due LIMIT ${LIMITS.queue}`).all(scope), seen);
  const newStmt = db.prepare(`SELECT c.*, d.name AS deck_name FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE c.deck_id = @deckId AND ${NEW_READY} ORDER BY c.created_at, c.rowid LIMIT @limit`);
  const fresh = onePerNote(decks.filter(d => d.newCount > 0).flatMap(d => newStmt.all({ ...scope, deckId: d.id, limit: d.newCount })), seen);

  const all = [...learning, ...review, ...fresh];
  const cards = all.slice(0, LIMITS.queue).map(c => ({ ...mapCard(c), deckName: c.deck_name }));
  const next = db.prepare(`SELECT MIN(c.due) AS due FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = @userId ${inScope} AND c.state != 'new' AND c.suspended = 0 AND c.due > @now`)
    .get(scope).due;
  return {
    cards,
    counts: { learning: learning.length, review: review.length, new: fresh.length },
    truncated: all.length > cards.length,
    nextDue: next ?? null,
  };
}

app.get('/api/study', requireAuth, (req, res) => {
  res.json(studyQueue(req.session.userId, Date.now(), req.tz));
});

app.get('/api/decks/:id/study', requireAuth, (req, res) => {
  if (!ownedDeck(req.params.id, req.session.userId)) return res.status(404).json({ error: 'Deck not found' });
  res.json(studyQueue(req.session.userId, Date.now(), req.tz, req.params.id));
});

// Record an answer. `practice` answers (cram, reverse, retry) are logged but leave the
// schedule alone. `clientId` makes retries safe: the same answer is never applied twice.
app.post('/api/cards/:id/review', requireAuth, (req, res) => {
  const { rating, practice = false, clientId = null, durationMs = null } = req.body ?? {};
  if (![1, 2, 3, 4].includes(rating)) return res.status(400).json({ error: 'Invalid rating (1-4)' });
  if (typeof practice !== 'boolean') fail(400, 'Invalid practice flag');
  if (clientId !== null && !(typeof clientId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(clientId))) fail(400, 'Invalid client id');
  if (durationMs !== null && !(Number.isInteger(durationMs) && durationMs >= 0)) fail(400, 'Invalid duration');
  // Time spent on one answer counts for at most a minute, so walking away doesn't skew stats.
  const duration = durationMs === null ? null : Math.min(durationMs, 60 * 1000);
  const userId = req.session.userId;
  if (clientId && db.prepare('SELECT 1 FROM reviews WHERE user_id = ? AND client_id = ?').get(userId, clientId)) {
    const card = ownedCard(req.params.id, userId);
    return res.json({ card: card ? mapCard(card) : null, duplicate: true });
  }
  const card = ownedCard(req.params.id, userId);
  if (!card) return res.status(404).json({ error: 'Card not found' });
  const now = Date.now();
  db.transaction(() => {
    if (practice) {
      db.prepare(`INSERT INTO reviews (card_id, user_id, rating, kind, prev_interval, new_interval, ts, client_id, duration_ms)
        VALUES (?, ?, ?, 'practice', ?, ?, ?, ?, ?)`).run(card.id, userId, rating, card.interval, card.interval, now, clientId, duration);
    } else {
      const { params, retention } = schedulingPrefs(userId);
      const next = Scheduler.schedule(mapCard(card), rating, now, { tz: req.tz, params, retention, dueBy: examDueBy(card.deck_id, req.tz) });
      const before = { state: card.state, step: card.step, ease: card.ease, interval: card.interval, due: card.due,
        reviews: card.reviews, lapses: card.lapses, last_review: card.last_review,
        stability: card.stability, difficulty: card.difficulty };
      db.prepare(`UPDATE cards SET state = ?, step = ?, interval = ?, due = ?, reviews = ?, lapses = ?, last_review = ?,
        stability = ?, difficulty = ? WHERE id = ?`)
        .run(next.state, next.step, next.interval, next.due, next.reviews, next.lapses, now, next.stability, next.difficulty, card.id);
      db.prepare(`INSERT INTO reviews (card_id, user_id, rating, kind, prev_interval, new_interval, ts, client_id, prev_card, duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(card.id, userId, rating, next.kind, card.interval, next.interval, now, clientId, JSON.stringify(before), duration);
    }
    db.prepare('UPDATE decks SET last_studied = ? WHERE id = ?').run(now, card.deck_id);
  })();
  res.json({ card: mapCard(ownedCard(card.id, userId)) });
});

// Undo an answer, restoring the card exactly as it was. Only a card's latest answer can be undone.
app.post('/api/reviews/:clientId/undo', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const review = db.prepare('SELECT * FROM reviews WHERE user_id = ? AND client_id = ?').get(userId, req.params.clientId);
  if (!review) return res.status(404).json({ error: 'Answer not found' });
  if (review.card_id) {
    const latest = db.prepare('SELECT MAX(id) AS id FROM reviews WHERE card_id = ?').get(review.card_id).id;
    if (latest !== review.id) fail(409, 'Only the most recent answer for a card can be undone');
  }
  db.transaction(() => {
    if (review.card_id && review.prev_card) {
      const p = JSON.parse(review.prev_card);
      db.prepare(`UPDATE cards SET state = ?, step = ?, ease = ?, interval = ?, due = ?, reviews = ?, lapses = ?, last_review = ?,
        stability = ?, difficulty = ? WHERE id = ?`)
        .run(p.state, p.step, p.ease, p.interval, p.due, p.reviews, p.lapses, p.last_review,
          p.stability ?? null, p.difficulty ?? null, review.card_id);
    }
    db.prepare('DELETE FROM reviews WHERE id = ?').run(review.id);
  })();
  const card = review.card_id && ownedCard(review.card_id, userId);
  res.json({ card: card ? mapCard(card) : null });
});

// ── Stats ─────────────────────────────────────────────────────────────────────
app.get('/api/stats', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const now = Date.now();
  const tz = req.tz;
  const dayStart = n => Scheduler.addStudyDays(now, n, tz);   // start of the study day n days from today

  const decks = deckSummaries(userId, now, tz);
  const sum = key => decks.reduce((n, d) => n + d[key], 0);

  // Answers per study day for the last 14 days (oldest first), for the sparkline.
  const starts = Array.from({ length: 15 }, (_, i) => dayStart(i - 13));
  const recent = db.prepare('SELECT ts, rating FROM reviews WHERE user_id = ? AND ts >= ?').all(userId, starts[0]);
  const sparkline = starts.slice(0, 14).map((start, i) => recent.filter(r => r.ts >= start && r.ts < starts[i + 1]).length);
  const reviewsToday = sparkline[13];

  // Accuracy: share of answers in the last 7 days that weren't "Again" (same rule as the results screen).
  const week = recent.filter(r => r.ts >= starts[7]);
  const accuracy = week.length ? Math.round(100 * week.filter(r => r.rating > 1).length / week.length) : null;

  // Streak: consecutive study days with at least one answer, counting back from today
  // (or from yesterday, if nothing has been studied yet today).
  const anyBetween = db.prepare('SELECT 1 FROM reviews WHERE user_id = ? AND ts >= ? AND ts < ? LIMIT 1');
  let streak = 0;
  for (let k = reviewsToday ? 0 : -1; streak < 3650 && anyBetween.get(userId, dayStart(k), dayStart(k + 1)); k--) streak++;

  const totalReviews = db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE user_id = ?').get(userId).n;
  res.json({
    totalCards:   sum('cardCount'),
    newCards:     sum('newTotal'),
    newToday:     sum('newCount'),
    learningNow:  sum('learningCount'),
    dueNow:       sum('dueCount'),
    reviewsToday, totalReviews, accuracy, streak, sparkline,
  });
});

// Everything the stats page shows, in the learner's time zone.
//   activity:  answers and minutes per study day, last 365 days (oldest first; days with none left out)
//   streak:    current and longest run of study days with at least one answer
//   retention: per week (last 12, oldest first), review answers and how many weren't "Again"
//   forecast:  reviews due on each of the next 30 days (today includes overdue ones)
//   buttons:   answers per button in the last 30 days, for new/learning cards and for reviews
//   time:      milliseconds spent answering today, in the last 7 and 30 days, and in all
//   decks:     per deck, its own cards by state, due today, and the last 30 days' reviews
//   forgotten: the 10 cards forgotten most often
app.get('/api/stats/detail', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const now = Date.now();
  const tz = req.tz;
  const today = Scheduler.studyDayStart(now, tz);
  const daysAgo = n => Scheduler.addStudyDays(now, -n, tz);

  // Every answer, oldest first, bucketed by study day as the day boundaries advance.
  const answers = db.prepare('SELECT ts, rating, kind, duration_ms FROM reviews WHERE user_id = ? ORDER BY ts').all(userId);
  const byDay = new Map();   // study-day start → { reviews, ms }
  let dayStart = answers.length ? Scheduler.studyDayStart(answers[0].ts, tz) : today;
  let next = Scheduler.addStudyDays(dayStart, 1, tz);
  for (const a of answers) {
    if (a.ts >= next) { dayStart = Scheduler.studyDayStart(a.ts, tz); next = Scheduler.addStudyDays(dayStart, 1, tz); }
    const d = byDay.get(dayStart) ?? { reviews: 0, ms: 0 };
    d.reviews++;
    d.ms += a.duration_ms ?? 0;
    byDay.set(dayStart, d);
  }

  // Streaks: consecutive study days. Today without answers yet doesn't break the current one.
  const days = [...byDay.keys()];
  let longest = 0, run = 0, prev = null;
  for (const d of days) {
    run = prev != null && Scheduler.studyDaysBetween(prev, d, tz) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }
  let current = 0;
  for (let k = byDay.has(today) ? 0 : 1; current < 3650 && byDay.has(daysAgo(k)); k++) current++;

  const yearAgo = daysAgo(364);
  const activity = days.filter(d => d >= yearAgo).map(d => ({ day: d, reviews: byDay.get(d).reviews, minutes: Math.round(byDay.get(d).ms / 60000) }));

  // Twelve weeks of seven study days, the last one ending today.
  const bounds = Array.from({ length: 13 }, (_, j) => daysAgo(7 * (12 - j) - 1));
  const retention = bounds.slice(0, 12).map((start, i) => {
    const inWeek = answers.filter(a => a.kind === 'review' && a.ts >= start && a.ts < bounds[i + 1]);
    return { start, reviews: inWeek.length, recalled: inWeek.filter(a => a.rating > 1).length };
  });

  const horizon = Scheduler.addStudyDays(now, 30, tz);
  const dues = db.prepare(`SELECT c.due FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND c.state != 'new' AND c.suspended = 0 AND c.due < ?`).all(userId, horizon).map(r => r.due);
  const forecast = Array.from({ length: 30 }, (_, i) => {
    const start = Scheduler.addStudyDays(now, i, tz), end = Scheduler.addStudyDays(now, i + 1, tz);
    return { day: start, due: dues.filter(t => (i === 0 || t >= start) && t < end).length };
  });

  const monthAgo = daysAgo(29);
  const recent = answers.filter(a => a.ts >= monthAgo && a.kind !== 'practice');
  const recentReviews = recent.filter(a => a.kind === 'review');
  const retention30 = { reviews: recentReviews.length, recalled: recentReviews.filter(a => a.rating > 1).length };
  const split = list => [1, 2, 3, 4].map(r => list.filter(a => a.rating === r).length);
  const buttons = { learning: split(recent.filter(a => a.kind !== 'review')), review: split(recent.filter(a => a.kind === 'review')) };

  const msSince = start => answers.reduce((n, a) => n + (a.ts >= start ? a.duration_ms ?? 0 : 0), 0);
  const time = { today: msSince(today), week: msSince(daysAgo(6)), month: msSince(monthAgo), total: msSince(0),
    studyDays30: days.filter(d => d >= monthAgo).length };

  const summaries = new Map(deckSummaries(userId, now, tz).map(d => [d.id, d]));
  const perDeck = new Map(db.prepare(`SELECT c.deck_id AS id,
      SUM(c.state = 'review' AND c.interval < 21) AS young, SUM(c.state = 'review' AND c.interval >= 21) AS mature
    FROM cards c JOIN decks d ON d.id = c.deck_id WHERE d.user_id = ? GROUP BY c.deck_id`).all(userId).map(r => [r.id, r]));
  const recentByDeck = new Map(db.prepare(`SELECT c.deck_id AS id, SUM(r.kind = 'review') AS reviews,
      SUM(r.kind = 'review' AND r.rating > 1) AS recalled, SUM(COALESCE(r.duration_ms, 0)) AS ms
    FROM reviews r JOIN cards c ON c.id = r.card_id WHERE r.user_id = ? AND r.ts >= ? GROUP BY c.deck_id`).all(userId, monthAgo).map(r => [r.id, r]));
  const decks = [...summaries.values()].map(d => ({
    id: d.id, parentId: d.parentId, name: d.name,
    cards: d.cardCount, new: d.newTotal, suspended: d.suspendedCount,
    young: perDeck.get(d.id)?.young ?? 0, mature: perDeck.get(d.id)?.mature ?? 0,
    dueToday: d.dueCount, reviews30: recentByDeck.get(d.id)?.reviews ?? 0, recalled30: recentByDeck.get(d.id)?.recalled ?? 0,
    minutes30: Math.round((recentByDeck.get(d.id)?.ms ?? 0) / 60000),
  }));

  const forgotten = db.prepare(`SELECT c.*, d.name AS deck_name FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND c.lapses > 0 ORDER BY c.lapses DESC, c.last_review DESC LIMIT 10`).all(userId)
    .map(c => ({ ...mapCard(c), deckName: c.deck_name }));

  res.json({ today, activity, streak: { current, longest }, retention, retention30, forecast, buttons, time, decks, forgotten,
    desiredRetention: schedulingPrefs(userId).retention });
});

// ── Search ────────────────────────────────────────────────────────────────────
app.get('/api/search', requireAuth, (req, res) => {
  const raw = typeof req.query.q === 'string' ? req.query.q : '';
  const q = fold(raw.trim()).slice(0, LIMITS.searchQuery);
  if (!q) return res.json({ decks: [], cards: [] });
  // Escape LIKE wildcards so "%" and "_" match themselves.
  const like = `%${q.replace(/[\\%_]/g, ch => '\\' + ch)}%`;
  const decks = db.prepare(`
    SELECT * FROM decks WHERE user_id = ? AND (fold(name) LIKE ? ESCAPE '\\' OR fold(description) LIKE ? ESCAPE '\\')
    ORDER BY created_at DESC LIMIT 10
  `).all(req.session.userId, like, like).map(d => mapDeck(d));
  // One result per note; tags match too.
  const cards = onePerNote(db.prepare(`
    SELECT c.*, d.name as deck_name FROM cards c
    JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND (fold(c.front) LIKE ? ESCAPE '\\' OR fold(c.back) LIKE ? ESCAPE '\\' OR fold(c.tags) LIKE ? ESCAPE '\\')
    ORDER BY c.last_review DESC NULLS LAST, c.created_at DESC LIMIT 90
  `).all(req.session.userId, like, like, like)).slice(0, 30).map(c => ({ ...mapCard(c), deckName: c.deck_name }));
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
  // The exams_unlink_decks trigger clears the link on any decks that pointed at it.
  const r = db.prepare('DELETE FROM exams WHERE id = ? AND user_id = ?').run(req.params.id, req.session.userId);
  if (r.changes === 0) return res.status(404).json({ error: 'Exam not found' });
  res.json({ ok: true });
});

// Exam prep: the studied cards for an exam that you're least likely to remember when it
// starts, weakest first. Opens a week before the exam.
const PREP_DAYS = 7;
app.get('/api/exams/:id/prep', requireAuth, (req, res) => {
  const userId = req.session.userId;
  const exam = db.prepare('SELECT * FROM exams WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (!exam) fail(404, 'Exam not found');
  const now = Date.now();
  if (exam.exam_at <= now) fail(409, 'This exam has already started');
  if (exam.exam_at - now > PREP_DAYS * DAY_MS) fail(409, `Exam prep opens ${PREP_DAYS} days before the exam`);
  const limit = Math.max(1, Math.min(LIMITS.queue, parseInt(req.query.limit, 10) || 50));
  // Decks studying for this exam, including sub-decks that inherit it.
  const deckIds = [...deckExams(userId)].filter(([, e]) => e?.id === exam.id).map(([id]) => id);
  const rows = db.prepare(`SELECT c.*, d.name AS deck_name FROM cards c JOIN decks d ON d.id = c.deck_id
    WHERE d.user_id = ? AND c.deck_id IN (SELECT value FROM json_each(?)) AND c.suspended = 0`).all(userId, JSON.stringify(deckIds));
  const studied = rows.filter(c => c.state !== 'new').map(c => {
    const card = { ...mapCard(c), deckName: c.deck_name };
    return { ...card, recallAtExam: Scheduler.retrievability(card, exam.exam_at) ?? 0 };
  });
  studied.sort((a, b) => a.recallAtExam - b.recallAtExam);
  res.json({ exam: mapExam(exam), cards: studied.slice(0, limit), studied: studied.length, unstudied: rows.length - studied.length });
});

// ── Settings ──────────────────────────────────────────────────────────────────
function settingsFor(userId) {
  const u = db.prepare('SELECT api_key_enc, api_provider, new_per_day, desired_retention, fsrs_params, fsrs_optimized_at FROM users WHERE id = ?').get(userId);
  const { params } = schedulingPrefs(userId);
  return {
    hasKey:           !!u?.api_key_enc,
    provider:         u?.api_provider || 'anthropic',
    newPerDay:        u?.new_per_day ?? 20,
    desiredRetention: u?.desired_retention ?? Scheduler.CONFIG.defaultRetention,
    fsrsParams:       params,                         // null = FSRS defaults
    fsrsOptimizedAt:  u?.fsrs_optimized_at ?? null,
    optimizableReviews: db.prepare(`SELECT COUNT(*) AS n FROM reviews WHERE user_id = ? AND kind IN ('review', 'relearning')`).get(userId).n,
    minOptimizeReviews: MIN_OPTIMIZE_REVIEWS,
  };
}

app.get('/api/settings', requireAuth, (req, res) => {
  res.json(settingsFor(req.session.userId));
});

// Any of: newPerDay, desiredRetention.
app.put('/api/settings', requireAuth, (req, res) => {
  const { newPerDay, desiredRetention } = req.body ?? {};
  const userId = req.session.userId;
  if (newPerDay === undefined && desiredRetention === undefined) fail(400, 'Nothing to change');
  if (newPerDay !== undefined && (!Number.isInteger(newPerDay) || newPerDay < 0 || newPerDay > LIMITS.newPerDay)) {
    fail(400, `New cards per day must be a whole number from 0 to ${LIMITS.newPerDay}`);
  }
  const { minRetention, maxRetention } = Scheduler.CONFIG;
  if (desiredRetention !== undefined && !(typeof desiredRetention === 'number' && desiredRetention >= minRetention && desiredRetention <= maxRetention)) {
    fail(400, `Target recall must be between ${minRetention * 100}% and ${maxRetention * 100}%`);
  }
  db.transaction(() => {
    if (newPerDay !== undefined)        db.prepare('UPDATE users SET new_per_day = ? WHERE id = ?').run(newPerDay, userId);
    if (desiredRetention !== undefined) db.prepare('UPDATE users SET desired_retention = ? WHERE id = ?').run(desiredRetention, userId);
  })();
  res.json(settingsFor(userId));
});

// ── Personal FSRS parameters ──────────────────────────────────────────────────
// Fitting runs in a worker thread and can take a while on a long history, so it's a
// background job: POST starts it, GET reports progress and the result.
const optimizeJobs = new Map();   // userId → { status: 'running' | 'done' | 'failed', result?, error? }
const optimizeLimiter = limiter(60 * 60 * 1000, 6, 'You can optimise a few times an hour at most.', {
  keyGenerator: req => 'user:' + req.session.userId,
});

// Each card's answers as { rating, days since the previous answer } (practice left out),
// and the card ids in the same order.
function answerHistories(userId, tz) {
  const rows = db.prepare(`SELECT card_id, rating, ts FROM reviews
    WHERE user_id = ? AND card_id IS NOT NULL AND kind != 'practice' ORDER BY card_id, ts`).all(userId);
  const byCard = new Map();
  for (const r of rows) {
    if (!byCard.has(r.card_id)) byCard.set(r.card_id, []);
    byCard.get(r.card_id).push(r);
  }
  const histories = [...byCard.values()].map(answers => answers.map((a, i) => ({
    rating: a.rating,
    days: i ? Scheduler.studyDaysBetween(answers[i - 1].ts, a.ts, tz) : 0,
  })));
  return { histories, keys: [...byCard.keys()] };
}

// Recomputes every card's memory state from its history with the learner's current parameters.
function recomputeMemory(userId, tz) {
  const { params } = schedulingPrefs(userId);
  const history = db.prepare("SELECT rating, ts FROM reviews WHERE card_id = ? AND kind != 'practice' ORDER BY ts");
  const update  = db.prepare('UPDATE cards SET stability = ?, difficulty = ? WHERE id = ?');
  const cards = db.prepare(`SELECT c.id FROM cards c JOIN decks d ON d.id = c.deck_id WHERE d.user_id = ? AND c.state != 'new'`).all(userId);
  db.transaction(() => {
    for (const { id } of cards) {
      const answers = history.all(id);
      const memory = answers.length ? Scheduler.replay(answers, tz, params || undefined) : null;
      if (memory) update.run(memory.stability, memory.difficulty, id);
    }
  })();
}

app.post('/api/settings/optimize', requireAuth, optimizeLimiter, (req, res) => {
  const userId = req.session.userId;
  if (optimizeJobs.get(userId)?.status === 'running') return res.status(202).json({ status: 'running' });
  const { histories, keys } = answerHistories(userId, req.tz);
  const worker = new Worker(path.join(__dirname, 'lib', 'fsrs-worker.js'), {
    workerData: { histories, options: { keys, iterations: histories.length > 20000 ? 200 : 400 } },
  });
  const tz = req.tz;
  optimizeJobs.set(userId, { status: 'running', startedAt: Date.now() });
  worker.once('message', result => {
    if (result.accepted) {
      db.prepare('UPDATE users SET fsrs_params = ?, fsrs_optimized_at = ? WHERE id = ?').run(JSON.stringify(result.params), Date.now(), userId);
      recomputeMemory(userId, tz);
    }
    optimizeJobs.set(userId, { status: 'done', result: { accepted: result.accepted, reviews: result.reviews, reason: result.reason ?? null,
      lossBefore: result.lossBefore ?? null, lossAfter: result.lossAfter ?? null } });
  });
  worker.once('error', e => {
    console.error('FSRS optimisation failed:', e);
    optimizeJobs.set(userId, { status: 'failed', error: 'Optimisation failed. Try again later.' });
  });
  res.status(202).json({ status: 'running' });
});

app.get('/api/settings/optimize', requireAuth, (req, res) => {
  res.json(optimizeJobs.get(req.session.userId) ?? { status: 'idle' });
});

// Back to the FSRS defaults.
app.delete('/api/settings/optimize', requireAuth, (req, res) => {
  const userId = req.session.userId;
  db.prepare('UPDATE users SET fsrs_params = NULL, fsrs_optimized_at = NULL WHERE id = ?').run(userId);
  recomputeMemory(userId, req.tz);
  optimizeJobs.delete(userId);
  res.json(settingsFor(userId));
});

// Ask the provider whether a key works before saving it. 'unknown' when it can't be reached.
async function checkApiKey(provider, key) {
  const [url, headers] = provider === 'openai'
    ? [`${OPENAI_API_URL}/v1/models`,    { authorization: `Bearer ${key}` }]
    : [`${ANTHROPIC_API_URL}/v1/models`, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }];
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(10 * 1000) });
    if (r.status === 401 || r.status === 403) return 'rejected';
    return r.ok ? 'ok' : 'unknown';
  } catch {
    return 'unknown';
  }
}

app.put('/api/settings/api-key', requireAuth, async (req, res) => {
  const { apiKey, provider } = req.body ?? {};
  const trimmed = textField(apiKey, 'API key', { max: LIMITS.apiKey });
  const prov = provider === 'openai' ? 'openai' : 'anthropic';
  const label = prov === 'openai' ? 'OpenAI' : 'Anthropic';
  if (prov === 'anthropic' && !trimmed.startsWith('sk-ant-')) {
    return res.status(400).json({ error: 'Anthropic keys start with "sk-ant-"' });
  }
  if (prov === 'openai' && !trimmed.startsWith('sk-')) {
    return res.status(400).json({ error: 'OpenAI keys start with "sk-"' });
  }
  const check = await checkApiKey(prov, trimmed);
  if (check === 'rejected') fail(400, `${label} didn't accept this key. Check it was copied in full.`);
  const enc = encryptSecret(trimmed);
  db.prepare('UPDATE users SET api_key_enc = ?, api_provider = ? WHERE id = ?')
    .run(enc, prov, req.session.userId);
  res.json({
    hasKey: true, provider: prov,
    ...(check === 'unknown' ? { warning: `Couldn't confirm the key with ${label} right now; it's saved anyway.` } : {}),
  });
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
  const deck = ownedDeck(req.params.id, req.session.userId);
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
      const resp = await fetch(`${ANTHROPIC_API_URL}/v1/messages`, {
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
      const resp = await fetch(`${OPENAI_API_URL}/v1/chat/completions`, {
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
