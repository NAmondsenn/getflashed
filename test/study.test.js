// Studying, stats and data-integrity behaviour, against a real server.
const { test, describe, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const S = require('../public/scheduler.js');
const { startServer, signedIn, tempDir } = require('./helpers');
const { startFakeTidal } = require('./fake-tidal');

const TZ = 'Europe/London';
let ipCounter = 0;
// A distinct visitor address per client keeps the per-IP rate limits out of the way.
const visitor = (tz = TZ) => ({ 'cf-connecting-ip': `203.0.113.${++ipCounter}`, 'x-timezone': tz });
const cid = () => crypto.randomBytes(12).toString('hex');
// The GetFlashed user id of a client signed in through the fake Tidal.
function userIdOf(srv, c) {
  const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
  try { return db.prepare('SELECT id FROM users WHERE tidal_account_id = ?').get(c.account.id).id; } finally { db.close(); }
}

async function deckWithCards(c, n, name = 'Deck') {
  const deck = (await c('POST', '/api/decks', { name })).json;
  const cards = Array.from({ length: n }, (_, i) => ({ front: `q${i}`, back: `a${i}` }));
  if (n) await c('POST', `/api/decks/${deck.id}/cards/bulk`, { cards });
  return deck;
}
const answer = (c, cardId, rating, extra = {}) =>
  c('POST', `/api/cards/${cardId}/review`, { rating, clientId: cid(), ...extra });

describe('studying', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('new cards are not counted as due, and the daily new-card limit applies', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = await deckWithCards(c, 30);
    const stats = (await c('GET', '/api/stats')).json;
    assert.equal(stats.dueNow, 0);
    assert.equal(stats.newToday, 20);
    assert.equal(stats.newCards, 30);

    assert.equal((await c('PUT', '/api/settings', { newPerDay: 5 })).status, 200);
    const queue = (await c('GET', `/api/decks/${deck.id}/study`)).json;
    assert.equal(queue.cards.length, 5);
    assert.deepEqual(queue.counts, { learning: 0, review: 0, new: 5 });

    await answer(c, queue.cards[0].id, 3);   // now in learning, back in 10 minutes
    const after = (await c('GET', `/api/decks/${deck.id}/study`)).json;
    assert.deepEqual(after.counts, { learning: 1, review: 0, new: 4 });
    assert.equal((await c('PUT', '/api/settings', { newPerDay: -1 })).status, 400);
  });

  test('answers move a card through learning into review, due at 04:00 local time', async () => {
    const c = await signedIn(srv.base, visitor());
    await deckWithCards(c, 1);
    const [card] = (await c('GET', '/api/study')).json.cards;
    const first = (await answer(c, card.id, 3)).json.card;
    assert.equal(first.state, 'learning');
    const second = (await answer(c, card.id, 3)).json.card;
    assert.equal(second.state, 'review');
    assert.ok(second.interval >= 1);
    assert.ok(second.stability > 0 && second.difficulty >= 1);
    assert.equal(new Date(second.due).toLocaleTimeString('en-GB', { timeZone: TZ }), '04:00:00');
  });

  test('practice answers are logged but leave the schedule alone', async () => {
    const c = await signedIn(srv.base, visitor());
    await deckWithCards(c, 1);
    const [card] = (await c('GET', '/api/study')).json.cards;
    const r = (await answer(c, card.id, 1, { practice: true })).json.card;
    assert.equal(r.state, 'new');
    assert.equal(r.reviews, 0);
    assert.equal((await c('GET', '/api/stats')).json.reviewsToday, 1);
  });

  test('retrying an answer with the same client id applies it only once', async () => {
    const c = await signedIn(srv.base, visitor());
    await deckWithCards(c, 1);
    const [card] = (await c('GET', '/api/study')).json.cards;
    const clientId = cid();
    const one = await c('POST', `/api/cards/${card.id}/review`, { rating: 3, clientId });
    const two = await c('POST', `/api/cards/${card.id}/review`, { rating: 3, clientId });
    assert.equal(two.json.duplicate, true);
    assert.deepEqual(two.json.card, one.json.card);
    assert.equal((await c('GET', '/api/stats')).json.totalReviews, 1);
  });

  test('undo restores the card exactly; only the latest answer can be undone', async () => {
    const c = await signedIn(srv.base, visitor());
    await deckWithCards(c, 1);
    const [card] = (await c('GET', '/api/study')).json.cards;
    const firstId = cid(), secondId = cid();
    await c('POST', `/api/cards/${card.id}/review`, { rating: 3, clientId: firstId });
    await c('POST', `/api/cards/${card.id}/review`, { rating: 4, clientId: secondId });
    assert.equal((await c('POST', `/api/reviews/${firstId}/undo`)).status, 409);
    await c('POST', `/api/reviews/${secondId}/undo`);
    const restored = (await c('POST', `/api/reviews/${firstId}/undo`)).json.card;
    for (const key of ['state', 'step', 'ease', 'interval', 'due', 'reviews', 'lapses', 'lastReview']) {
      assert.deepEqual(restored[key], card[key], key);
    }
    assert.equal((await c('GET', '/api/stats')).json.totalReviews, 0);
  });

  test('"Study" with nothing due returns an empty queue and when the next review is', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = await deckWithCards(c, 1);
    const [card] = (await c('GET', '/api/study')).json.cards;
    await answer(c, card.id, 4);   // Easy: review in 4 days
    const queue = (await c('GET', `/api/decks/${deck.id}/study`)).json;
    assert.equal(queue.cards.length, 0);
    assert.ok(queue.nextDue > Date.now() + 3 * S.DAY);
  });

  test('streak and "today" follow the learner\'s time zone', async () => {
    const tz = 'Australia/Sydney';
    const c = await signedIn(srv.base, visitor(tz));
    const me = { id: userIdOf(srv, c) };
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    const insert = db.prepare(`INSERT INTO reviews (card_id, user_id, rating, kind, prev_interval, new_interval, ts)
      VALUES (NULL, ?, 3, 'review', 1, 2, ?)`);
    const now = Date.now();
    insert.run(me.id, now - 1000);                                  // today
    insert.run(me.id, S.addStudyDays(now, -1, tz) + 60 * 1000);     // 04:01 yesterday
    insert.run(me.id, S.addStudyDays(now, -2, tz) + 60 * 1000);     // 04:01 the day before
    insert.run(me.id, S.addStudyDays(now, -4, tz) + 60 * 1000);     // a gap, then older
    db.close();
    const stats = (await c('GET', '/api/stats')).json;
    assert.equal(stats.streak, 3);
    assert.equal(stats.reviewsToday, 1);
    assert.equal(stats.sparkline.length, 14);
    assert.equal(stats.sparkline.reduce((a, b) => a + b, 0), 4);
  });

  test('one accuracy rule: answers not marked Again', async () => {
    const c = await signedIn(srv.base, visitor());
    await deckWithCards(c, 4);
    const cards = (await c('GET', '/api/study')).json.cards;
    for (const [i, rating] of [1, 2, 3, 4].entries()) await answer(c, cards[i].id, rating);
    assert.equal((await c('GET', '/api/stats')).json.accuracy, 75);
  });
});

describe('stats page', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('activity, streaks, retention, forecast, buttons, time, decks and most-forgotten cards', async () => {
    const tz = 'America/New_York';
    const c = await signedIn(srv.base, visitor(tz));
    const me = { id: userIdOf(srv, c) };
    const deck = await deckWithCards(c, 3);
    const [a, b, d] = (await c('GET', `/api/decks/${deck.id}/cards`)).json.map(x => x.id);
    const now = Date.now();
    const day = n => S.addStudyDays(now, -n, tz) + 60 * 1000;   // 04:01 on the study day n days ago
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    const insert = db.prepare(`INSERT INTO reviews (card_id, user_id, rating, kind, prev_interval, new_interval, ts, duration_ms)
      VALUES (?, ?, ?, ?, 0, 0, ?, ?)`);
    insert.run(a, me.id, 3, 'review', now - 1000, 30000);
    insert.run(a, me.id, 4, 'practice', now - 500, 5000);
    insert.run(a, me.id, 1, 'review', day(1), 60000);
    insert.run(b, me.id, 3, 'new', day(2), null);
    for (const n of [10, 11, 12, 13]) insert.run(b, me.id, 2, 'learning', day(n), 1000);
    db.prepare("UPDATE cards SET state = 'review', due = ?, lapses = 5 WHERE id = ?").run(S.addStudyDays(now, 1, tz) + 3600e3, d);
    db.prepare('UPDATE cards SET lapses = 2 WHERE id = ?').run(a);
    db.close();

    const s = (await c('GET', '/api/stats/detail')).json;
    assert.deepEqual(s.streak, { current: 3, longest: 4 });
    assert.equal(s.activity.length, 7);
    assert.deepEqual(s.activity.at(-1), { day: S.studyDayStart(now, tz), reviews: 2, minutes: 1 });
    assert.equal(s.retention.length, 12);
    assert.deepEqual([s.retention.at(-1).reviews, s.retention.at(-1).recalled], [2, 1]);
    assert.equal(s.retention.at(-2).reviews, 0);
    assert.equal(s.forecast.length, 30);
    assert.deepEqual(s.forecast.slice(0, 3).map(f => f.due), [0, 1, 0]);
    assert.deepEqual(s.buttons, { learning: [0, 4, 1, 0], review: [1, 0, 1, 0] });
    assert.deepEqual([s.time.today, s.time.week, s.time.total], [35000, 95000, 99000]);
    assert.equal(s.time.studyDays30, 7);
    assert.deepEqual(s.decks.map(x => [x.cards, x.reviews30, x.recalled30, x.young]), [[3, 2, 1, 1]]);
    assert.deepEqual(s.forgotten.map(x => [x.id, x.lapses]), [[d, 5], [a, 2]]);
    assert.equal(s.desiredRetention, 0.9);
    assert.deepEqual(s.retention30, { reviews: 2, recalled: 1 });
    await c('POST', '/api/cards/delete', { ids: [a, d] });
    assert.deepEqual((await c('GET', '/api/stats/detail')).json.retention30, s.retention30);
  });
});

describe('notes and card types', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  const note = (c, deckId, body) => c('POST', `/api/decks/${deckId}/notes`, body);
  // Moves every answer back a day, as if it had been given yesterday.
  const ageAnswers = userId => {
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    db.prepare('UPDATE reviews SET ts = ts - ? WHERE user_id = ?').run(S.DAY, userId);
    db.close();
  };

  test('reverse notes make two cards, cloze notes one per cloze number', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = (await c('POST', '/api/decks', { name: 'Types' })).json;
    const rev = (await note(c, deck.id, { template: 'reverse', front: 'chat', back: 'cat', tags: 'French  #animals french' })).json;
    assert.deepEqual(rev.cards.map(x => [x.ord, x.template, x.noteId]), [[0, 'reverse', rev.noteId], [1, 'reverse', rev.noteId]]);
    assert.deepEqual(rev.cards[0].tags, ['French', 'animals']);
    const cloze = (await note(c, deck.id, { template: 'cloze', front: '{{c2::ATP}} is made by {{c1::mitochondria::organelle}}, {{c2::mostly}}' })).json;
    assert.deepEqual(cloze.cards.map(x => x.ord), [0, 1]);
    for (const [body, error] of [
      [{ template: 'cloze', front: 'no clozes here' }, /at least one cloze/],
      [{ template: 'basic', front: 'no back' }, /Back required/],
      [{ template: 'sideways', front: 'a', back: 'b' }, /unknown card type/],
      [{ template: 'cloze', front: Array.from({ length: 51 }, (_, i) => `{{c${i + 1}::x}}`).join(' ') }, /too many clozes/],
    ]) {
      const r = await note(c, deck.id, body);
      assert.equal(r.status, 400);
      assert.match(r.json.error, error);
    }
    const cards = (await c('GET', `/api/decks/${deck.id}/cards`)).json;
    assert.equal(cards.length, 4);
    // Bulk add and import take a card type and tags too.
    const bulk = (await c('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: [
      { front: 'a', back: 'b', template: 'reverse', tags: ['x'] }, { front: '{{c1::only}}', template: 'cloze' }, { front: 'empty back' },
    ] })).json;
    assert.equal(bulk.notes, 2);
    assert.equal(bulk.created.length, 3);
  });

  test('cards of the same note are never studied on the same day', async () => {
    const c = await signedIn(srv.base, visitor());
    const me = { id: userIdOf(srv, c) };
    const deck = (await c('POST', '/api/decks', { name: 'Siblings' })).json;
    const rev = (await note(c, deck.id, { template: 'reverse', front: 'hund', back: 'dog' })).json;
    await note(c, deck.id, { template: 'cloze', front: '{{c1::Paris}} is the capital of {{c2::France}}' });
    let queue = (await c('GET', `/api/decks/${deck.id}/study`)).json;
    assert.deepEqual(queue.counts, { learning: 0, review: 0, new: 2 });
    assert.equal(new Set(queue.cards.map(x => x.noteId)).size, 2);
    assert.equal((await c('GET', '/api/decks')).json[0].newCount, 2);

    await answer(c, rev.cards[0].id, 4);   // Easy: straight to review, days away
    queue = (await c('GET', `/api/decks/${deck.id}/study`)).json;
    assert.deepEqual(queue.cards.map(x => x.template), ['cloze']);
    assert.equal((await c('GET', '/api/decks')).json[0].newCount, 1);

    ageAnswers(me.id);   // tomorrow: the other side is ready
    queue = (await c('GET', `/api/decks/${deck.id}/study`)).json;
    assert.ok(queue.cards.some(x => x.id === rev.cards[1].id));
    assert.equal(queue.cards.length, 2);
  });

  test('editing a note keeps each card\'s schedule, and adds or removes cards to match', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = (await c('POST', '/api/decks', { name: 'Edits' })).json;
    const n = (await note(c, deck.id, { template: 'cloze', front: '{{c1::a}} {{c2::b}}', back: 'extra' })).json;
    await answer(c, n.cards[0].id, 3);
    const edited = (await c('PUT', `/api/notes/${n.noteId}`, { template: 'cloze', front: '{{c1::a}} {{c3::c}}', back: 'extra', tags: 'new-tag' })).json.cards;
    assert.deepEqual(edited.map(x => x.ord), [0, 2]);
    assert.equal(edited[0].id, n.cards[0].id);
    assert.equal(edited[0].reviews, 1);
    assert.equal(edited[1].state, 'new');
    assert.ok(edited.every(x => x.front === '{{c1::a}} {{c3::c}}' && x.tags[0] === 'new-tag'));

    const rev = (await note(c, deck.id, { template: 'reverse', front: 'f', back: 'b' })).json;
    const basic = (await c('PUT', `/api/notes/${rev.noteId}`, { template: 'basic', front: 'f', back: 'b2' })).json.cards;
    assert.deepEqual(basic.map(x => [x.id, x.template]), [[rev.cards[0].id, 'basic']]);
    // The old per-card edit updates the whole note and keeps its type and tags.
    await c('PUT', `/api/decks/${deck.id}/cards/${n.cards[0].id}`, { front: '{{c1::A}} {{c3::C}}', back: '' });
    const after = (await c('GET', `/api/decks/${deck.id}/cards`)).json.filter(x => x.noteId === n.noteId);
    assert.deepEqual(after.map(x => [x.front, x.template, x.tags.join()]), [['{{c1::A}} {{c3::C}}', 'cloze', 'new-tag'], ['{{c1::A}} {{c3::C}}', 'cloze', 'new-tag']]);

    const other = await signedIn(srv.base, visitor());
    assert.equal((await other('PUT', `/api/notes/${n.noteId}`, { template: 'basic', front: 'x', back: 'y' })).status, 404);
  });

  test('suspended cards are left out until unsuspended; buried ones until tomorrow', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = await deckWithCards(c, 3);
    const ids = (await c('GET', `/api/decks/${deck.id}/cards`)).json.map(x => x.id);
    const ready = async () => (await c('GET', `/api/decks/${deck.id}/study`)).json.cards.map(x => x.id);

    assert.equal((await c('POST', '/api/cards/suspend', { ids: [ids[0]], suspended: true })).json.changed, 1);
    const bury = (await c('POST', '/api/cards/bury', { ids: [ids[1]], buried: true })).json;
    assert.equal(bury.buriedUntil, S.addStudyDays(Date.now(), 1, TZ));
    assert.deepEqual(await ready(), [ids[2]]);
    const d = (await c('GET', '/api/decks')).json[0];
    assert.deepEqual([d.newCount, d.suspendedCount], [1, 1]);
    const cards = (await c('GET', `/api/decks/${deck.id}/cards`)).json;
    assert.deepEqual([cards[0].suspended, cards[1].buriedUntil], [true, bury.buriedUntil]);

    await c('POST', '/api/cards/suspend', { ids: [ids[0]], suspended: false });
    await c('POST', '/api/cards/bury', { ids: [ids[1]], buried: false });
    assert.deepEqual(await ready(), ids);
    assert.equal((await c('POST', '/api/cards/suspend', { ids: [ids[0]] })).status, 400);
    const other = await signedIn(srv.base, visitor());
    assert.equal((await other('POST', '/api/cards/suspend', { ids, suspended: true })).json.changed, 0);
  });

  test('search finds one result per note, and matches tags', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = (await c('POST', '/api/decks', { name: 'Search' })).json;
    await note(c, deck.id, { template: 'reverse', front: 'zebra', back: 'striped horse', tags: 'savanna' });
    const find = async q => (await c('GET', '/api/search?q=' + q)).json.cards.map(x => x.front);
    assert.deepEqual(await find('zebra'), ['zebra']);
    assert.deepEqual(await find('savanna'), ['zebra']);
  });
});

describe('exam-aware pacing', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  // An exam at 10:00 on the study day `days` from today, so `days` study days are left before it.
  const examIn = (c, days) => c('POST', '/api/exams', { name: 'Final', examAt: S.addStudyDays(Date.now(), days, TZ) + 6 * S.HOUR });

  test('decks linked to an exam learn enough new cards a day to be ready for it', async () => {
    const c = await signedIn(srv.base, visitor());
    const exam = (await examIn(c, 5)).json;
    const deck = await deckWithCards(c, 300);
    await c('PUT', `/api/decks/${deck.id}`, { name: 'Deck', examId: exam.id });
    let d = (await c('GET', '/api/decks')).json[0];
    assert.deepEqual([d.newCount, d.newLimit, d.examPace.perDay, d.examPace.days], [60, 60, 60, 5]);
    assert.equal(d.examPace.examAt, exam.examAt);

    // Today's limit doesn't shrink as today's new cards are learnt.
    const queue = (await c('GET', `/api/decks/${deck.id}/study`)).json;
    assert.equal(queue.counts.new, 60);
    for (const card of queue.cards.slice(0, 10)) await answer(c, card.id, 3);
    d = (await c('GET', '/api/decks')).json[0];
    assert.deepEqual([d.newCount, d.examPace.perDay], [50, 60]);

    // A pace below the usual limit doesn't lower it; without an exam the usual limit applies.
    const small = await deckWithCards(c, 40, 'Small');
    await c('PUT', `/api/decks/${small.id}`, { name: 'Small', examId: exam.id });
    const s = (await c('GET', '/api/decks')).json.find(x => x.id === small.id);
    assert.deepEqual([s.examPace.perDay, s.newLimit, s.newCount], [8, 20, 20]);
    await c('PUT', `/api/decks/${deck.id}`, { name: 'Deck', examId: null });
    d = (await c('GET', '/api/decks')).json.find(x => x.id === deck.id);
    assert.deepEqual([d.examPace, d.newLimit, d.newCount], [null, 20, 10]);
  });

  test('exam prep: studied cards, weakest at exam time first, from a week before', async () => {
    const c = await signedIn(srv.base, visitor());
    const exam = (await examIn(c, 3)).json;
    const deck = (await c('POST', '/api/decks', { name: 'Prep', examId: exam.id })).json;
    await c('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: ['easy', 'good', 'again', 'unseen'].map(f => ({ front: f, back: f })) });
    const ids = Object.fromEntries((await c('GET', `/api/decks/${deck.id}/cards`)).json.map(x => [x.front, x.id]));
    await answer(c, ids.easy, 4);
    await answer(c, ids.good, 3);
    await answer(c, ids.good, 3);
    await answer(c, ids.again, 1);

    const prep = (await c('GET', `/api/exams/${exam.id}/prep`)).json;
    assert.deepEqual(prep.cards.map(x => x.front), ['again', 'good', 'easy']);
    assert.ok(prep.cards.every((x, i) => i === 0 || x.recallAtExam >= prep.cards[i - 1].recallAtExam));
    assert.ok(prep.cards[0].recallAtExam < 0.75 && prep.cards[2].recallAtExam > 0.9, JSON.stringify(prep.cards.map(x => x.recallAtExam)));
    assert.deepEqual([prep.studied, prep.unstudied], [3, 1]);

    const later = (await examIn(c, 10)).json;
    const closed = await c('GET', `/api/exams/${later.id}/prep`);
    assert.equal(closed.status, 409);
    assert.match(closed.json.error, /opens 7 days before/);
    const other = await signedIn(srv.base, visitor());
    assert.equal((await other('GET', `/api/exams/${exam.id}/prep`)).status, 404);
  });
});

describe('personal scheduling (FSRS)', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  const waitForJob = async c => {
    for (let i = 0; i < 300; i++) {
      const job = (await c('GET', '/api/settings/optimize')).json;
      if (job.status !== 'running') return job;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('optimisation did not finish');
  };

  test('target recall can be set within limits', async () => {
    const c = await signedIn(srv.base, visitor());
    assert.equal((await c('GET', '/api/settings')).json.desiredRetention, 0.9);
    assert.equal((await c('PUT', '/api/settings', { desiredRetention: 0.85 })).json.desiredRetention, 0.85);
    assert.equal((await c('PUT', '/api/settings', { desiredRetention: 0.5 })).status, 400);
    assert.equal((await c('PUT', '/api/settings', { desiredRetention: '0.9' })).status, 400);
  });

  test('answer time is recorded, capped at a minute', async () => {
    const c = await signedIn(srv.base, visitor());
    await deckWithCards(c, 2);
    const cards = (await c('GET', '/api/study')).json.cards;
    await answer(c, cards[0].id, 3, { durationMs: 5000 });
    await answer(c, cards[1].id, 3, { durationMs: 10 * 60 * 1000 });
    assert.equal((await answer(c, cards[1].id, 3, { durationMs: -1 })).status, 400);
    const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
    const durations = db.prepare('SELECT duration_ms FROM reviews WHERE card_id IN (?, ?) ORDER BY id').all(cards[0].id, cards[1].id).map(r => r.duration_ms);
    db.close();
    assert.deepEqual(durations, [5000, 60000]);
  });

  test('optimising needs enough history', async () => {
    const c = await signedIn(srv.base, visitor());
    assert.equal((await c('POST', '/api/settings/optimize')).status, 202);
    const job = await waitForJob(c);
    assert.equal(job.status, 'done');
    assert.equal(job.result.accepted, false);
    assert.equal(job.result.reason, 'not-enough-reviews');
  });

  test('optimising fits parameters to a long history, and can be reset', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = await deckWithCards(c, 400);
    const me = { id: userIdOf(srv, c) };
    const ids = (await c('GET', `/api/decks/${deck.id}/cards`)).json.map(x => x.id);
    // A synthetic learner whose memories last clearly longer than the FSRS defaults expect.
    // The cards held back for testing are picked by their (random) ids, so the difference
    // has to show on any fifth of them: with a learner only slightly unlike the defaults,
    // even the true parameters lose to the defaults on about 1 split in 20.
    let seed = 7;
    const rand = () => ((seed = Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x9e3779b9 | 0) >>> 0) / 2 ** 32;
    const truth = S.DEFAULT_PARAMS.slice(); truth[2] = 8; truth[8] = 2.2; truth[10] = 1.4;
    const db = new Database(path.join(srv.dataDir, 'data.db'));
    const insert = db.prepare(`INSERT INTO reviews (card_id, user_id, rating, kind, prev_interval, new_interval, ts) VALUES (?, ?, ?, ?, 0, 0, ?)`);
    const start = Date.now() - 400 * S.DAY;
    db.transaction(() => {
      for (const id of ids) {
        let ts = start + Math.floor(rand() * 30) * S.DAY, s = null, d = null;
        for (let k = 0; k < 6; k++) {
          let rating;
          if (s === null) { rating = 3; s = S.model.initStability(truth, 3); d = S.model.initDifficulty(truth, 3); }
          else {
            const r = S.model.retrievability((ts - prev) / S.DAY, s);
            rating = rand() < r ? 3 : 1;
            s = rating === 1 ? S.model.forgetStability(truth, d, s, r) : S.model.recallStability(truth, d, s, r, rating);
            d = S.model.nextDifficulty(truth, d, rating);
          }
          insert.run(id, me.id, rating, k ? 'review' : 'new', ts);
          var prev = ts;
          ts += Math.max(1, Math.round(s * (0.7 + rand() * 0.6))) * S.DAY;
        }
      }
    })();
    db.close();

    const settings = (await c('GET', '/api/settings')).json;
    assert.ok(settings.optimizableReviews >= settings.minOptimizeReviews);
    assert.equal(settings.fsrsParams, null);
    await c('POST', '/api/settings/optimize');
    const job = await waitForJob(c);
    assert.equal(job.status, 'done');
    assert.ok(job.result.reviews >= 400);
    assert.equal(job.result.accepted, true, JSON.stringify(job.result));
    assert.ok(job.result.lossAfter < job.result.lossBefore);
    const fitted = (await c('GET', '/api/settings')).json;
    assert.equal(fitted.fsrsParams.length, 19);
    assert.ok(fitted.fsrsOptimizedAt);
    const reset = (await c('DELETE', '/api/settings/optimize')).json;
    assert.equal(reset.fsrsParams, null);
  });
});

describe('data integrity', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('deleting cards keeps the study history', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = await deckWithCards(c, 2);
    const cards = (await c('GET', '/api/study')).json.cards;
    await answer(c, cards[0].id, 3);
    await answer(c, cards[1].id, 3);
    await c('DELETE', `/api/decks/${deck.id}/cards/${cards[0].id}`);
    await c('DELETE', `/api/decks/${deck.id}`);
    assert.equal((await c('GET', '/api/stats')).json.totalReviews, 2);
  });

  test('card order stays stable after studying', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = await deckWithCards(c, 8);
    const before = (await c('GET', `/api/decks/${deck.id}/cards`)).json.map(x => x.id);
    for (const [i, r] of [[0, 4], [3, 1], [5, 2]]) await answer(c, before[i], r);
    const after = (await c('GET', `/api/decks/${deck.id}/cards`)).json.map(x => x.id);
    assert.deepEqual(after, before);
  });

  test('import is all or nothing', async () => {
    const c = await signedIn(srv.base, visitor());
    const bad = await c('POST', '/api/decks/import', { name: 'Bad', cards: [{ front: 'ok', back: 'ok' }, { front: 5, back: 'x' }] });
    assert.equal(bad.status, 400);
    assert.equal((await c('GET', '/api/decks')).json.length, 0);
    const good = await c('POST', '/api/decks/import', { name: 'Good', cards: [{ front: 'a', back: 'b' }, { front: '', back: 'skipped' }] });
    assert.equal(good.status, 200);
    assert.equal(good.json.created, 1);
    assert.equal(good.json.deck.cardCount, 1);
  });

  test('search: wildcards are literal; case and accents are ignored', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = (await c('POST', '/api/decks', { name: 'Food' })).json;
    await c('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: [
      { front: 'Crème brûlée', back: 'dessert' }, { front: '100% juice', back: 'drink' }, { front: 'plain', back: 'water' },
    ] });
    const find = async q => (await c('GET', '/api/search?q=' + encodeURIComponent(q))).json.cards.map(x => x.front);
    assert.deepEqual(await find('CREME BRULEE'), ['Crème brûlée']);
    assert.deepEqual(await find('%'), ['100% juice']);
    assert.deepEqual(await find('_'), []);
  });

  test('deleting an exam unlinks its decks', async () => {
    const c = await signedIn(srv.base, visitor());
    const exam = (await c('POST', '/api/exams', { name: 'Final', examAt: Date.now() + S.DAY })).json;
    const deck = (await c('POST', '/api/decks', { name: 'Linked', examId: exam.id })).json;
    assert.equal(deck.examId, exam.id);
    await c('DELETE', `/api/exams/${exam.id}`);
    assert.equal((await c('GET', '/api/decks')).json[0].examId, null);
  });

  test('bulk move, reset and delete only touch your own cards', async () => {
    const a = await signedIn(srv.base, visitor());
    const b = await signedIn(srv.base, visitor());
    const deckA = await deckWithCards(a, 3, 'A');
    const otherA = (await a('POST', '/api/decks', { name: 'A2' })).json;
    const deckB = await deckWithCards(b, 1, 'B');
    const idsA = (await a('GET', `/api/decks/${deckA.id}/cards`)).json.map(x => x.id);
    const [idB] = (await b('GET', `/api/decks/${deckB.id}/cards`)).json.map(x => x.id);

    await answer(a, idsA[0], 4);
    assert.equal((await a('POST', '/api/cards/reset', { ids: [idsA[0], idB] })).json.reset, 1);
    assert.equal((await a('GET', `/api/decks/${deckA.id}/cards`)).json[0].state, 'new');
    assert.equal((await a('POST', '/api/cards/move', { ids: [idsA[1], idB], deckId: otherA.id })).json.moved, 1);
    assert.equal((await a('POST', '/api/cards/move', { ids: [idsA[1]], deckId: deckB.id })).status, 404);
    assert.equal((await a('POST', '/api/cards/delete', { ids: [idsA[2], idB] })).json.deleted, 1);
    assert.equal((await b('GET', `/api/decks/${deckB.id}/cards`)).json.length, 1);
  });
});

describe('account', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  test('sign out other devices ends the others', async () => {
    const account = srv.tidal.addAccount();
    const a = await signedIn(srv.base, visitor(), account);
    const other = await signedIn(srv.base, visitor(), account);
    assert.equal((await other('GET', '/api/me')).json.account.id, account.id);
    assert.equal((await a('POST', '/api/account/sign-out-others')).json.signedOut, 1);
    assert.equal((await other('GET', '/api/me')).json.account, null);
    assert.equal((await other('GET', '/api/decks')).status, 401);
    assert.equal((await a('GET', '/api/me')).json.account.id, account.id);
  });

  test('deleting the data empties the account and keeps the sign-in', async () => {
    const a = await signedIn(srv.base, visitor());
    await deckWithCards(a, 3);
    assert.equal((await a('DELETE', '/api/account', { confirm: 'delete' })).status, 400);
    assert.equal((await a('GET', '/api/decks')).json.length, 1);
    assert.equal((await a('DELETE', '/api/account', { confirm: 'DELETE' })).status, 200);
    assert.equal((await a('GET', '/api/me')).json.account.id, a.account.id);
    assert.deepEqual((await a('GET', '/api/decks')).json, []);
    const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE tidal_account_id = ?').get(a.account.id).n, 1);
    db.close();
  });
});

describe('AI through Tidal', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(async () => { await srv.stop(); });
  afterEach(() => { srv.tidal.aiHandler = null; });

  async function clozeCard(c) {
    const deck = (await c('POST', '/api/decks', { name: 'Geography' })).json;
    const note = (await c('POST', `/api/decks/${deck.id}/notes`, { template: 'cloze', front: 'The {{c1::Nile}} is in Africa' })).json;
    return { deck, card: note.cards[0] };
  }
  const explainOf = (c, card) => c('POST', `/api/cards/${card.id}/explain`);

  test('explain asks Tidal with tier fast and maxTokens 2000, and returns its text', async () => {
    const c = await signedIn(srv.base, visitor());
    const { card } = await clozeCard(c);
    const before = srv.tidal.aiSeen.length;
    const r = await explainOf(c, card);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.explanation, '**Because** of how "The […] is in Africa" works.');   // the cloze is hidden in the question
    const seen = srv.tidal.aiSeen.slice(before);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].accountId, c.account.id);
    assert.deepEqual(Object.keys(seen[0].body).sort(), ['content', 'maxTokens', 'tier']);
    assert.equal(seen[0].body.tier, 'fast');
    assert.equal(seen[0].body.maxTokens, 2000);
    assert.equal(seen[0].body.content.length, 1);
    assert.equal(seen[0].body.content[0].type, 'text');
    assert.match(seen[0].body.content[0].text, /Explain the answer/);
    assert.equal(seen[0].headers.authorization, `Bearer ${srv.tidal.key}`);
    const other = await signedIn(srv.base, visitor());
    assert.equal((await explainOf(other, card)).status, 404);
  });

  test("generate makes cards from Tidal's JSON answer", async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = (await c('POST', '/api/decks', { name: 'Cells' })).json;
    const before = srv.tidal.aiSeen.length;
    const r = await c('POST', `/api/decks/${deck.id}/generate`, { mode: 'notes', input: 'Mitochondria make ATP.', count: 2 });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.cards, [{ front: 'Mitochondria', back: 'Makes ATP.' }, { front: 'Ribosome', back: 'Makes proteins.' }]);
    const seen = srv.tidal.aiSeen.slice(before);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].body.tier, 'fast');
    assert.equal(seen[0].body.maxTokens, 12000);
    assert.deepEqual(seen[0].body.content.map(p => p.type), ['text']);   // text only: no pictures are sent
  });

  test('every answer of Tidal has its own words, and nothing else of Tidal reaches the page', async () => {
    const c = await signedIn(srv.base, visitor());
    const { card } = await clozeCard(c);
    const cases = [
      [{ status: 409, body: { error: 'no_key' } }, 400, 'Add your AI key in Tidal.'],
      [{ status: 422, body: { error: 'refused' } }, 502, "The AI wouldn't answer that."],
      [{ status: 422, body: { error: 'too_long' } }, 502, 'The explanation was too long. Try again.'],
      [{ status: 429, body: { error: 'busy' } }, 429, "You've used your AI requests for this hour. Try again later."],
      [{ status: 502, body: { error: 'provider', message: 'Anthropic refused your AI key. Check it in Tidal.' } }, 502, 'Anthropic refused your AI key. Check it in Tidal.'],
      [{ status: 502, body: { error: 'provider', message: 'Anthropic is busy. Try again in a minute.' } }, 502, 'Anthropic is busy. Try again in a minute.'],
      [{ status: 502, body: { error: 'provider', message: 'sk-ant-secret something else' } }, 502, "Anthropic didn't answer properly."],
      [{ status: 502, body: { error: 'provider' } }, 502, "Anthropic didn't answer properly."],
      [{ status: 404, body: { error: 'not_found' } }, 503, "AI isn't set up on this server."],
      [{ status: 503, body: { error: 'not_set_up' } }, 503, "AI isn't set up on this server."],
      [{ status: 504, body: { error: 'timeout' } }, 504, 'The AI provider took too long to respond. Try again.'],
      [{ status: 400, body: { error: 'bad_request', message: 'text must not be empty' } }, 502, "Couldn't make that. Try again."],
      [{ status: 413, body: { error: 'too_large' } }, 502, "Couldn't make that. Try again."],
      [{ status: 401, body: { error: 'unknown_grant' } }, 502, 'Tidal can’t be reached right now.'],
      [{ status: 403, body: { error: 'grant_ended', reason: 'pending' } }, 502, 'Tidal can’t be reached right now.'],
      [{ status: 500, body: { error: 'x' } }, 502, "Couldn't make that. Try again."],
    ];
    for (const [answer, status, message] of cases) {
      srv.tidal.aiHandler = () => answer;
      const r = await explainOf(c, card);
      assert.equal(r.status, status, `${answer.status} ${JSON.stringify(answer.body)} -> ${r.text}`);
      assert.equal(r.json.error, message, `${answer.status}`);
    }
    assert.equal((await c('GET', '/api/me')).status, 200, 'a bare 401 or a pending 403 must not sign anyone out');
  });

  test('too_long has its own words for explain and for generate', async () => {
    const c = await signedIn(srv.base, visitor());
    const { deck, card } = await clozeCard(c);
    srv.tidal.aiHandler = () => ({ status: 422, body: { error: 'too_long' } });
    const e = await explainOf(c, card);
    assert.equal(e.status, 502);
    assert.equal(e.json.error, 'The explanation was too long. Try again.');
    const g = await c('POST', `/api/decks/${deck.id}/generate`, { mode: 'topic', input: 'Cells' });
    assert.equal(g.status, 502);
    assert.equal(g.json.error, 'The answer was too long. Try asking for fewer cards.');
  });

  test('Tidal 409 gives 400 "Add your AI key in Tidal." for generate too', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = (await c('POST', '/api/decks', { name: 'No key' })).json;
    srv.tidal.aiHandler = () => ({ status: 409, body: { error: 'no_key' } });
    const r = await c('POST', `/api/decks/${deck.id}/generate`, { mode: 'topic', input: 'Cells' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'Add your AI key in Tidal.');
  });

  test('an empty answer or one with no cards is reported, not passed on', async () => {
    const c = await signedIn(srv.base, visitor());
    const { deck, card } = await clozeCard(c);
    srv.tidal.aiHandler = () => ({ text: '   ' });
    assert.equal((await explainOf(c, card)).json.error, 'The AI provider sent back an empty answer. Try again.');
    srv.tidal.aiHandler = () => ({ text: 'no json here' });
    assert.equal((await c('POST', `/api/decks/${deck.id}/generate`, { mode: 'topic', input: 'Cells' })).json.error, 'Model returned no valid cards. Try different input.');
  });

  test('Tidal ending the grant signs the account out, as its other calls do', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const { card } = await clozeCard(c);
    srv.tidal.endGrants(account.id, 'revoked');
    const r = await explainOf(c, card);
    assert.equal(r.status, 401);
    const last = srv.tidal.calls.at(-1);
    assert.equal(last.route, 'ai');
    assert.equal(last.status, 403);
    assert.equal((await c('GET', '/api/decks')).status, 401);
  });

  test('an ended grant that the account has already replaced does not sign it out', async () => {
    const account = srv.tidal.addAccount();
    const c = await signedIn(srv.base, visitor(), account);
    const { card } = await clozeCard(c);
    // While the call is out, the account signs in again (a new grant); then Tidal reports the old one ended.
    srv.tidal.aiHandler = async () => {
      await signedIn(srv.base, visitor(), account);
      return { status: 403, body: { error: 'grant_ended', reason: 'revoked' } };
    };
    const r = await explainOf(c, card);
    assert.equal(r.status, 502);
    assert.equal((await c('GET', '/api/decks')).status, 200);
  });

  test('an AI call Tidal never answers gives the timeout copy', async () => {
    const tidal = await startFakeTidal();
    const slow = await startServer({ TIDAL_AI_WAIT_MS: '300' }, tempDir(), { tidal });
    try {
      const c = await signedIn(slow.base, visitor());
      const { card } = await clozeCard(c);
      tidal.aiHandler = () => new Promise(() => {});
      const r = await explainOf(c, card);
      assert.equal(r.status, 504);
      assert.equal(r.json.error, 'The AI provider took too long to respond. Try again.');
      assert.match(slow.output(), /Tidal AI request failed: no answer in time\./);
    } finally { await slow.stop(); await tidal.close(); }
  });

  test('Tidal down is "Tidal can’t be reached right now."', async () => {
    const tidal = await startFakeTidal();
    const gone = await startServer({}, tempDir(), { tidal });
    try {
      const g = await signedIn(gone.base, visitor());
      const { card: gc } = await clozeCard(g);
      await tidal.close();
      const r = await explainOf(g, gc);
      assert.equal(r.status, 502);
      assert.equal(r.json.error, 'Tidal can’t be reached right now.');
    } finally { await gone.stop(); }
  });

  test('PUT and DELETE /api/settings/api-key are gone (404)', async () => {
    const c = await signedIn(srv.base, visitor());
    assert.equal((await c('PUT', '/api/settings/api-key', { apiKey: 'sk-ant-good-key', provider: 'anthropic' })).status, 404);
    assert.equal((await c('DELETE', '/api/settings/api-key')).status, 404);
  });

  test('GET /api/settings has no hasKey or provider', async () => {
    const c = await signedIn(srv.base, visitor());
    const settings = (await c('GET', '/api/settings')).json;
    assert.equal('hasKey' in settings, false);
    assert.equal('provider' in settings, false);
    assert.equal(settings.newPerDay, 20);
  });

  test('migration 12 empties api_key_enc and api_provider, and leaves the columns', async () => {
    const dir = tempDir();
    const first = await startServer({}, dir);
    await signedIn(first.base, visitor());
    await first.stop();
    const db = new Database(path.join(dir, 'data.db'));
    db.pragma('user_version = 11');
    db.prepare("UPDATE users SET api_key_enc = 'saved-key', api_provider = 'openai'").run();
    db.close();
    const second = await startServer({}, dir);
    await second.stop();
    const check = new Database(path.join(dir, 'data.db'), { readonly: true });
    assert.equal(check.pragma('user_version', { simple: true }), 12);
    assert.deepEqual(check.prepare('SELECT api_key_enc, api_provider FROM users').all(), [{ api_key_enc: null, api_provider: 'anthropic' }]);
    check.close();
  });
});

describe('upgrading an old database', () => {
  test('migrates the May 2026 schema, keeping everything and backing it up first', async () => {
    const dir = tempDir();
    const old = new Database(path.join(dir, 'data.db'));
    old.pragma('journal_mode = WAL');
    old.exec(`
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL, api_key_enc TEXT, api_provider TEXT NOT NULL DEFAULT 'anthropic');
      CREATE TABLE decks (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL, last_studied INTEGER, exam_id TEXT, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE);
      CREATE TABLE cards (id TEXT PRIMARY KEY, deck_id TEXT NOT NULL, front TEXT NOT NULL, back TEXT NOT NULL, created_at INTEGER NOT NULL,
        ease REAL NOT NULL DEFAULT 2.5, interval INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0, reviews INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0, last_review INTEGER, FOREIGN KEY (deck_id) REFERENCES decks(id) ON DELETE CASCADE);
      CREATE TABLE exams (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, location TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '', exam_at INTEGER NOT NULL, duration_min INTEGER, created_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE);
      CREATE TABLE reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id TEXT NOT NULL, user_id INTEGER NOT NULL, rating INTEGER NOT NULL,
        prev_interval INTEGER NOT NULL, new_interval INTEGER NOT NULL, ts INTEGER NOT NULL,
        FOREIGN KEY (card_id) REFERENCES cards(id) ON DELETE CASCADE, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE);
      CREATE TABLE sessions (sid TEXT NOT NULL PRIMARY KEY, sess JSON NOT NULL, expire TEXT NOT NULL);
    `);
    const t = Date.now() - 5 * S.DAY;
    old.prepare("INSERT INTO config VALUES ('session_secret', 'x'), ('enc_key', 'y')").run();
    const oldHash = bcrypt.hashSync('old-password-123', 10);
    old.prepare('INSERT INTO users (id, username, password_hash, created_at, api_key_enc) VALUES (1, ?, ?, ?, ?)')
      .run('Owner', oldHash, t, 'secret');
    old.prepare("INSERT INTO exams VALUES ('e1', 1, 'Midterm', '', '', ?, 90, ?)").run(t + 30 * S.DAY, t);
    old.prepare("INSERT INTO decks VALUES ('d1', 1, 'Bio', '', ?, ?, 'e1'), ('d2', 1, 'Orphan link', '', ?, NULL, 'gone')").run(t, t, t);
    old.prepare(`INSERT INTO cards (id, deck_id, front, back, created_at, interval, due, reviews, lapses) VALUES
      ('new1', 'd1', 'never seen', 'a', ?, 0, 0, 0, 0),
      ('rev1', 'd1', 'reviewed',   'b', ?, 6, ?, 3, 0),
      ('lap1', 'd1', 'forgotten',  'c', ?, 0, ?, 4, 1)`).run(t, t, t + S.DAY, t, t);
    old.prepare('INSERT INTO reviews (card_id, user_id, rating, prev_interval, new_interval, ts) VALUES (?, 1, ?, ?, ?, ?)')
      .run('rev1', 3, 0, 1, t + 1000);   // first-ever answer: previous interval 0
    old.prepare('INSERT INTO reviews (card_id, user_id, rating, prev_interval, new_interval, ts) VALUES (?, 1, ?, ?, ?, ?)')
      .run('lap1', 1, 6, 0, t + 2000);
    old.prepare("INSERT INTO sessions VALUES ('s1', '{}', '2099-01-01')").run();
    old.close();

    const srv = await startServer({}, dir);
    try {
      const c = await signedIn(srv.base, visitor(), srv.tidal.admin);   // the one old account is the admin's
      const decks = (await c('GET', '/api/decks')).json;
      assert.equal(decks.find(d => d.id === 'd1').examId, 'e1');
      assert.equal(decks.find(d => d.id === 'd2').examId, null);
      assert.equal((await c('GET', '/api/stats')).json.totalReviews, 2);
    } finally { await srv.stop(); }

    const db = new Database(path.join(dir, 'data.db'), { readonly: true });
    assert.ok(db.pragma('user_version', { simple: true }) >= 3);
    const states = Object.fromEntries(db.prepare('SELECT id, state, interval FROM cards').all().map(r => [r.id, [r.state, r.interval]]));
    assert.deepEqual(states, { new1: ['new', 0], rev1: ['review', 6], lap1: ['relearning', 1] });
    // Reviewed cards get an FSRS memory state (from their history); new ones don't.
    const memory = Object.fromEntries(db.prepare('SELECT id, stability, difficulty FROM cards').all().map(r => [r.id, r]));
    assert.equal(memory.new1.stability, null);
    for (const id of ['rev1', 'lap1']) {
      assert.ok(memory[id].stability > 0, id);
      assert.ok(memory[id].difficulty >= 1 && memory[id].difficulty <= 10, id);
    }
    assert.deepEqual(db.prepare('SELECT kind FROM reviews ORDER BY id').all().map(r => r.kind), ['learning', 'review']);
    // Every existing card becomes a basic note of its own.
    assert.deepEqual(db.prepare('SELECT DISTINCT note_id = id AS same, template, ord, suspended FROM cards').all(),
      [{ same: 1, template: 'basic', ord: 0, suspended: 0 }]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM config WHERE key IN ('session_secret', 'enc_key')").get().n, 0);
    assert.equal(db.prepare('SELECT api_key_enc FROM users').get().api_key_enc, null);
    assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash, oldHash);   // signing in through Tidal leaves it alone
    db.close();

    const backups = fs.readdirSync(path.join(dir, 'backups'));
    assert.ok(backups.some(f => f.startsWith('pre-migration-v0-')), backups.join());
    assert.ok(backups.some(f => f.startsWith('daily-')), backups.join());
    const backup = new Database(path.join(dir, 'backups', backups.find(f => f.startsWith('pre-migration'))), { readonly: true });
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM cards').get().n, 3);
    assert.equal(backup.prepare("SELECT COUNT(*) AS n FROM config WHERE key = 'enc_key'").get().n, 0);
    backup.close();
  });
});
