// Unit tests for the shared spaced-repetition scheduler (FSRS-5 with learning steps).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../public/scheduler.js');

const tz = 'Europe/London';
const now = Date.UTC(2026, 9, 16, 11, 0);          // Fri 16 Oct 2026, 12:00 London (BST)
const fixed = { tz, rng: () => 0.5 };               // no fuzz
const local = (ts, zone = tz) => new Date(ts).toLocaleString('sv-SE', { timeZone: zone });
const reviewCard = (stability, daysSince, extra = {}) => ({
  state: 'review', stability, difficulty: 5, interval: Math.round(stability),
  lastReview: now - daysSince * S.DAY, due: S.studyDayStart(now, tz), ...extra,
});

test('a study day runs from 04:00 to 04:00 local time', () => {
  assert.equal(S.dayKey(Date.UTC(2026, 9, 16, 2, 59), tz), '2026-10-15');   // 03:59 BST
  assert.equal(S.dayKey(Date.UTC(2026, 9, 16, 3, 0), tz), '2026-10-16');    // 04:00 BST
  assert.equal(local(S.studyDayStart(now, tz)), '2026-10-16 04:00:00');
});

test('study days follow the learner\'s time zone, not UTC', () => {
  const sevenAmSydney = Date.UTC(2026, 9, 15, 20, 0);   // 07:00 on 16 Oct in Sydney, still 15 Oct in UTC
  assert.equal(S.dayKey(sevenAmSydney, 'Australia/Sydney'), '2026-10-16');
});

test('day arithmetic survives daylight-saving changes', () => {
  const beforeEnd = Date.UTC(2026, 9, 24, 12);           // London clocks go back on 25 Oct
  assert.equal(local(S.addStudyDays(beforeEnd, 1, tz)), '2026-10-25 04:00:00');
  assert.equal(local(S.addStudyDays(beforeEnd, 2, tz)), '2026-10-26 04:00:00');
  const ny = 'America/New_York';
  const beforeStart = Date.UTC(2026, 2, 7, 17);           // New York springs forward on 8 Mar
  assert.equal(local(S.addStudyDays(beforeStart, 1, ny), ny), '2026-03-08 04:00:00');
  assert.equal(local(S.addStudyDays(beforeStart, -30, ny), ny), '2026-02-05 04:00:00');
});

test('new cards: each button does something different', () => {
  const labels = [1, 2, 3, 4].map(r => S.formatInterval(S.preview({ state: 'new' }, r, now, tz), now));
  assert.deepEqual(labels, ['1 min', '6 min', '10 min', '16 days']);
});

test('the first answer sets the memory state from the FSRS defaults', () => {
  const w = S.DEFAULT_PARAMS;
  for (const g of [1, 2, 3, 4]) {
    const c = S.schedule({ state: 'new' }, g, now, fixed);
    assert.equal(c.stability, w[g - 1]);
    assert.ok(c.difficulty >= 1 && c.difficulty <= 10);
    assert.equal(c.kind, 'new');
  }
  // Harder first answers mean higher difficulty.
  const d = g => S.schedule({ state: 'new' }, g, now, fixed).difficulty;
  assert.ok(d(1) > d(2) && d(2) > d(3) && d(3) > d(4));
});

test('learning steps lead to graduation, due at the start of a later study day', () => {
  let c = S.schedule({ state: 'new' }, 3, now, fixed);
  assert.equal(c.state, 'learning');
  assert.equal(c.step, 1);
  c = S.schedule({ ...c, lastReview: now }, 3, c.due, fixed);
  assert.equal(c.state, 'review');
  assert.ok(c.interval >= 1);
  assert.equal(new Date(c.due).toLocaleTimeString('en-GB', { timeZone: tz }), '04:00:00');
});

test('recall is 90% when a card falls due, and intervals hit the target recall', () => {
  const card = reviewCard(10, 10);
  assert.ok(Math.abs(S.retrievability(card, now) - 0.9) < 1e-9);
  assert.equal(S.intervalFor(10), 10);
  assert.ok(S.intervalFor(10, 0.8) > 10);
  assert.ok(S.intervalFor(10, 0.95) < 10);
});

test('review intervals grow, and Hard < Good < Easy', () => {
  const card = reviewCard(10, 10);
  const [hard, good, easy] = [2, 3, 4].map(r => S.schedule(card, r, now, fixed).interval);
  assert.ok(hard < good && good < easy, `${hard} ${good} ${easy}`);
  assert.ok(good > 10);
  const stable = S.schedule(card, 3, now, fixed).stability;
  assert.ok(stable > 10);
});

test('forgetting a review card: lapse, stability drops, relearn, back to review', () => {
  const card = reviewCard(30, 30, { lapses: 0 });
  const lapsed = S.schedule(card, 1, now, fixed);
  assert.equal(lapsed.state, 'relearning');
  assert.equal(lapsed.lapses, 1);
  assert.ok(lapsed.stability < 30);
  assert.ok(lapsed.difficulty > 5);
  assert.equal(lapsed.kind, 'review');
  const relearned = S.schedule({ ...lapsed, lastReview: now }, 3, lapsed.due, fixed);
  assert.equal(relearned.state, 'review');
  assert.ok(relearned.interval >= 1 && relearned.interval < 30);
});

test('answering late, when recall had dropped, grows stability more', () => {
  const onTime = S.schedule(reviewCard(10, 10), 3, now, fixed).stability;
  const late   = S.schedule(reviewCard(10, 30), 3, now, fixed).stability;
  assert.ok(late > onTime, `${late} vs ${onTime}`);
});

test('same-day answers only nudge stability', () => {
  const card = reviewCard(5, 0, { lastReview: now - 60 * 60 * 1000 });
  const good = S.schedule(card, 3, now, fixed).stability;
  assert.ok(Math.abs(good - 5) / 5 < 0.5);
});

test('a target recall and an exam date change the interval', () => {
  const card = reviewCard(10, 10);
  const at = retention => S.schedule(card, 3, now, { ...fixed, retention }).interval;
  assert.ok(at(0.8) > at(0.9) && at(0.9) > at(0.95));
  const dueBy = S.addStudyDays(now, 3, tz);
  const capped = S.schedule(card, 3, now, { ...fixed, dueBy });
  assert.equal(capped.interval, 3);
  assert.equal(capped.due, dueBy);
  // An exam tomorrow doesn't force a review today.
  const tomorrow = S.schedule(card, 3, now, { ...fixed, dueBy: S.studyDayStart(now, tz) });
  assert.ok(tomorrow.interval > 1);
});

test('fuzz stays within Anki\'s ranges', () => {
  const card = reviewCard(40, 40);
  const base = S.schedule(card, 3, now, fixed).interval;
  for (const r of [0, 0.25, 0.75, 0.999]) {
    const ivl = S.schedule(card, 3, now, { tz, rng: () => r }).interval;
    assert.ok(Math.abs(ivl - base) <= Math.ceil(base * 0.08), `${ivl} vs ${base}`);
  }
});

test('replaying a history gives the same memory state as answering step by step', () => {
  const answers = [{ rating: 3, ts: now }, { rating: 3, ts: now + 600e3 }, { rating: 2, ts: now + 4 * S.DAY }, { rating: 3, ts: now + 12 * S.DAY }];
  let card = { state: 'new' };
  for (const { rating, ts } of answers) card = { ...S.schedule(card, rating, ts, fixed), lastReview: ts };
  const replayed = S.replay(answers, tz);
  assert.ok(Math.abs(replayed.stability - card.stability) < 1e-9);
  assert.ok(Math.abs(replayed.difficulty - card.difficulty) < 1e-9);
  assert.equal(S.replay([], tz), null);
});

test('interval labels', () => {
  assert.equal(S.formatInterval({ state: 'review', interval: 45 }, now), '1.5 months');
  assert.equal(S.formatInterval({ state: 'review', interval: 730 }, now), '2 years');
  assert.equal(S.formatInterval({ state: 'learning', due: now + 90 * 60 * 1000 }, now), '2 hours');
  assert.equal(S.formatInterval({ state: 'review', interval: 1 }, now), '1 day');
  assert.equal(S.formatInterval({ state: 'review', interval: 30 }, now), '1 month');
  assert.equal(S.formatInterval({ state: 'learning', due: now + 60 * 60 * 1000 }, now), '1 hour');
});

test('rejects unknown time zones', () => {
  assert.equal(S.isValidTimeZone('Europe/London'), true);
  assert.equal(S.isValidTimeZone('Mars/Olympus_Mons'), false);
});
