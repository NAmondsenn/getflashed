// Spaced-repetition scheduling, shared by the server (which stores the result) and the
// browser (which previews intervals on the rating buttons and re-queues cards during a
// session). SM-2 with Anki-style learning steps. Reviews fall due at the start of a
// "study day", which begins at 04:00 in the learner's own time zone.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Scheduler = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MINUTE = 60 * 1000;
  const HOUR   = 60 * MINUTE;
  const DAY    = 24 * HOUR;

  const CONFIG = Object.freeze({
    learningSteps:      [1, 10],   // minutes between answers while a card is new
    relearningSteps:    [10],      // minutes, after forgetting a review card
    graduatingInterval: 1,         // days, after the last learning step
    easyInterval:       4,         // days, when a new card is marked Easy
    startingEase:       2.5,
    minEase:            1.3,
    hardFactor:         1.2,
    easyBonus:          1.3,
    maxInterval:        36500,     // days
    rolloverHour:       4,         // a study day runs from 04:00 to 04:00
    learnAheadMinutes:  20,        // show learning cards early if nothing else is left
  });

  // ── Time zones ──────────────────────────────────────────────────────────────
  const formatters = new Map();
  function formatter(tz) {
    let f = formatters.get(tz);
    if (!f) {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23',
        year: 'numeric', month: 'numeric', day: 'numeric',
        hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
      formatters.set(tz, f);
    }
    return f;
  }
  function isValidTimeZone(tz) {
    try { formatter(tz); return true; } catch { return false; }
  }
  // Wall-clock date and time in `tz` at instant `ts`.
  function wallClock(ts, tz) {
    const p = {};
    for (const { type, value } of formatter(tz).formatToParts(new Date(ts))) {
      if (type !== 'literal') p[type] = Number(value);
    }
    return p;
  }
  function offsetAt(ts, tz) {
    const p = wallClock(ts, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000;
  }
  // Instant at which the wall clock in `tz` reads year-month-day hour:00. Out-of-range days roll over.
  function zonedTime(year, month, day, hour, tz) {
    const guess = Date.UTC(year, month - 1, day, hour);
    const first = guess - offsetAt(guess, tz);
    return guess - offsetAt(first, tz);
  }

  // Start of the study day that contains `ts`.
  function studyDayStart(ts, tz) {
    const p = wallClock(ts, tz);
    const day = p.hour < CONFIG.rolloverHour ? p.day - 1 : p.day;
    return zonedTime(p.year, p.month, day, CONFIG.rolloverHour, tz);
  }
  // Start of the study day `n` days after (or before, if negative) the one containing `ts`.
  function addStudyDays(ts, n, tz) {
    const p = wallClock(studyDayStart(ts, tz), tz);
    return zonedTime(p.year, p.month, p.day + n, CONFIG.rolloverHour, tz);
  }
  // "YYYY-MM-DD" label of the study day containing `ts`.
  function dayKey(ts, tz) {
    const p = wallClock(studyDayStart(ts, tz), tz);
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  }

  // ── Scheduling ──────────────────────────────────────────────────────────────
  const isLearning = card => card.state === 'learning' || card.state === 'relearning';

  // Minutes until the next showing when an answer keeps the card in (re)learning.
  function hardDelay(steps, step) {
    const next = steps[step + 1];
    return next !== undefined ? (steps[step] + next) / 2 : Math.min(steps[step] * 1.5, steps[step] + 24 * 60);
  }

  // Spread review dates a little so cards added together don't stay clumped forever.
  function fuzz(interval, rng) {
    if (interval < 3) return interval;
    const spread = Math.max(1, Math.round(interval * 0.05));
    return interval + Math.round((rng() * 2 - 1) * spread);
  }

  // Next scheduling fields for `card` after answering `rating` (1 Again, 2 Hard, 3 Good, 4 Easy) at `now`.
  // `kind` is the state the card was in when answered, as recorded in the review log.
  function schedule(card, rating, now, { tz, rng = Math.random } = {}) {
    const c = {
      state:    card.state || 'new',
      step:     card.step ?? 0,
      ease:     card.ease ?? CONFIG.startingEase,
      interval: card.interval ?? 0,
      due:      card.due ?? 0,
      reviews:  card.reviews ?? 0,
      lapses:   card.lapses ?? 0,
    };
    const kind = c.state;
    const inMinutes = m => now + Math.round(m * MINUTE);
    const graduate = days => {
      c.state = 'review';
      c.step = 0;
      c.interval = Math.min(CONFIG.maxInterval, Math.max(1, Math.round(days)));
      c.due = addStudyDays(now, c.interval, tz);
    };

    if (c.state === 'new' || c.state === 'learning') {
      const steps = CONFIG.learningSteps;
      const step = c.state === 'new' ? 0 : Math.min(c.step, steps.length - 1);
      if (rating === 1)      { c.state = 'learning'; c.step = 0;    c.due = inMinutes(steps[0]); }
      else if (rating === 2) { c.state = 'learning'; c.step = step; c.due = inMinutes(hardDelay(steps, step)); }
      else if (rating === 3) {
        if (step + 1 < steps.length) { c.state = 'learning'; c.step = step + 1; c.due = inMinutes(steps[step + 1]); }
        else graduate(CONFIG.graduatingInterval);
      } else graduate(CONFIG.easyInterval);
    } else if (c.state === 'relearning') {
      const steps = CONFIG.relearningSteps;
      const step = Math.min(c.step, steps.length - 1);
      if (rating === 1)      { c.step = 0;    c.due = inMinutes(steps[0]); }
      else if (rating === 2) { c.step = step; c.due = inMinutes(hardDelay(steps, step)); }
      else if (rating === 3) {
        if (step + 1 < steps.length) { c.step = step + 1; c.due = inMinutes(steps[step + 1]); }
        else graduate(c.interval);
      } else graduate(c.interval + 1);
    } else {
      // Review card. Answers given late (after the due day) earn a bit of the extra time.
      const daysLate = Math.max(0, Math.round((studyDayStart(now, tz) - studyDayStart(c.due, tz)) / DAY));
      const ivl = Math.max(1, c.interval);
      if (rating === 1) {
        c.lapses += 1;
        c.ease = Math.max(CONFIG.minEase, c.ease - 0.2);
        c.interval = 1;   // where the card restarts once relearned
        if (CONFIG.relearningSteps.length) { c.state = 'relearning'; c.step = 0; c.due = inMinutes(CONFIG.relearningSteps[0]); }
        else graduate(1);
      } else {
        const hard = Math.max(ivl + 1, (ivl + daysLate / 4) * CONFIG.hardFactor);
        const good = Math.max(hard + 1, (ivl + daysLate / 2) * c.ease);
        const easy = Math.max(good + 1, (ivl + daysLate) * c.ease * CONFIG.easyBonus);
        const next = rating === 2 ? hard : rating === 3 ? good : easy;
        if (rating === 2) c.ease = Math.max(CONFIG.minEase, c.ease - 0.15);
        if (rating === 4) c.ease = c.ease + 0.15;
        graduate(fuzz(Math.round(next), rng));
      }
    }
    c.reviews += 1;
    return { ...c, kind };
  }

  // What answering `rating` would do, without randomness (for button labels).
  function preview(card, rating, now, tz) {
    return schedule(card, rating, now, { tz, rng: () => 0.5 });
  }

  // "1m", "10m", "1d", "4d", "1.5mo", "2y": time until the next showing.
  function formatInterval(next, now) {
    if (isLearning(next)) {
      const minutes = Math.max(1, Math.round((next.due - now) / MINUTE));
      return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
    }
    const d = next.interval;
    if (d < 30)  return `${d}d`;
    if (d < 365) return `${+(d / 30).toFixed(1)}mo`;
    return `${+(d / 365).toFixed(1)}y`;
  }

  return {
    CONFIG, MINUTE, HOUR, DAY,
    schedule, preview, formatInterval, isLearning,
    studyDayStart, addStudyDays, dayKey, isValidTimeZone,
  };
});
