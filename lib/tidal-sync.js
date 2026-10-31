'use strict';
// Keeps decks in step with the subjects in Tidal, which Notes shares too. A subject is a
// top-level deck; decks inside it are topics that only GetFlashed knows about. Each round
// sends Tidal every deck (and the ones deleted since) and makes the changes it asks for.
// When a subject is deleted elsewhere, its deck goes only if it has no cards; otherwise
// it stays as an ordinary deck and Tidal stops tracking it.
//
// Exams and coursework follow, in a second round, because Tidal holds the master list and
// an exam's subject is a deck Tidal must already know. The newest updated_at wins; deletions
// wait in exam_tombstones until Tidal has answered.
//
// Off unless TIDAL_URL and TIDAL_SYNC_KEY are set. Only one account syncs: TIDAL_SYNC_USER,
// or the first account if that isn't set.

const EVERY_MS = 15_000;
const TOMBSTONE_KEEP_MS = 90 * 24 * 3600 * 1000;   // as long as Tidal keeps its own
const EXAM_KINDS = ['exam', 'coursework'];
const isColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);

function createTidalSync({
  db, url, key, user, nameMax = 100, everyMs = EVERY_MS, log = console,
  examLimits = { name: 200, location: 200, notes: 2000 },
}) {
  url = String(url || '').replace(/\/+$/, '');
  const enabled = Boolean(url && key);
  const deletedSinceLastRound = new Set();
  let timer = null;
  let due = Infinity;
  let running = null;
  let lastError = '';
  let lastRoundAt = 0;

  const ownerId = () => {
    const row = user
      ? db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(user)
      : db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
    return row?.id ?? null;
  };

  const isSyncedUser = userId => enabled && userId === ownerId();

  const snapshot = userId => db.prepare('SELECT id, name, color, parent_id, created_at, updated_at FROM decks WHERE user_id = ?')
    .all(userId)
    .map(r => ({ id: r.id, name: r.name, color: r.color ?? null, updatedAt: r.updated_at ?? r.created_at, topLevel: !r.parent_id }));

  function apply(userId, actions, before) {
    const now = Date.now();
    const seen = new Map(before.map(i => [i.id, i.updatedAt]));
    const valid = a => a && typeof a.id === 'string' && a.id.length <= 100 && typeof a.name === 'string' && a.name.trim();
    const name = a => a.name.trim().slice(0, nameMax);
    const color = a => (isColor(a.color) ? a.color.toLowerCase() : null);
    db.transaction(() => {
      for (const a of actions.create ?? []) {
        if (!valid(a) || db.prepare('SELECT 1 FROM decks WHERE id = ?').get(a.id)) continue;
        db.prepare(`INSERT INTO decks (id, user_id, name, description, created_at, color, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)`)
          .run(a.id, userId, name(a), now, color(a), Number(a.updatedAt) || now);
      }
      for (const a of actions.update ?? []) {
        if (!valid(a) || !seen.has(a.id)) continue;
        // Skipped if the deck was edited since the snapshot; the next round sorts it out.
        db.prepare(`UPDATE decks SET name = ?, color = ?, updated_at = ?
          WHERE id = ? AND user_id = ? AND COALESCE(updated_at, created_at) = ?`)
          .run(name(a), color(a), Number(a.updatedAt) || now, a.id, userId, seen.get(a.id));
      }
      for (const a of actions.remove ?? []) {
        if (!a || typeof a.id !== 'string') continue;
        const ids = db.prepare(`WITH RECURSIVE sub(id, depth) AS (
            SELECT id, 0 FROM decks WHERE id = ? AND user_id = ?
            UNION ALL SELECT d.id, sub.depth + 1 FROM decks d JOIN sub ON d.parent_id = sub.id WHERE sub.depth < 100)
          SELECT id FROM sub`).all(a.id, userId).map(r => r.id);
        if (!ids.length) continue;
        const cards = db.prepare('SELECT COUNT(*) AS n FROM cards WHERE deck_id IN (SELECT value FROM json_each(?))').get(JSON.stringify(ids)).n;
        if (cards > 0) continue;   // kept: it still has cards
        db.prepare('DELETE FROM decks WHERE id = ? AND user_id = ?').run(a.id, userId);
        for (const id of ids) deletedSinceLastRound.add(id);
      }
    })();
  }

  async function round(userId) {
    const items = snapshot(userId);
    const deleted = [...deletedSinceLastRound];
    const res = await fetch(`${url}/internal/reconcile/flashcards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, deleted }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Tidal answered ${res.status}`);
    const { actions } = await res.json();
    for (const id of deleted) deletedSinceLastRound.delete(id);
    const count = (actions?.create?.length ?? 0) + (actions?.update?.length ?? 0) + (actions?.remove?.length ?? 0);
    if (count) apply(userId, actions, items);
    return count;
  }

  // ── Exams and coursework ──────────────────────────────────────────────────
  const examSnapshot = userId => db.prepare('SELECT * FROM exams WHERE user_id = ?').all(userId).map(e => ({
    id: e.id, kind: e.kind, name: e.name, subjectItemId: e.subject_deck_id ?? null, at: e.exam_at,
    location: e.location, notes: e.notes, durationMin: e.duration_min ?? null,
    createdAt: e.created_at, updatedAt: e.updated_at ?? e.created_at,
  }));

  // An exam from Tidal as the fields to store, or null if it can't be one (too long is refused, never cut).
  function examFields(a) {
    const ok = n => typeof n === 'number' && Number.isFinite(n) && n > 0;
    const text = (v, max) => (v == null ? '' : typeof v === 'string' && v.length <= max ? v : null);
    if (!a || typeof a.id !== 'string' || !a.id || a.id.length > 100 || !EXAM_KINDS.includes(a.kind)) return null;
    const name = typeof a.name === 'string' ? a.name.trim() : '';
    const location = a.kind === 'coursework' ? '' : text(a.location, examLimits.location);
    const notes = text(a.notes, examLimits.notes);
    const durationMin = a.kind === 'coursework' || a.durationMin == null ? null : a.durationMin;
    if (!name || name.length > examLimits.name || location === null || notes === null || !ok(a.at) || !ok(a.updatedAt)) return null;
    if (durationMin !== null && !(Number.isInteger(durationMin) && durationMin >= 0 && durationMin <= 24 * 60)) return null;
    return { id: a.id, kind: a.kind, name, location, notes, at: a.at, durationMin, updatedAt: a.updatedAt, createdAt: ok(a.createdAt) ? a.createdAt : a.updatedAt };
  }

  // Never touches decks.exam_id: a subject is for display, and a sync must not move card dates.
  function examApply(userId, actions, before, acknowledged) {
    const seen = new Map(before.map(i => [i.id, i.updatedAt]));
    const subjectFor = id => (typeof id === 'string' && db.prepare('SELECT 1 FROM decks WHERE id = ? AND user_id = ? AND parent_id IS NULL').get(id, userId) ? id : null);
    db.transaction(() => {
      for (const t of acknowledged) db.prepare('DELETE FROM exam_tombstones WHERE id = ? AND user_id = ? AND deleted_at = ?').run(t.id, userId, t.deleted_at);
      for (const a of actions.create ?? []) {
        const e = examFields(a);
        if (!e) continue;
        // An upsert, in case rounds overlap; a local copy that is newer is left for the next round.
        db.prepare(`INSERT INTO exams (id, user_id, kind, name, location, notes, exam_at, duration_min, created_at, updated_at, subject_deck_id)
          VALUES (@id, @userId, @kind, @name, @location, @notes, @at, @durationMin, @createdAt, @updatedAt, @subject)
          ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, location = excluded.location, notes = excluded.notes,
            duration_min = excluded.duration_min, subject_deck_id = excluded.subject_deck_id, updated_at = excluded.updated_at,
            reminded_at = CASE WHEN exams.exam_at = excluded.exam_at THEN exams.reminded_at END, exam_at = excluded.exam_at
          WHERE exams.user_id = excluded.user_id AND COALESCE(exams.updated_at, exams.created_at) <= excluded.updated_at`)
          .run({ ...e, userId, subject: subjectFor(a.subjectItemId) });
        db.prepare('DELETE FROM exam_tombstones WHERE id = ? AND user_id = ?').run(e.id, userId);
      }
      for (const a of actions.update ?? []) {
        const e = examFields(a);
        if (!e || !seen.has(e.id)) continue;
        // Skipped if the exam was edited since the snapshot; the next round sorts it out. The
        // given updatedAt is kept exactly, so both sides end up holding the same one.
        db.prepare(`UPDATE exams SET kind = ?, name = ?, location = ?, notes = ?, duration_min = ?, subject_deck_id = ?, updated_at = ?,
            reminded_at = CASE WHEN exam_at = ? THEN reminded_at END, exam_at = ?
          WHERE id = ? AND user_id = ? AND COALESCE(updated_at, created_at) = ?`)
          .run(e.kind, e.name, e.location, e.notes, e.durationMin, subjectFor(a.subjectItemId), e.updatedAt, e.at, e.at, e.id, userId, seen.get(e.id));
      }
      for (const a of actions.remove ?? []) {
        const id = typeof a === 'string' ? a : a?.id;
        if (!seen.has(id)) continue;
        // No tombstone: Tidal asked for this one, so it needs no telling.
        db.prepare('DELETE FROM exams WHERE id = ? AND user_id = ? AND COALESCE(updated_at, created_at) = ?').run(id, userId, seen.get(id));
      }
    })();
  }

  async function examRound(userId) {
    db.prepare('DELETE FROM exam_tombstones WHERE deleted_at < ?').run(Date.now() - TOMBSTONE_KEEP_MS);
    const items = examSnapshot(userId);
    const tombstones = db.prepare('SELECT id, deleted_at FROM exam_tombstones WHERE user_id = ?').all(userId);
    const res = await fetch(`${url}/internal/exams/flashcards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, deleted: tombstones.map(t => ({ id: t.id, at: t.deleted_at })) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Tidal answered ${res.status} for exams`);
    const { actions } = await res.json();
    // Told now, so the tombstones can go with the changes it asked for.
    examApply(userId, actions ?? {}, items, tombstones);
    return (actions?.create?.length ?? 0) + (actions?.update?.length ?? 0) + (actions?.remove?.length ?? 0);
  }

  function run() {
    if (running) return running;
    // Starts on the next tick, so `running` is set before the round can finish and clear it.
    running = Promise.resolve().then(async () => {
      try {
        const userId = ownerId();
        if (userId == null) return;
        // A second round right after any changes tells Tidal how they went. Subjects go first,
        // so an exam's deck is known to Tidal before the exam is.
        if (await round(userId)) await round(userId);
        if (await examRound(userId)) await examRound(userId);
        lastRoundAt = Date.now();
        if (lastError) log.log('Syncing with Tidal again.');
        lastError = '';
      } catch (err) {
        const message = err?.message ?? String(err);
        if (message !== lastError) log.warn(`Could not sync with Tidal: ${message}`);
        lastError = message;
      }
    }).finally(() => { running = null; });
    return running;
  }

  function schedule(delay) {
    if (!enabled) return;
    const at = Date.now() + delay;
    if (timer && at >= due) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => {
      timer = null;
      due = Infinity;
      run().finally(() => schedule(everyMs));
    }, delay);
    timer.unref();
  }

  // ── The study timer ───────────────────────────────────────────────────────
  const notSetUp = { status: 404, body: { error: 'Tidal isn’t set up for this account' } };

  async function timerCall(method, payload) {
    try {
      const res = await fetch(`${url}/internal/timer${method === 'GET' ? '?app=flashcards' : ''}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        body: method === 'POST' ? JSON.stringify({ app: 'flashcards', ...payload }) : undefined,
        signal: AbortSignal.timeout(8000),
      });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    } catch {
      return { status: 502, body: { error: 'Tidal can’t be reached right now' } };
    }
  }

  // The top-level deck a deck sits in (itself, if it is one): that is its subject.
  const rootOf = (userId, deckId) => db.prepare(`WITH RECURSIVE up(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM decks WHERE id = ? AND user_id = ?
      UNION ALL SELECT d.id, d.parent_id, up.depth + 1 FROM decks d JOIN up ON d.id = up.parent_id WHERE up.depth < 100)
    SELECT id FROM up WHERE parent_id IS NULL`).get(deckId, userId)?.id ?? null;

  return {
    enabled,
    /** Tidal's timer, today's sessions and the subjects (with their deck ids). */
    async timer(userId) {
      if (!enabled || userId !== ownerId()) return notSetUp;
      return timerCall('GET');
    },
    /** { action: 'start' | 'pause' | 'resume' | 'stop' | 'snooze', deckId?, detail? }: snooze is sent on as it is. */
    async timerAction(userId, body) {
      if (!enabled || userId !== ownerId()) return notSetUp;
      const action = String(body?.action ?? '');
      const payload = { action };
      if (action === 'start') {
        const deck = typeof body.deckId === 'string'
          ? db.prepare('SELECT id, name, parent_id FROM decks WHERE id = ? AND user_id = ?').get(body.deckId, userId)
          : null;
        if (!deck) return { status: 404, body: { error: 'Deck not found' } };
        payload.itemId = rootOf(userId, deck.id);
        payload.detail = [deck.parent_id ? deck.name : null, typeof body.detail === 'string' ? body.detail : null]
          .filter(Boolean).join(' · ').slice(0, 120) || undefined;
      }
      return timerCall('POST', payload);
    },
    start() { schedule(Math.min(2000, everyMs)); },
    /** A deck was created, renamed or moved. */
    changed() { schedule(500); },
    /** Exams or coursework were added or edited. */
    examsChanged() { schedule(500); },
    /** The synced account's exams, by id and the time they were deleted: remembered until Tidal has been told. */
    examsDeleted(userId, list) {
      if (!isSyncedUser(userId) || !list.length) return;
      const write = db.prepare(`INSERT INTO exam_tombstones (id, user_id, deleted_at) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, deleted_at = excluded.deleted_at`);
      db.transaction(() => { for (const { id, at } of list) write.run(id, userId, at); })();
      schedule(500);
    },
    /** Only this account syncs; any other account's decks and exams are just its own. */
    isSyncedUser,
    /** That account's id, or null when there are no accounts yet. */
    ownerId,
    /** These decks are gone (a deck and those that were inside it). */
    deleted(ids) {
      if (!enabled) return;
      for (const id of ids) deletedSinceLastRound.add(id);
      schedule(500);
    },
    /** These decks were put back by a restore: a deletion still waiting to be sent for one must not go. */
    restored(ids) {
      if (!enabled) return;
      for (const id of ids) deletedSinceLastRound.delete(id);
      schedule(500);
    },
    /** Before listing decks: bring in recent changes from Tidal, without waiting long. */
    async fresh(maxAgeMs = 5000, waitMs = 1500) {
      if (!enabled || Date.now() - lastRoundAt < maxAgeMs) return;
      await Promise.race([run(), new Promise(resolve => setTimeout(resolve, waitMs).unref())]);
    },
  };
}

module.exports = { createTidalSync, isColor };
