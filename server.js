const express = require('express');
const session = require('express-session');
const SqliteStore = require('better-sqlite3-session-store')(session);
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');

const app = express();
const db = new Database(path.join(__dirname, 'data.db'));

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

// Persistent session secret
let secret = db.prepare('SELECT value FROM config WHERE key = ?').get('session_secret')?.value;
if (!secret) {
  secret = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('session_secret', secret);
}

// Persistent encryption key for user API keys at rest
let encKeyHex = db.prepare('SELECT value FROM config WHERE key = ?').get('enc_key')?.value;
if (!encKeyHex) {
  encKeyHex = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('enc_key', encKeyHex);
}
const ENC_KEY = Buffer.from(encKeyHex, 'hex');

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

// Migration: BYOK columns on users
const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if (!userCols.includes('api_key_enc'))  db.exec(`ALTER TABLE users ADD COLUMN api_key_enc TEXT`);
if (!userCols.includes('api_provider')) db.exec(`ALTER TABLE users ADD COLUMN api_provider TEXT NOT NULL DEFAULT 'anthropic'`);

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  store: new SqliteStore({ client: db, expired: { clear: true, intervalMs: 15 * 60 * 1000 } }),
  secret,
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 30 * 24 * 60 * 60 * 1000 },
}));

const uid = () => crypto.randomBytes(8).toString('hex');
const DAY_MS = 86400000;

const requireAuth = (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated' });
  next();
};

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
  if (examId == null || examId === '') return null;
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
app.post('/api/auth/register', (req, res) => {
  const { username, password } = req.body ?? {};
  if (!username?.trim() || !password) return res.status(400).json({ error: 'Username and password required' });
  if (username.trim().length < 2)     return res.status(400).json({ error: 'Username must be at least 2 characters' });
  if (password.length < 6)            return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    const hash = bcrypt.hashSync(password, 10);
    const { lastInsertRowid } = db.prepare(
      'INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)'
    ).run(username.trim(), hash, Date.now());
    req.session.userId   = lastInsertRowid;
    req.session.username = username.trim();
    res.json({ id: lastInsertRowid, username: username.trim() });
  } catch (e) {
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'Username already taken' });
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body ?? {};
  if (!username?.trim() || !password) return res.status(400).json({ error: 'Username and password required' });
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
  if (!user || !bcrypt.compareSync(password, user.password_hash))
    return res.status(401).json({ error: 'Invalid username or password' });
  req.session.userId   = user.id;
  req.session.username = user.username;
  res.json({ id: user.id, username: user.username });
});

app.post('/api/auth/logout', (req, res) => { req.session.destroy(); res.json({ ok: true }); });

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
  const { name, description, examId } = req.body ?? {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const id = uid(); const now = Date.now();
  const linkedExam = resolveExamId(req.session.userId, examId);
  db.prepare('INSERT INTO decks (id, user_id, name, description, created_at, exam_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, req.session.userId, name.trim(), description?.trim() || '', now, linkedExam);
  res.json(mapDeck({ id, name: name.trim(), description: description?.trim() || '', created_at: now, last_studied: null, exam_id: linkedExam }, 0, 0));
});

app.put('/api/decks/:id', requireAuth, (req, res) => {
  const { name, description, examId } = req.body ?? {};
  if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
  const linkedExam = resolveExamId(req.session.userId, examId);
  const r = db.prepare('UPDATE decks SET name = ?, description = ?, exam_id = ? WHERE id = ? AND user_id = ?')
    .run(name.trim(), description?.trim() || '', linkedExam, req.params.id, req.session.userId);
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
  const { front, back } = req.body ?? {};
  if (!front?.trim() || !back?.trim()) return res.status(400).json({ error: 'Front and back required' });
  const id = uid(); const now = Date.now();
  db.prepare('INSERT INTO cards (id, deck_id, front, back, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, req.params.id, front.trim(), back.trim(), now);
  res.json(mapCard({ id, deck_id: req.params.id, front: front.trim(), back: back.trim(), created_at: now }));
});

app.post('/api/decks/:id/cards/bulk', requireAuth, (req, res) => {
  const deck = db.prepare('SELECT id FROM decks WHERE id = ? AND user_id = ?').get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });
  const { cards } = req.body ?? {};
  if (!Array.isArray(cards) || cards.length === 0) return res.status(400).json({ error: 'No cards provided' });
  const insert = db.prepare('INSERT INTO cards (id, deck_id, front, back, created_at) VALUES (?, ?, ?, ?, ?)');
  const created = [];
  const tx = db.transaction(() => {
    for (const c of cards) {
      const front = (c.front || '').trim();
      const back  = (c.back  || '').trim();
      if (!front || !back) continue;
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
  const { front, back } = req.body ?? {};
  if (!front?.trim() || !back?.trim()) return res.status(400).json({ error: 'Front and back required' });
  const r = db.prepare('UPDATE cards SET front = ?, back = ? WHERE id = ? AND deck_id = ?')
    .run(front.trim(), back.trim(), req.params.cardId, req.params.id);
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
  const q = (req.query.q || '').toString().trim().toLowerCase();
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
  if (!name?.trim()) return { error: 'Name required' };
  const ts = Number(examAt);
  if (!Number.isFinite(ts) || ts <= 0) return { error: 'Valid date and time required' };
  let dur = durationMin == null || durationMin === '' ? null : parseInt(durationMin, 10);
  if (dur != null && (!Number.isFinite(dur) || dur < 0 || dur > 24 * 60)) return { error: 'Invalid duration' };
  return {
    name:         name.trim(),
    location:     (location || '').trim(),
    notes:        (notes    || '').trim(),
    examAt:       ts,
    durationMin:  dur,
  };
}

app.post('/api/exams', requireAuth, (req, res) => {
  const v = validateExamInput(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const id = uid(); const now = Date.now();
  db.prepare(`
    INSERT INTO exams (id, user_id, name, location, notes, exam_at, duration_min, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.session.userId, v.name, v.location, v.notes, v.examAt, v.durationMin, now);
  res.json(mapExam({ id, name: v.name, location: v.location, notes: v.notes, exam_at: v.examAt, duration_min: v.durationMin, created_at: now }));
});

app.put('/api/exams/:id', requireAuth, (req, res) => {
  const v = validateExamInput(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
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
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) return res.status(400).json({ error: 'API key required' });
  const trimmed = apiKey.trim();
  if (trimmed.length > 500) return res.status(400).json({ error: 'API key too long' });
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

app.post('/api/decks/:id/generate', requireAuth, async (req, res) => {
  const deck = db.prepare('SELECT id, name FROM decks WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.session.userId);
  if (!deck) return res.status(404).json({ error: 'Deck not found' });

  const user = db.prepare('SELECT api_key_enc, api_provider FROM users WHERE id = ?').get(req.session.userId);
  if (!user?.api_key_enc) return res.status(400).json({ error: 'No API key. Add one in Settings.' });

  const { mode, input, count } = req.body ?? {};
  const text = (input || '').toString().trim();
  if (!text) return res.status(400).json({ error: 'Input required' });
  if (text.length > 120000) return res.status(400).json({ error: 'Input too long (120k char max). Try a shorter document.' });
  const n = Math.max(1, Math.min(40, parseInt(count, 10) || 15));
  const isTopic = mode === 'topic';

  let apiKey;
  try { apiKey = decryptSecret(user.api_key_enc); }
  catch { return res.status(500).json({ error: 'Could not read stored API key' }); }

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
          model: 'claude-haiku-4-5',
          max_tokens: 8192,
          messages: [{ role: 'user', content: prompt }],
        }),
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
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
        }),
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
    res.status(500).json({ error: e?.message || 'Generation failed' });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Recall running at http://localhost:${PORT}`));
