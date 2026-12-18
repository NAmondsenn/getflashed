'use strict';
// Keeps each account's decks in step with its subjects in Tidal. A subject is a top-level deck;
// decks inside it are topics that only GetFlashed knows about. Each round sends Tidal one account's decks (and the ones
// deleted since) and makes the changes it asks for. When a subject is deleted elsewhere, its deck goes only if it has no
// cards; otherwise it stays as an ordinary deck and Tidal stops tracking it.
//
// Exams and coursework follow, in a second round, because Tidal holds the master list and an exam's subject is a deck
// Tidal must already know. The newest updated_at wins; deletions wait in exam_tombstones until Tidal has answered.
//
// One account per grant: every call to Tidal carries that account's own grant, so Tidal answers for that account and no
// other, and a round only ever reads and writes rows of the user it was started for. Every 15 seconds the accounts that
// have a grant, are approved and used GetFlashed in the last 30 days are synced one after another, each in its own try, so
// one failing never stops the next. A change to an account's decks or exams starts a round for that account alone, soon.
// All rounds run in a single line, never side by side: this is a small machine, and two accounts never write at once.
//
// What Tidal sends back is checked like anything from a browser: only known kinds of action, names and colours within
// their limits, ids that belong to the account. Anything else is dropped whole, never trimmed to fit (a name cut short or
// a colour guessed would be a change nobody asked for), and one log line per round says how many, naming nothing. The
// check and the write are one step, so what was checked is what is written.
//
// A grant Tidal refuses as ended (revoked, declined, deleted) ends that account's sessions, if it still holds the grant
// the round was for. Nothing else does: a network error, a 5xx or a 401 changes nothing but the log.

const { endedReason } = require('./tidal-client.js');

const EVERY_MS = 15_000;
const SOON_MS = 500;
const DAY_MS = 24 * 3600 * 1000;
const TOMBSTONE_KEEP_MS = 90 * DAY_MS;   // as long as Tidal keeps its own
const EXAM_KINDS = ['exam', 'coursework'];
const MAX_ID = 100;
const MAX_ACTIONS = 500;
// A name's padding may be trimmed, but is not a way to send a huge one.
const MAX_RAW_NAME = 1000;
// Tidal and this server keep the same clock, near enough: a time days ahead is a reply to doubt, not a deck to stamp.
const FUTURE_SLACK_MS = DAY_MS;
const KINDS = ['create', 'update', 'remove'];

const isColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const goodId = v => typeof v === 'string' && v.length >= 1 && v.length <= MAX_ID;
const goodTime = (v, now) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= now + FUTURE_SLACK_MS;

/**
 * Which of Tidal's `actions` for subjects are fit to apply (P22). Shapes only: whether an id is this account's is checked
 * where it is written. `dropped` is how many were left out (an unknown kind of action, a list that isn't one, an entry
 * that isn't usable); nothing from Tidal is kept in it.
 * @returns {{ create: object[], update: object[], remove: object[], dropped: number }}
 */
function cleanActions(actions, { nameMax = 100, now = Date.now() } = {}) {
  const out = { create: [], update: [], remove: [], dropped: 0 };
  if (!isObject(actions)) { out.dropped = 1; return out; }
  for (const key of Object.keys(actions)) if (!KINDS.includes(key)) out.dropped++;
  for (const kind of KINDS) {
    const list = actions[kind];
    if (list === undefined) continue;
    if (!Array.isArray(list)) { out.dropped++; continue; }
    out.dropped += Math.max(0, list.length - MAX_ACTIONS);
    for (const a of list.slice(0, MAX_ACTIONS)) {
      if (!isObject(a) || !goodId(a.id)) { out.dropped++; continue; }
      if (kind === 'remove') { out.remove.push({ id: a.id }); continue; }
      const name = typeof a.name === 'string' && a.name.length <= MAX_RAW_NAME ? a.name.trim() : '';
      if (!name || name.length > nameMax) { out.dropped++; continue; }
      if (a.color != null && !isColor(a.color)) { out.dropped++; continue; }
      if (a.updatedAt != null && !goodTime(a.updatedAt, now)) { out.dropped++; continue; }
      out[kind].push({ id: a.id, name, color: a.color == null ? null : a.color.toLowerCase(), updatedAt: a.updatedAt ?? null });
    }
  }
  return out;
}

/**
 * The same for exams and coursework. An exam that is too long is refused, never cut. `remove` holds ids (Tidal sends them
 * bare; an object with an id is taken too).
 * @returns {{ create: object[], update: object[], remove: string[], dropped: number }}
 */
function cleanExamActions(actions, { examLimits = { name: 200, location: 200, notes: 2000 }, now = Date.now() } = {}) {
  const out = { create: [], update: [], remove: [], dropped: 0 };
  if (!isObject(actions)) { out.dropped = 1; return out; }
  for (const key of Object.keys(actions)) if (!KINDS.includes(key)) out.dropped++;
  const ok = n => typeof n === 'number' && Number.isFinite(n) && n > 0;
  const text = (v, max) => (v == null ? '' : typeof v === 'string' && v.length <= max ? v : null);
  const fields = a => {
    if (!isObject(a) || !goodId(a.id) || !EXAM_KINDS.includes(a.kind)) return null;
    const name = typeof a.name === 'string' ? a.name.trim() : '';
    const location = a.kind === 'coursework' ? '' : text(a.location, examLimits.location);
    const notes = text(a.notes, examLimits.notes);
    const durationMin = a.kind === 'coursework' || a.durationMin == null ? null : a.durationMin;
    if (!name || name.length > examLimits.name || location === null || notes === null || !ok(a.at) || !goodTime(a.updatedAt, now)) return null;
    if (durationMin !== null && !(Number.isInteger(durationMin) && durationMin >= 0 && durationMin <= 24 * 60)) return null;
    // doneAt is taken only when the key is there (an older Tidal sends none, and then the local tick stays); null clears it.
    // Anything else must be a time. An exam is never done, so for one the answer is always null.
    const hasDone = a.kind === 'exam' || Object.hasOwn(a, 'doneAt');
    if (a.doneAt != null && !ok(a.doneAt)) return null;
    const doneAt = a.kind === 'coursework' && a.doneAt != null ? a.doneAt : null;
    return {
      id: a.id, kind: a.kind, name, location, notes, at: a.at, durationMin, updatedAt: a.updatedAt, hasDone, doneAt,
      createdAt: ok(a.createdAt) && a.createdAt <= now + FUTURE_SLACK_MS ? a.createdAt : a.updatedAt,
      subjectItemId: typeof a.subjectItemId === 'string' ? a.subjectItemId : null,
    };
  };
  for (const kind of KINDS) {
    const list = actions[kind];
    if (list === undefined) continue;
    if (!Array.isArray(list)) { out.dropped++; continue; }
    out.dropped += Math.max(0, list.length - MAX_ACTIONS);
    for (const a of list.slice(0, MAX_ACTIONS)) {
      if (kind === 'remove') {
        const id = typeof a === 'string' ? a : isObject(a) ? a.id : null;
        if (goodId(id)) out.remove.push(id); else out.dropped++;
        continue;
      }
      const e = fields(a);
      if (e) out[kind].push(e); else out.dropped++;
    }
  }
  return out;
}

function createTidalSync({
  db, client, grantFor, onEnded, nameMax = 100, everyMs = EVERY_MS, activeDays = 30, log = console,
  examLimits = { name: 200, location: 200, notes: 2000 },
}) {
  const deletedSince = new Map();   // user id -> the deck ids deleted since Tidal was last told
  const lastRoundAt = new Map();    // user id -> when a round last went through
  const lastError = new Map();      // user id -> the last problem logged, so a long outage is one line
  const waiting = new Map();        // user id -> the timer of a round soon
  const queued = new Map();         // user id -> a round that is waiting its turn
  let chain = Promise.resolve();    // every round runs on this, one at a time
  let timer = null;

  const hasGrant = userId => Boolean(db.prepare('SELECT 1 FROM users WHERE id = ? AND tidal_grant_enc IS NOT NULL').get(userId));

  /** The accounts to sync now: a grant, approved, not deleted by Tidal, and used the app within `activeDays`. */
  const activeUsers = (now = Date.now()) => db.prepare(`SELECT id FROM users WHERE tidal_grant_enc IS NOT NULL
      AND tidal_status = 'approved' AND tidal_deleted_at IS NULL AND active_at >= ? ORDER BY id`)
    .all(now - activeDays * DAY_MS).map(r => r.id);

  const deletedOf = userId => {
    if (!deletedSince.has(userId)) deletedSince.set(userId, new Set());
    return deletedSince.get(userId);
  };

  const snapshot = userId => db.prepare('SELECT id, name, color, parent_id, created_at, updated_at FROM decks WHERE user_id = ?')
    .all(userId)
    .map(r => ({ id: r.id, name: r.name, color: r.color ?? null, updatedAt: r.updated_at ?? r.created_at, topLevel: !r.parent_id }));

  // Every deck here is `userId`'s, or the action is dropped: update and remove only for ids in the snapshot sent for this
  // account, create only for an id nobody has. Returns how many changed something, and how many were dropped.
  function apply(userId, checked, before) {
    const now = Date.now();
    const seen = new Map(before.map(i => [i.id, i.updatedAt]));
    let applied = 0;
    let dropped = checked.dropped;
    db.transaction(() => {
      for (const a of checked.create) {
        if (db.prepare('SELECT 1 FROM decks WHERE id = ?').get(a.id)) { dropped++; continue; }
        db.prepare(`INSERT INTO decks (id, user_id, name, description, created_at, color, updated_at) VALUES (?, ?, ?, '', ?, ?, ?)`)
          .run(a.id, userId, a.name, now, a.color, a.updatedAt ?? now);
        applied++;
      }
      for (const a of checked.update) {
        if (!seen.has(a.id)) { dropped++; continue; }
        // Skipped if the deck was edited since the snapshot; the next round sorts it out.
        const r = db.prepare(`UPDATE decks SET name = ?, color = ?, updated_at = ?
          WHERE id = ? AND user_id = ? AND COALESCE(updated_at, created_at) = ?`)
          .run(a.name, a.color, a.updatedAt ?? now, a.id, userId, seen.get(a.id));
        applied += r.changes;
      }
      for (const a of checked.remove) {
        if (!seen.has(a.id)) { dropped++; continue; }
        const ids = db.prepare(`WITH RECURSIVE sub(id, depth) AS (
            SELECT id, 0 FROM decks WHERE id = ? AND user_id = ?
            UNION ALL SELECT d.id, sub.depth + 1 FROM decks d JOIN sub ON d.parent_id = sub.id WHERE sub.depth < 100)
          SELECT id FROM sub`).all(a.id, userId).map(r => r.id);
        if (!ids.length) continue;   // deleted here since the snapshot
        const cards = db.prepare('SELECT COUNT(*) AS n FROM cards WHERE deck_id IN (SELECT value FROM json_each(?))').get(JSON.stringify(ids)).n;
        if (cards > 0) continue;   // kept: it still has cards
        db.prepare('DELETE FROM decks WHERE id = ? AND user_id = ?').run(a.id, userId);
        for (const id of ids) deletedOf(userId).add(id);
        applied++;
      }
    })();
    return { applied, dropped };
  }

  // One call to Tidal for `grant`: the actions it answered with. Throws for anything else, with `.refusal` set when Tidal
  // ended the grant (and only then).
  async function ask(grant, path, body) {
    const r = await client.call(grant, 'POST', path, body);
    const refusal = endedReason(r.status, r.body);
    if (refusal) throw Object.assign(new Error(`Tidal ended the grant (${refusal})`), { refusal });
    if (r.status !== 200) throw new Error(`Tidal answered ${r.status}`);
    if (!isObject(r.body) || !isObject(r.body.actions)) throw new Error('Tidal sent a reply that is not usable');
    return r.body.actions;
  }

  const said = (userId, what, dropped) => {
    if (dropped) log.warn(`Account ${userId}: dropped ${dropped} ${dropped === 1 ? 'action' : 'actions'} from Tidal (${what}).`);
  };

  async function round(userId, grant) {
    const items = snapshot(userId);
    const sent = [...deletedOf(userId)];
    const actions = await ask(grant, '/internal/reconcile/flashcards', { items, deleted: sent });
    // The account may have ended or signed in again while Tidal was answering: that answer is about the old grant.
    if (grantFor(userId) !== grant) return 0;
    for (const id of sent) deletedOf(userId).delete(id);
    const { applied, dropped } = apply(userId, cleanActions(actions, { nameMax }), items);
    said(userId, 'subjects', dropped);
    return applied;
  }

  // ── Exams and coursework ──────────────────────────────────────────────────
  const examSnapshot = userId => db.prepare('SELECT * FROM exams WHERE user_id = ?').all(userId).map(e => ({
    id: e.id, kind: e.kind, name: e.name, subjectItemId: e.subject_deck_id ?? null, at: e.exam_at,
    location: e.location, notes: e.notes, durationMin: e.duration_min ?? null,
    createdAt: e.created_at, updatedAt: e.updated_at ?? e.created_at, doneAt: e.done_at ?? null,
  }));

  // Never touches decks.exam_id: a subject is for display, and a sync must not move card dates.
  function examApply(userId, checked, before, acknowledged) {
    const seen = new Map(before.map(i => [i.id, i.updatedAt]));
    // An exam's subject is a top-level deck of this account; any other id (another account's, a topic) becomes none.
    const subjectFor = id => (typeof id === 'string' && db.prepare('SELECT 1 FROM decks WHERE id = ? AND user_id = ? AND parent_id IS NULL').get(id, userId) ? id : null);
    let applied = 0;
    let dropped = checked.dropped;
    db.transaction(() => {
      for (const t of acknowledged) db.prepare('DELETE FROM exam_tombstones WHERE id = ? AND user_id = ? AND deleted_at = ?').run(t.id, userId, t.deleted_at);
      for (const e of checked.create) {
        const owner = db.prepare('SELECT user_id FROM exams WHERE id = ?').get(e.id)?.user_id;
        if (owner !== undefined && owner !== userId) { dropped++; continue; }
        // An upsert, in case rounds overlap; a local copy that is newer is left for the next round.
        const r = db.prepare(`INSERT INTO exams (id, user_id, kind, name, location, notes, exam_at, duration_min, created_at, updated_at, subject_deck_id, done_at)
          VALUES (@id, @userId, @kind, @name, @location, @notes, @at, @durationMin, @createdAt, @updatedAt, @subject, @doneAt)
          ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, location = excluded.location, notes = excluded.notes,
            duration_min = excluded.duration_min, subject_deck_id = excluded.subject_deck_id, updated_at = excluded.updated_at,
            done_at = CASE WHEN @hasDone THEN @doneAt ELSE exams.done_at END,
            reminded_at = CASE WHEN exams.exam_at = excluded.exam_at THEN exams.reminded_at END, exam_at = excluded.exam_at
          WHERE exams.user_id = excluded.user_id AND COALESCE(exams.updated_at, exams.created_at) <= excluded.updated_at`)
          .run({ ...e, hasDone: e.hasDone ? 1 : 0, userId, subject: subjectFor(e.subjectItemId) });
        applied += r.changes;
        db.prepare('DELETE FROM exam_tombstones WHERE id = ? AND user_id = ?').run(e.id, userId);
      }
      for (const e of checked.update) {
        if (!seen.has(e.id)) { dropped++; continue; }
        // Skipped if the exam was edited since the snapshot; the next round sorts it out. The
        // given updatedAt is kept exactly, so both sides end up holding the same one.
        const r = db.prepare(`UPDATE exams SET kind = ?, name = ?, location = ?, notes = ?, duration_min = ?, subject_deck_id = ?, updated_at = ?,
            done_at = CASE WHEN ? THEN ? ELSE done_at END,
            reminded_at = CASE WHEN exam_at = ? THEN reminded_at END, exam_at = ?
          WHERE id = ? AND user_id = ? AND COALESCE(updated_at, created_at) = ?`)
          .run(e.kind, e.name, e.location, e.notes, e.durationMin, subjectFor(e.subjectItemId), e.updatedAt, e.hasDone ? 1 : 0, e.doneAt,
            e.at, e.at, e.id, userId, seen.get(e.id));
        applied += r.changes;
      }
      for (const id of checked.remove) {
        if (!seen.has(id)) { dropped++; continue; }
        // No tombstone: Tidal asked for this one, so it needs no telling.
        const r = db.prepare('DELETE FROM exams WHERE id = ? AND user_id = ? AND COALESCE(updated_at, created_at) = ?').run(id, userId, seen.get(id));
        applied += r.changes;
      }
    })();
    return { applied, dropped };
  }

  async function examRound(userId, grant) {
    db.prepare('DELETE FROM exam_tombstones WHERE deleted_at < ?').run(Date.now() - TOMBSTONE_KEEP_MS);
    const items = examSnapshot(userId);
    const tombstones = db.prepare('SELECT id, deleted_at FROM exam_tombstones WHERE user_id = ?').all(userId);
    const actions = await ask(grant, '/internal/exams/flashcards', { items, deleted: tombstones.map(t => ({ id: t.id, at: t.deleted_at })) });
    if (grantFor(userId) !== grant) return 0;
    // Told now, so the tombstones can go with the changes it asked for.
    const { applied, dropped } = examApply(userId, cleanExamActions(actions, { examLimits }), items, tombstones);
    said(userId, 'exams', dropped);
    return applied;
  }

  // ── Rounds ────────────────────────────────────────────────────────────────
  // Tidal ended the grant this round used: the account's sessions end, if it still holds that grant.
  function ended(userId, grant, reason) {
    if (grantFor(userId) !== grant) return;
    lastError.delete(userId);
    log.log(`Account ${userId}: Tidal ended its access (${reason}); its sessions are signed out.`);
    try { onEnded(userId, reason); } catch (err) { log.error(`Account ${userId}: could not be signed out (${err?.code ?? err?.message ?? 'error'}).`); }
  }

  // One account's round, subjects then exams. Never rejects.
  async function accountRound(userId) {
    let grant = null;
    try {
      // Inside the try so a database error for one account never stops the rest of the pass.
      const row = db.prepare('SELECT tidal_status, tidal_deleted_at FROM users WHERE id = ? AND tidal_grant_enc IS NOT NULL').get(userId);
      if (!row || row.tidal_status !== 'approved' || row.tidal_deleted_at != null) return;
      grant = grantFor(userId);
      if (!grant) return;
      // A second round right after any changes tells Tidal how they went. Subjects go first,
      // so an exam's deck is known to Tidal before the exam is.
      if (await round(userId, grant)) await round(userId, grant);
      if (await examRound(userId, grant)) await examRound(userId, grant);
      lastRoundAt.set(userId, Date.now());
      if (lastError.delete(userId)) log.log(`Account ${userId}: syncing with Tidal again.`);
    } catch (err) {
      if (err?.refusal && grant) return ended(userId, grant, err.refusal);
      const message = err?.message ?? String(err);
      if (lastError.get(userId) !== message) log.warn(`Account ${userId}: could not sync with Tidal (${message}).`);
      lastError.set(userId, message);
    }
  }

  // A round for this account, after those already waiting. Asking again while one is still waiting shares it.
  function request(userId) {
    if (queued.has(userId)) return queued.get(userId);
    const job = chain.then(() => { queued.delete(userId); return accountRound(userId); });
    chain = job.catch(() => {});
    queued.set(userId, job);
    return job;
  }

  // Every active account, one after another.
  function pass() {
    const job = chain.then(async () => {
      for (const userId of activeUsers()) await accountRound(userId);
    });
    chain = job.catch(() => {});
    return job;
  }

  function soon(userId) {
    if (waiting.has(userId) || !hasGrant(userId)) return;
    const wake = setTimeout(() => { waiting.delete(userId); request(userId); }, SOON_MS);
    wake.unref();
    waiting.set(userId, wake);
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      pass().catch(err => log.error(`A round of syncing with Tidal failed (${err?.message ?? 'error'}).`)).finally(() => schedule(everyMs));
    }, delay);
    timer.unref();
  }

  // ── The study timer ───────────────────────────────────────────────────────
  const notSetUp = { status: 404, body: { error: 'Tidal isn’t set up for this account' } };
  const unreachable = { status: 502, body: { error: 'Tidal can’t be reached right now' } };

  // The app is always flashcards, whatever the browser sent. A grant Tidal ended signs the account out (and answers as
  // for no grant); a 401 or 403 that is not that is about this app's grant, not the browser's sign-in, so as a status
  // here the page would read it as a sign-out: it is a 502.
  async function timerCall(userId, method, payload) {
    const grant = grantFor(userId);
    if (!grant) return notSetUp;
    let r;
    try {
      r = method === 'GET'
        ? await client.call(grant, 'GET', '/internal/timer?app=flashcards')
        : await client.call(grant, 'POST', '/internal/timer', { ...payload, app: 'flashcards' });
    } catch {
      return unreachable;
    }
    const refusal = endedReason(r.status, r.body);
    if (refusal) { ended(userId, grant, refusal); return notSetUp; }
    if (r.status === 401 || r.status === 403 || r.body === null) return unreachable;
    return { status: r.status, body: r.body };
  }

  // The top-level deck a deck sits in (itself, if it is one): that is its subject.
  const rootOf = (userId, deckId) => db.prepare(`WITH RECURSIVE up(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM decks WHERE id = ? AND user_id = ?
      UNION ALL SELECT d.id, d.parent_id, up.depth + 1 FROM decks d JOIN up ON d.id = up.parent_id WHERE up.depth < 100)
    SELECT id FROM up WHERE parent_id IS NULL`).get(deckId, userId)?.id ?? null;

  return {
    activeUsers,
    hasGrant,
    /** Tidal's timer, today's sessions and the subjects (with their deck ids), for this account. */
    timer(userId) { return timerCall(userId, 'GET'); },
    /** { action: 'start' | 'pause' | 'resume' | 'stop' | 'snooze', deckId?, detail? }: snooze is sent on as it is. */
    async timerAction(userId, body) {
      if (!hasGrant(userId)) return notSetUp;
      const payload = { action: String(body?.action ?? '') };
      if (payload.action === 'start') {
        const deck = typeof body.deckId === 'string'
          ? db.prepare('SELECT id, name, parent_id FROM decks WHERE id = ? AND user_id = ?').get(body.deckId, userId)
          : null;
        if (!deck) return { status: 404, body: { error: 'Deck not found' } };
        payload.itemId = rootOf(userId, deck.id);
        payload.detail = [deck.parent_id ? deck.name : null, typeof body.detail === 'string' ? body.detail : null]
          .filter(Boolean).join(' · ').slice(0, 120) || undefined;
      }
      return timerCall(userId, 'POST', payload);
    },
    start() { schedule(Math.min(2000, everyMs)); },
    /** A deck of this account was created, renamed or moved. */
    changed(userId) { soon(userId); },
    /** Exams or coursework of this account were added or edited. */
    examsChanged(userId) { soon(userId); },
    /** This account's exams, by id and the time they were deleted: remembered until Tidal has been told. */
    examsDeleted(userId, list) {
      if (!hasGrant(userId) || !list.length) return;
      const write = db.prepare(`INSERT INTO exam_tombstones (id, user_id, deleted_at) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET deleted_at = excluded.deleted_at WHERE exam_tombstones.user_id = excluded.user_id`);   // another account's stays its own
      db.transaction(() => { for (const { id, at } of list) write.run(id, userId, at); })();
      soon(userId);
    },
    /** These decks of the account are gone (a deck and those that were inside it). */
    deleted(userId, ids) {
      if (!hasGrant(userId)) return;
      for (const id of ids) deletedOf(userId).add(id);
      soon(userId);
    },
    /** These decks were put back by a restore: a deletion still waiting to be sent for one must not go. */
    restored(userId, ids) {
      if (!hasGrant(userId)) return;
      for (const id of ids) deletedOf(userId).delete(id);
      soon(userId);
    },
    /** Before listing the account's decks: bring in recent changes from Tidal, without waiting long. */
    async fresh(userId, maxAgeMs = 5000, waitMs = 1500) {
      if (!hasGrant(userId) || Date.now() - (lastRoundAt.get(userId) ?? 0) < maxAgeMs) return;
      await Promise.race([request(userId), new Promise(resolve => setTimeout(resolve, waitMs).unref())]);
    },
  };
}

module.exports = { createTidalSync, cleanActions, cleanExamActions, isColor };
