// Spaced-repetition scheduling, shared by the server (which stores the result) and the
// browser (which previews intervals on the rating buttons and re-queues cards during a
// session).
//
// Memory model: FSRS-5, the open-source "Free Spaced Repetition Scheduler" that Anki uses.
// Each card has a stability (days until the chance of recalling it falls to 90%) and a
// difficulty (1–10). Intervals are chosen so recall stays at the learner's target
// (90% by default). New and forgotten cards still go through short learning steps.
// Reviews fall due at the start of a "study day", which begins at 04:00 local time.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Scheduler = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MINUTE = 60 * 1000;
  const HOUR   = 60 * MINUTE;
  const DAY    = 24 * HOUR;

  const CONFIG = Object.freeze({
    learningSteps:     [1, 10],   // minutes between answers while a card is new
    relearningSteps:   [10],      // minutes, after forgetting a review card
    maxInterval:       36500,     // days
    rolloverHour:      4,         // a study day runs from 04:00 to 04:00
    learnAheadMinutes: 20,        // show learning cards early if nothing else is left
    defaultRetention:  0.9,       // target chance of recall when a card comes back
    minRetention:      0.7,
    maxRetention:      0.97,
  });

  // FSRS-5 default parameters (fitted by the FSRS project on millions of Anki reviews).
  const DEFAULT_PARAMS = Object.freeze([
    0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192,
    1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621,
  ]);
  const DECAY  = -0.5;
  const FACTOR = 19 / 81;   // makes recall exactly 90% after `stability` days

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
  // Whole study days from the one containing `from` to the one containing `to`.
  const studyDaysBetween = (from, to, tz) => Math.round((studyDayStart(to, tz) - studyDayStart(from, tz)) / DAY);

  // ── Memory model (FSRS-5) ───────────────────────────────────────────────────
  const clampD = d => Math.min(10, Math.max(1, d));
  const clampS = s => Math.min(CONFIG.maxInterval, Math.max(0.01, s));
  const model = {
    initStability:  (w, g) => Math.max(w[g - 1], 0.01),
    initDifficulty: (w, g) => w[4] - Math.exp(w[5] * (g - 1)) + 1,
    // Chance of recall after `days` with stability `s`.
    retrievability: (days, s) => Math.pow(1 + FACTOR * days / s, DECAY),
    nextDifficulty(w, d, g) {
      const damped = d - w[6] * (g - 3) * (10 - d) / 9;
      return clampD(w[7] * model.initDifficulty(w, 4) + (1 - w[7]) * damped);   // drift back towards the mean
    },
    recallStability(w, d, s, r, g) {
      const hard = g === 2 ? w[15] : 1;
      const easy = g === 4 ? w[16] : 1;
      return s * (1 + Math.exp(w[8]) * (11 - d) * Math.pow(s, -w[9]) * (Math.exp((1 - r) * w[10]) - 1) * hard * easy);
    },
    forgetStability(w, d, s, r) {
      const after = w[11] * Math.pow(d, -w[12]) * (Math.pow(s + 1, w[13]) - 1) * Math.exp((1 - r) * w[14]);
      return Math.min(after, s / Math.exp(w[17] * w[18]));
    },
    // Answers on the same day as the previous one (learning steps).
    shortTermStability: (w, s, g) => s * Math.exp(w[17] * (g - 3 + w[18])),
  };

  // Days until recall falls to `retention`.
  function intervalFor(stability, retention = CONFIG.defaultRetention) {
    const days = stability / FACTOR * (Math.pow(retention, 1 / DECAY) - 1);
    return Math.min(CONFIG.maxInterval, Math.max(1, Math.round(days)));
  }

  // Memory state after answering `rating` at `now`.
  function nextMemory(card, rating, now, tz, w = DEFAULT_PARAMS) {
    if (card.state === 'new' || card.stability == null || card.difficulty == null) {
      return { stability: clampS(model.initStability(w, rating)), difficulty: clampD(model.initDifficulty(w, rating)) };
    }
    const days = card.lastReview ? Math.max(0, studyDaysBetween(card.lastReview, now, tz)) : 0;
    let s;
    if (days === 0) s = model.shortTermStability(w, card.stability, rating);
    else {
      const r = model.retrievability(days, card.stability);
      s = rating === 1
        ? model.forgetStability(w, card.difficulty, card.stability, r)
        : model.recallStability(w, card.difficulty, card.stability, r, rating);
    }
    return { stability: clampS(s), difficulty: model.nextDifficulty(w, card.difficulty, rating) };
  }

  // Memory state after a card's whole answer history ([{ rating, ts }], oldest first, no practice).
  function replay(history, tz, w = DEFAULT_PARAMS) {
    let card = { state: 'new' };
    for (const { rating, ts } of history) {
      const m = nextMemory(card, rating, ts, tz, w);
      card = { state: 'review', stability: m.stability, difficulty: m.difficulty, lastReview: ts };
    }
    return card.state === 'new' ? null : { stability: card.stability, difficulty: card.difficulty };
  }

  // Chance of recalling `card` at `when`, or null for a card never studied.
  function retrievability(card, when) {
    if (card.state === 'new' || card.stability == null || !card.lastReview) return null;
    return model.retrievability(Math.max(0, (when - card.lastReview) / DAY), card.stability);
  }

  // ── Scheduling ──────────────────────────────────────────────────────────────
  const isLearning = card => card.state === 'learning' || card.state === 'relearning';

  // Minutes until the next showing when an answer keeps the card in (re)learning.
  function hardDelay(steps, step) {
    const next = steps[step + 1];
    return next !== undefined ? (steps[step] + next) / 2 : Math.min(steps[step] * 1.5, steps[step] + 24 * 60);
  }

  // Spread review dates a little so cards added together don't stay clumped (Anki's ranges).
  function fuzz(interval, rng) {
    if (interval < 2.5) return interval;
    let delta = 1;
    for (const [start, end, factor] of [[2.5, 7, 0.15], [7, 20, 0.1], [20, Infinity, 0.05]]) {
      delta += factor * Math.max(Math.min(interval, end) - start, 0);
    }
    const lo = Math.max(2, Math.round(interval - delta));
    const hi = Math.round(interval + delta);
    return Math.min(CONFIG.maxInterval, lo + Math.floor(rng() * (hi - lo + 1)));
  }

  // Next scheduling fields for `card` after answering `rating` (1 Again, 2 Hard, 3 Good, 4 Easy) at `now`.
  //   params:    the learner's FSRS parameters (defaults if omitted)
  //   retention: target chance of recall when the card comes back
  //   dueBy:     start of the last study day a review may land on (e.g. the day before an exam)
  // `kind` is the state the card was in when answered, as recorded in the review log.
  function schedule(card, rating, now, { tz, rng = Math.random, params = null, retention = CONFIG.defaultRetention, dueBy = null } = {}) {
    const w = params || DEFAULT_PARAMS;
    const c = {
      state:      card.state || 'new',
      step:       card.step ?? 0,
      interval:   card.interval ?? 0,
      due:        card.due ?? 0,
      reviews:    card.reviews ?? 0,
      lapses:     card.lapses ?? 0,
      stability:  card.stability ?? null,
      difficulty: card.difficulty ?? null,
    };
    const kind = c.state;
    const memory = nextMemory(card, rating, now, tz, w);
    c.stability = memory.stability;
    c.difficulty = memory.difficulty;

    const inMinutes = m => now + Math.round(m * MINUTE);
    const today = studyDayStart(now, tz);
    const graduate = days => {
      let interval = Math.min(CONFIG.maxInterval, Math.max(1, Math.round(days)));
      if (dueBy != null) {
        const room = Math.round((dueBy - today) / DAY);
        if (room >= 1 && interval > room) interval = room;
      }
      c.state = 'review';
      c.step = 0;
      c.interval = interval;
      c.due = addStudyDays(now, interval, tz);
    };
    const intervalAfter = g => intervalFor(nextMemory(card, g, now, tz, w).stability, retention);

    if (c.state === 'new' || c.state === 'learning') {
      const steps = CONFIG.learningSteps;
      const step = c.state === 'new' ? 0 : Math.min(c.step, steps.length - 1);
      if (rating === 1)      { c.state = 'learning'; c.step = 0;    c.due = inMinutes(steps[0]); }
      else if (rating === 2) { c.state = 'learning'; c.step = step; c.due = inMinutes(hardDelay(steps, step)); }
      else if (rating === 3) {
        if (step + 1 < steps.length) { c.state = 'learning'; c.step = step + 1; c.due = inMinutes(steps[step + 1]); }
        else graduate(intervalFor(c.stability, retention));
      } else graduate(Math.max(intervalFor(c.stability, retention), 2));
    } else if (c.state === 'relearning') {
      const steps = CONFIG.relearningSteps;
      const step = Math.min(c.step, steps.length - 1);
      if (rating === 1)      { c.step = 0;    c.due = inMinutes(steps[0]); }
      else if (rating === 2) { c.step = step; c.due = inMinutes(hardDelay(steps, step)); }
      else if (rating === 3) {
        if (step + 1 < steps.length) { c.step = step + 1; c.due = inMinutes(steps[step + 1]); }
        else graduate(intervalFor(c.stability, retention));
      } else graduate(intervalFor(c.stability, retention) + 1);
    } else if (rating === 1) {
      // A review card was forgotten.
      c.lapses += 1;
      if (CONFIG.relearningSteps.length) { c.state = 'relearning'; c.step = 0; c.due = inMinutes(CONFIG.relearningSteps[0]); }
      else graduate(intervalFor(c.stability, retention));
    } else {
      // Each answer's interval comes from its own stability, kept in order: Hard < Good < Easy.
      let hard = intervalAfter(2), good = intervalAfter(3), easy = intervalAfter(4);
      hard = Math.min(hard, good);
      good = Math.max(good, hard + 1);
      easy = Math.max(easy, good + 1);
      graduate(fuzz(rating === 2 ? hard : rating === 3 ? good : easy, rng));
    }
    c.reviews += 1;
    return { ...c, kind };
  }

  // What answering `rating` would do, without randomness (for button labels).
  function preview(card, rating, now, tz, options = {}) {
    return schedule(card, rating, now, { ...options, tz, rng: () => 0.5 });
  }

  // "1 min", "10 min", "2 hours", "4 days", "1.5 months", "2 years": time until the next showing, in words.
  function formatInterval(next, now) {
    const unit = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    if (isLearning(next)) {
      const minutes = Math.max(1, Math.round((next.due - now) / MINUTE));
      return minutes < 60 ? `${minutes} min` : unit(Math.round(minutes / 60), 'hour', 'hours');
    }
    const d = next.interval;
    if (d < 30)  return unit(d, 'day', 'days');
    if (d < 365) return unit(+(d / 30).toFixed(1), 'month', 'months');
    return unit(+(d / 365).toFixed(1), 'year', 'years');
  }

  return {
    CONFIG, DEFAULT_PARAMS, MINUTE, HOUR, DAY, model,
    schedule, preview, formatInterval, isLearning, intervalFor, nextMemory, replay, retrievability,
    studyDayStart, addStudyDays, studyDaysBetween, dayKey, isValidTimeZone,
  };
});
