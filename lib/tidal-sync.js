'use strict';
// Keeps decks in step with the subjects in Tidal, which Notes shares too. A subject is a
// top-level deck; decks inside it are topics that only GetFlashed knows about. Each round
// sends Tidal every deck (and the ones deleted since) and makes the changes it asks for.
// When a subject is deleted elsewhere, its deck goes only if it has no cards; otherwise
// it stays as an ordinary deck and Tidal stops tracking it.
//
// Off unless TIDAL_URL and TIDAL_SYNC_KEY are set. Only one account syncs: TIDAL_SYNC_USER,
// or the first account if that isn't set.

const EVERY_MS = 15_000;
const isColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);

function createTidalSync({ db, url, key, user, nameMax = 100, log = console }) {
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

  function run() {
    if (running) return running;
    // Starts on the next tick, so `running` is set before the round can finish and clear it.
    running = Promise.resolve().then(async () => {
      try {
        const userId = ownerId();
        if (userId == null) return;
        // A second round right after any changes tells Tidal how they went.
        if (await round(userId)) await round(userId);
        lastRoundAt = Date.now();
        if (lastError) log.log('Syncing subjects with Tidal again.');
        lastError = '';
      } catch (err) {
        const message = err?.message ?? String(err);
        if (message !== lastError) log.warn(`Could not sync subjects with Tidal: ${message}`);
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
      run().finally(() => schedule(EVERY_MS));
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
    /** { action: 'start' | 'pause' | 'resume' | 'stop', deckId?, detail? } */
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
    start() { schedule(2000); },
    /** A deck was created, renamed or moved. */
    changed() { schedule(500); },
    /** These decks are gone (a deck and those that were inside it). */
    deleted(ids) {
      if (!enabled) return;
      for (const id of ids) deletedSinceLastRound.add(id);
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
