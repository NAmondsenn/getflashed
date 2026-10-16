// Unit tests for the shared spaced-repetition scheduler.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../public/scheduler.js');

const tz = 'Europe/London';
const now = Date.UTC(2026, 9, 16, 11, 0);          // Fri 16 Oct 2026, 12:00 London (BST)
const fixed = { tz, rng: () => 0.5 };               // no fuzz
const local = (ts, zone = tz) => new Date(ts).toLocaleString('sv-SE', { timeZone: zone });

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
  const card = { state: 'new' };
  const labels = [1, 2, 3, 4].map(r => S.formatInterval(S.preview(card, r, now, tz), now));
  assert.deepEqual(labels, ['1m', '6m', '10m', '4d']);
});

test('learning steps lead to graduation, due at the start of a later study day', () => {
  let c = S.schedule({ state: 'new' }, 3, now, fixed);
  assert.equal(c.state, 'learning');
  assert.equal(c.step, 1);
  assert.equal(c.kind, 'new');
  c = S.schedule(c, 3, c.due, fixed);
  assert.equal(c.state, 'review');
  assert.equal(c.interval, 1);
  assert.equal(local(c.due), '2026-10-17 04:00:00');
});

test('Again on a learning card restarts the steps', () => {
  const c = S.schedule({ state: 'learning', step: 1 }, 1, now, fixed);
  assert.equal(c.step, 0);
  assert.equal(c.due - now, 60 * 1000);
});

test('review intervals grow, and Hard < Good < Easy', () => {
  const card = { state: 'review', interval: 10, ease: 2.5, due: S.studyDayStart(now, tz) };
  const [hard, good, easy] = [2, 3, 4].map(r => S.schedule(card, r, now, fixed).interval);
  assert.ok(hard > 10 && hard < good && good < easy, `${hard} ${good} ${easy}`);
  assert.equal(good, 25);
});

test('forgetting a review card: lapse, ease drops, relearn, restart at one day', () => {
  const card = { state: 'review', interval: 30, ease: 2.5, lapses: 0, due: S.studyDayStart(now, tz) };
  const lapsed = S.schedule(card, 1, now, fixed);
  assert.equal(lapsed.state, 'relearning');
  assert.equal(lapsed.lapses, 1);
  assert.equal(lapsed.ease, 2.3);
  assert.equal(lapsed.kind, 'review');
  const relearned = S.schedule(lapsed, 3, lapsed.due, fixed);
  assert.equal(relearned.state, 'review');
  assert.equal(relearned.interval, 1);
});

test('ease never drops below the minimum', () => {
  let c = { state: 'review', interval: 5, ease: 1.35, due: S.studyDayStart(now, tz) };
  c = S.schedule(c, 2, now, fixed);
  assert.equal(c.ease, S.CONFIG.minEase);
});

test('late answers earn some of the extra time', () => {
  const onTime = { state: 'review', interval: 10, ease: 2.5, due: S.studyDayStart(now, tz) };
  const late = { ...onTime, due: S.addStudyDays(now, -10, tz) };
  assert.ok(S.schedule(late, 3, now, fixed).interval > S.schedule(onTime, 3, now, fixed).interval);
});

test('fuzz stays within about 5% and only applies to longer intervals', () => {
  const card = { state: 'review', interval: 40, ease: 2.5, due: S.studyDayStart(now, tz) };
  const base = S.schedule(card, 3, now, fixed).interval;
  for (const r of [0, 0.25, 0.75, 0.999]) {
    const ivl = S.schedule(card, 3, now, { tz, rng: () => r }).interval;
    assert.ok(Math.abs(ivl - base) <= Math.round(base * 0.05), `${ivl} vs ${base}`);
  }
  const young = { state: 'review', interval: 1, ease: 2.5, due: S.studyDayStart(now, tz) };
  assert.equal(S.schedule(young, 2, now, { tz, rng: () => 0 }).interval, 2);
});

test('interval labels', () => {
  assert.equal(S.formatInterval({ state: 'review', interval: 45 }, now), '1.5mo');
  assert.equal(S.formatInterval({ state: 'review', interval: 730 }, now), '2y');
  assert.equal(S.formatInterval({ state: 'learning', due: now + 90 * 60 * 1000 }, now), '2h');
});

test('rejects unknown time zones', () => {
  assert.equal(S.isValidTimeZone('Europe/London'), true);
  assert.equal(S.isValidTimeZone('Mars/Olympus_Mons'), false);
});
