// Fits FSRS parameters to one learner's own answer history (what Anki calls "Optimize").
//
// Input: one array per card of { rating, days }, oldest first, where `days` is the number of
// study days since the card's previous answer (practice answers left out). Every answer after
// the first is a prediction to score: did the learner recall it (rating > 1) with the chance
// the model gave? Parameters are fitted by minimising that log loss with Adam, within the
// bounds FSRS uses, plus a weak pull towards the starting parameters. A fifth of the cards
// are held back, and the new parameters are only accepted if they predict those cards
// better than the current ones.
const { model, DEFAULT_PARAMS } = require('../public/scheduler.js');

const BOUNDS = [
  [0.01, 100], [0.01, 100], [0.01, 100], [0.01, 100],   // initial stability for Again/Hard/Good/Easy
  [1, 10], [0.001, 4],                                  // initial difficulty
  [0.001, 4], [0.001, 0.75],                            // difficulty change and mean reversion
  [0, 4.5], [0, 0.8], [0.001, 3.5],                     // stability after recall
  [0.001, 5], [0.001, 0.25], [0.001, 0.9], [0, 4],      // stability after forgetting
  [0, 1], [1, 6],                                       // Hard penalty, Easy bonus
  [0, 2], [0, 2],                                       // same-day answers
];
const MIN_REVIEWS = 400;
// The pull towards the starting parameters is worth this many answers, so it fades as the
// history grows. Without it, parameters that a short history says little about drift to
// fit noise, and the result does worse on cards it hasn't seen.
const PRIOR_ANSWERS = 50;
const clamp = (i, x) => Math.min(BOUNDS[i][1], Math.max(BOUNDS[i][0], x));
const clampD = d => Math.min(10, Math.max(1, d));
// How far each parameter can move before the pull is felt: its own size, or a twentieth of its range.
const priorScale = w0 => w0.map((x, i) => Math.max(Math.abs(x), (BOUNDS[i][1] - BOUNDS[i][0]) / 20));

// Whether a card is held back for testing, from its id: adding cards doesn't reshuffle the
// split, and the same history always gives the same result.
function heldOut(key) {
  let h = 2166136261;   // FNV-1a
  for (const ch of String(key)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0) % 5 === 0;
}

// Mean log loss of predicting recall over `histories` with parameters `w`.
function logLoss(w, histories) {
  let total = 0, n = 0;
  for (const answers of histories) {
    let s = null, d = null;
    for (const { rating, days } of answers) {
      if (s === null) {
        s = model.initStability(w, rating);
        d = clampD(model.initDifficulty(w, rating));
        continue;
      }
      if (days <= 0) {
        s = model.shortTermStability(w, s, rating);
      } else {
        const r = Math.min(Math.max(model.retrievability(days, s), 1e-6), 1 - 1e-6);
        total -= rating > 1 ? Math.log(r) : Math.log(1 - r);
        n++;
        s = rating === 1 ? model.forgetStability(w, d, s, r) : model.recallStability(w, d, s, r, rating);
      }
      s = Math.min(Math.max(s, 0.01), 36500);
      d = model.nextDifficulty(w, d, rating);
    }
  }
  return n ? total / n : 0;
}

// Answers that the model is scored on (all but each card's first).
const scoredAnswers = histories => histories.reduce((n, h) => n + h.filter((a, i) => i > 0 && a.days > 0).length, 0);

// `keys` are the cards' ids, in the same order as `histories` (positions are used without them).
function optimize(histories, { initial = DEFAULT_PARAMS, iterations = 400, learningRate = 0.04, keys = null } = {}) {
  const reviews = scoredAnswers(histories);
  if (reviews < MIN_REVIEWS) return { accepted: false, reviews, reason: 'not-enough-reviews' };

  const train = [], test = [];
  histories.forEach((h, i) => (heldOut(keys ? keys[i] : i) ? test : train).push(h));
  const evalSet = test.length && scoredAnswers(test) >= 50 ? test : train;

  const scale = priorScale(initial);
  const pull = PRIOR_ANSWERS / Math.max(1, scoredAnswers(train));
  const objective = w => logLoss(w, train) + pull * w.reduce((sum, wi, i) => sum + ((wi - initial[i]) / scale[i]) ** 2, 0);

  let w = initial.slice();
  const m = new Array(w.length).fill(0);
  const v = new Array(w.length).fill(0);
  for (let t = 1; t <= iterations; t++) {
    // Central-difference gradient: the model is cheap enough that 2×19 evaluations per step are fine.
    const grad = w.map((wi, i) => {
      const h = Math.max(1e-4, Math.abs(wi) * 1e-3);
      const up = w.slice(), down = w.slice();
      up[i] = clamp(i, wi + h);
      down[i] = clamp(i, wi - h);
      const span = up[i] - down[i];
      return span > 0 ? (objective(up) - objective(down)) / span : 0;
    });
    const rate = learningRate * 0.5 * (1 + Math.cos(Math.PI * t / iterations));   // cosine decay
    for (let i = 0; i < w.length; i++) {
      m[i] = 0.9 * m[i] + 0.1 * grad[i];
      v[i] = 0.999 * v[i] + 0.001 * grad[i] * grad[i];
      const mHat = m[i] / (1 - 0.9 ** t);
      const vHat = v[i] / (1 - 0.999 ** t);
      w[i] = clamp(i, w[i] - rate * mHat / (Math.sqrt(vHat) + 1e-8));
    }
  }

  const before = logLoss(initial, evalSet);
  const after = logLoss(w, evalSet);
  return {
    accepted: after < before,
    reviews,
    params: w.map(x => +x.toFixed(5)),
    lossBefore: +before.toFixed(5),
    lossAfter: +after.toFixed(5),
  };
}

module.exports = { optimize, logLoss, MIN_REVIEWS, BOUNDS };
