// Unit tests for the FSRS optimiser.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../public/scheduler.js');
const { optimize } = require('../lib/fsrs-optimizer.js');

// 120 cards with 5 answers each, from a learner simulated with the given parameters.
function histories(w) {
  let seed = 3;
  const rand = () => ((seed = Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x9e3779b9 | 0) >>> 0) / 2 ** 32;
  return Array.from({ length: 120 }, () => {
    let s = S.model.initStability(w, 3), d = S.model.initDifficulty(w, 3), gap = Math.max(1, Math.round(s));
    const answers = [{ rating: 3, days: 0 }];
    for (let k = 0; k < 4; k++) {
      const r = S.model.retrievability(gap, s);
      const rating = rand() < r ? 3 : 1;
      answers.push({ rating, days: gap });
      s = rating === 1 ? S.model.forgetStability(w, d, s, r) : S.model.recallStability(w, d, s, r, rating);
      d = S.model.nextDifficulty(w, d, rating);
      gap = Math.max(1, Math.round(s * (0.7 + rand() * 0.6)));
    }
    return answers;
  });
}

test('the cards held back for testing follow their ids, not their order', () => {
  const h = histories(S.DEFAULT_PARAMS);
  const keys = h.map((_, i) => `card-${i}`);
  const a = optimize(h, { keys, iterations: 15 });
  const order = h.map((_, i) => i).reverse();
  const b = optimize(order.map(i => h[i]), { keys: order.map(i => keys[i]), iterations: 15 });
  assert.equal(a.reviews, 480);
  assert.deepEqual(b.params, a.params);
  assert.equal(b.lossAfter, a.lossAfter);
});

test('too short a history is refused without fitting', () => {
  const r = optimize(histories(S.DEFAULT_PARAMS).slice(0, 50));
  assert.deepEqual(r, { accepted: false, reviews: 200, reason: 'not-enough-reviews' });
});
