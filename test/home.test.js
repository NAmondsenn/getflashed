// The home page in look A: the hero, the side card, the three stats and the deck rows. Runs public/app.js whole in a vm
// with the small browser stand-in (test/fake-dom.js); the numbers come from the real demo data or from a made-up server.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPage } = require('./fake-dom');

const USER = { id: 'a1b2c3d4-0000-4000-8000-000000000001', username: 'sam', displayName: 'Sam', role: 'user', status: 'approved' };
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
const DAY = 24 * 3600000;

const mkDeck = (id, name, extra = {}) => ({ id, name, description: '', createdAt: 1, lastStudied: null, parentId: null, color: null, speechFront: '', speechBack: '',
  examId: null, effectiveExamId: null, cardCount: 10, suspendedCount: 0, newCount: 0, newLimit: 20, newTotal: 0, learningCount: 0, reviewCount: 0, dueCount: 0, examPace: null, ...extra });
const mkStats = (extra = {}) => ({ totalCards: 10, newCards: 0, newToday: 0, learningNow: 0, dueNow: 0, reviewsToday: 0, totalReviews: 0, accuracy: null, streak: 0, sparkline: [0], ...extra });
const mkCard = (extra = {}) => ({ id: 'c1', deckId: 'd1', noteId: 'n1', template: 'basic', ord: 0, front: 'What is the capital of France?', back: 'Paris', tags: [], suspended: false,
  buriedUntil: null, createdAt: 1, state: 'new', step: 0, ease: 2.5, stability: null, difficulty: null, interval: 0, due: 0, reviews: 0, lapses: 0, lastReview: null, ...extra });
const exam = (id, name, inDays, extra = {}) => ({ id, name, kind: 'exam', examAt: Date.now() + inDays * DAY, durationMin: 90, location: null, notes: null, subjectDeckId: null, doneAt: null, ...extra });

// A signed-in page on a made-up server. `study` is the body of /api/study, or a function giving the whole response.
async function signedIn({ decks, stats = mkStats(), exams = [], cards = [], study = { cards: [], counts: {}, truncated: false, nextDue: null } } = {}) {
  const calls = [];
  const page = createPage({
    me: { account: USER },
    fetchOther: (url, opts, json) => {
      calls.push(`${opts.method || 'GET'} ${url}`);
      if (url === '/api/decks') return json(200, decks);
      if (url === '/api/stats') return json(200, stats);
      if (url === '/api/exams') return json(200, exams);
      if (url === '/api/settings') return json(200, { newPerDay: 20 });
      if (/^\/api\/decks\/[\w-]+\/cards$/.test(url)) return json(200, cards);
      if (url === '/api/study' || /^\/api\/decks\/[\w-]+\/study$/.test(url)) return typeof study === 'function' ? study(url, json) : json(200, study);
      return json(404, { error: 'Not found' });
    },
  });
  await page.settle(30);
  page.calls = calls;
  return page;
}
const demo = async (opts = {}) => { const page = createPage(opts); await page.settle(20); return page; };
const nums = (page, stats, decks = 'state.decks') => JSON.parse(page.eval(`JSON.stringify(homeNumbers(${JSON.stringify(stats)}, ${decks}))`));
const noBadText = page => assert.ok(!/NaN|undefined|Infinity|null/.test(page.$('main').textContent), `no NaN in: ${page.$('main').textContent}`);
// The text of an element with a space between its parts, so "24" and " of 41" and a label in the next box read as words.
const words = el => (el.nodeType === 3 ? [el.textContent] : el.children.flatMap(words));
const norm = el => words(el).join(' ').replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1').trim();
const rows = page => page.$$('.decks-card .deck-row:not(.sub)');

describe('homeNumbers', () => {
  test('adds up the demo’s example numbers: 17 to go, 24 done, 41 in all, 59 per cent', async () => {
    const page = await demo();
    const n = JSON.parse(page.eval('JSON.stringify(homeNumbers(state.stats, state.decks))'));
    assert.equal(n.toGo, 17);
    assert.equal(n.due, 6);
    assert.equal(n.fresh, 11);
    assert.equal(n.done, 24);
    assert.equal(n.total, 41);
    assert.equal(n.pct, 59);
    assert.equal(n.deckCount, 3);
    assert.equal(n.week.length, 7);
    assert.equal(n.weekSum, n.week.reduce((a, b) => a + b, 0));
    assert.equal(n.weekDays, 7);
  });

  test('all zeros, nothing at all and rubbish give 0 per cent and never NaN', async () => {
    const page = await demo();
    const zero = nums(page, mkStats());
    assert.equal(zero.pct, 0);
    assert.equal(zero.total, 0);
    assert.deepEqual([...zero.week], [0, 0, 0, 0, 0, 0, 0]);
    assert.equal(zero.weekDays, 0);
    for (const bad of [null, {}, { dueNow: 'x', newToday: NaN, reviewsToday: -3, sparkline: 'no' }]) {
      const n = nums(page, bad);
      assert.ok(Object.values(n).flat().every(v => Number.isFinite(v)), JSON.stringify(n));
      assert.equal(n.pct, 0);
    }
  });

  test('a short sparkline is padded with zeros at the front, and a long one keeps its last seven', async () => {
    const page = await demo();
    assert.deepEqual([...nums(page, mkStats({ sparkline: [3, 0, 5] })).week], [0, 0, 0, 0, 3, 0, 5]);
    assert.equal(nums(page, mkStats({ sparkline: [3, 0, 5] })).weekDays, 2);
    assert.deepEqual([...nums(page, mkStats({ sparkline: [1, 2, 3, 4, 5, 6, 7, 8, 9] })).week], [3, 4, 5, 6, 7, 8, 9]);
  });

  test('counts only the top decks that have something to do today', async () => {
    const page = await signedIn({
      decks: [mkDeck('d1', 'A', { newCount: 2 }), mkDeck('d2', 'B'), mkDeck('d3', 'C', { dueCount: 1, reviewCount: 1 }), mkDeck('d4', 'Inside A', { parentId: 'd1', newCount: 5 })],
      stats: mkStats({ newToday: 7, dueNow: 1 }),
    });
    assert.equal(nums(page, mkStats({ newToday: 7, dueNow: 1 })).deckCount, 2);
  });
});

describe('the demo home (signed out)', () => {
  test('has the eyebrow and the h1, and says 17 cards today with the numbers behind it', async () => {
    const page = await demo();
    assert.equal(page.$('.home-eyebrow').textContent, 'Example · made-up data');
    assert.equal(page.$('main h1').textContent, 'GetFlashed');
    const hero = norm(page.$('.home-hero'));
    assert.match(hero, /17 cards today/);
    assert.match(hero, /6 to review and 11 new across 3 decks\./);
    assert.match(hero, /24 of 41 reviews today/);
    assert.match(hero, /9-day streak/);
    assert.equal(page.$('.hero-bar').getAttribute('aria-valuenow'), '59');
    assert.deepEqual(page.$$('.hero-actions button').map(b => b.textContent), ['Study all decks', 'Quiz me']);
    assert.deepEqual(page.dataCalls(), []);
  });

  test('Quiz me beside Study all decks: twenty multiple-choice questions from all the decks, as practice', async () => {
    const page = await demo();
    const btn = page.$('[data-key="btn-quiz-all"]');
    assert.ok(btn.classList.contains('btn-ghost'), 'the quieter of the two');
    await page.click(btn);
    await page.settle(20);
    assert.equal(page.eval('state.view'), 'study');
    assert.equal(page.eval('state.study.mode'), 'choice');
    assert.equal(page.eval('state.study.practice'), true, 'the schedule is left alone');
    assert.equal(page.eval('state.study.deckId'), null);
    assert.equal(page.eval('new Set(state.study.pool.map(c => c.deckId)).size'), page.eval('state.decks.length'), 'cards from every deck');
    assert.equal(page.eval('state.study.total'), Math.min(20, page.eval('onePerNote(state.study.pool).length')), 'twenty notes, one card of each');
    assert.equal(page.$$('.quiz-option').length, 4);
    // The wrong answers come from the card's own deck while it has enough, so the subject doesn't give the answer away.
    const fromDeck = page.eval(`(() => { const s = state.study, deck = s.current.deckId;
      const own = new Set(s.pool.filter(c => c.deckId === deck).map(c => choiceText(c)));
      return { same: s.options.filter(o => own.has(o.md)).length, own: own.size }; })()`);
    assert.equal(fromDeck.same, Math.min(4, fromDeck.own));
    assert.deepEqual(page.dataCalls(), []);
  });

  test('the hero card shows the first card of the study queue: its deck and its question', async () => {
    const page = await demo();
    const card = page.$('.hero-card');
    const first = JSON.parse(page.eval('JSON.stringify(state.homeStudy)'));
    assert.ok(first.front.length > 0);
    assert.match(card.textContent, /The Solar System/);
    assert.ok(card.textContent.includes(first.front.replace(/\s+/g, ' ').trim().slice(0, 20)));
    assert.equal(card.tagName, 'BUTTON');
  });

  test('clicking the hero card, or Study all decks, starts a study session over all decks', async () => {
    for (const pick of ['.hero-card', '.hero-actions button']) {
      const page = await demo();
      await page.click(pick);
      assert.equal(page.eval('state.view'), 'study', pick);
      assert.equal(page.eval('state.study.deckId'), null);
    }
  });

  test('the side card is the sign-in card, and the waiting card for an account that waits', async () => {
    const page = await demo();
    assert.ok(page.$('.home-side .signin-card'));
    assert.ok(!page.$('.coming-card'));
    const waiting = await demo({ me: { account: { ...USER, status: 'pending' } } });
    assert.ok(waiting.$('.home-side .waiting-card'));
  });

  test('the three stats: ring, week and totals, with their words', async () => {
    const page = await demo();
    const ring = page.$('.stat-today .ring');
    assert.equal(ring.getAttribute('aria-label'), '24 of 41 reviews done today');
    assert.ok(ring.html.includes('>59%<') && ring.html.includes('stroke-dasharray="148.3 251.3"'), ring.html);   // the fake page draws only the first tag of an svg, so read its source
    const today = norm(page.$('.stat-today'));
    assert.match(today, /Today 24 \/ 41 reviews 88% right this week/);
    assert.equal(page.$$('.week-bar').length, 7);
    assert.equal(page.$$('.week-bar.today').length, 1);
    assert.equal(page.$$('.week-days span').length, 7);
    assert.match(norm(page.$('.stat-week')), /This week .* \d+ reviews · studied 7 of 7 days/);
    const totals = norm(page.$('.stat-totals'));
    assert.match(totals, /9 days Streak/);
    assert.match(totals, /612 Reviews in all/);
    assert.match(totals, /21 Cards in 3 decks/);
    assert.match(totals, /6 Due now/);
    // The phone's card: streak, reviews today, share right.
    assert.match(norm(page.$('.stats-compact')), /9 Day streak 24 Reviews today 88% Right this week/);
    noBadText(page);
  });

  test('three deck rows with colour, counts, studied bar and a Study N button; a New deck button in the card', async () => {
    const page = await demo();
    const list = rows(page);
    assert.equal(list.length, 3);
    assert.equal(page.$$('.decks-card .deck-row.sub').length, 0);
    assert.match(norm(list[0]), /The Solar System/);
    assert.match(norm(list[0]), /7 cards · 4 new · 2 due/);
    assert.match(norm(list[0]).replace(/\s+/g, ' '), /Study 6$/);
    assert.equal(list[0].querySelector('.deck-study').tagName, 'BUTTON');
    assert.match(list[0].querySelector('.deck-sq').style.cssText, /^background:#[0-9a-f]{6}$/i);
    assert.match(list[0].querySelector('.deck-bar').getAttribute('aria-label'), /^\d+ of 7 cards studied$/);
    assert.ok(page.$('.decks-card [data-key="btn-new-deck"]'));
    assert.equal(page.$('.decks-card h2').textContent, 'Your decks');
    await page.click(page.$('.decks-card [data-key="btn-new-deck"]'));
    assert.ok(page.hasText('Sign in to use this.') || page.$('.modal'), 'the demo still asks to sign in');
  });

  test('a deck’s Study N button studies that deck', async () => {
    const page = await demo();
    await page.click(rows(page)[1].querySelector('.deck-study'));
    assert.equal(page.eval('state.view'), 'study');
    assert.equal(page.eval('state.study.deckId'), page.eval('state.decks[1].id'));
  });

  test('is in two columns: hero over the numbers, side card over the decks (the grid puts the phone order back)', async () => {
    const page = await demo();
    const main = page.$('main');
    const order = main.children.map(c => c.className.split(' ')[0]);
    assert.deepEqual(order, ['home-head', 'home-layout']);
    const cols = page.$('.home-layout').children;
    assert.deepEqual(cols.map(c => c.className.split(' ')[1]), ['home-col-a', 'home-col-b']);
    assert.deepEqual(cols[0].children.map(c => c.className.split(' ')[0]), ['home-hero', 'home-stats-wrap']);
    assert.deepEqual(cols[1].children.map(c => c.className.split(' ')[0]), ['home-side', 'decks-card']);
  });
});

describe('signed in', () => {
  test('has no eyebrow, a hidden h1, and the Coming up card instead of the sign-in card', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French', { newCount: 3, newTotal: 3 })], stats: mkStats({ newToday: 3 }) });
    assert.equal(page.$('.home-eyebrow'), null);
    assert.ok(page.$('main h1').classList.contains('visually-hidden'));
    assert.ok(page.$('.home-side .coming-card'));
    assert.equal(page.$('.signin-card'), null);
  });

  test('no decks: the onboarding shows, with no hero and no stats', async () => {
    const page = await signedIn({ decks: [], stats: mkStats() });
    assert.ok(page.$('.onboarding'));
    assert.ok(page.hasText('Welcome to GetFlashed'));
    assert.equal(page.$('.home-hero'), null);
    assert.equal(page.$('.decks-card'), null);
    assert.ok(page.$('[data-key="btn-first-deck"]'));
  });

  test('nothing due: All caught up, no Study all button, no "0 cards today", no card, nothing NaN', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French'), mkDeck('d2', 'Maths')], stats: mkStats() });
    const hero = norm(page.$('.home-hero'));
    assert.match(hero, /All caught up/);
    assert.ok(!/0 cards today/.test(hero));
    assert.deepEqual(page.$$('.hero-actions button').map(b => b.textContent), ['Quiz me'], 'only the practice way in');
    assert.equal(page.$('.hero-card'), null);
    assert.ok(!page.$$('button').some(b => b.textContent.includes('Study all')));
    assert.equal(page.$('.hero-bar'), null, 'no bar with nothing done and nothing to do');
    assert.ok(page.$('.ring').getAttribute('aria-label') === '0 of 0 reviews done today');
    assert.ok(page.$('.ring').html.includes('>0%<'));
    assert.ok(page.$('.ring').html.includes('stroke-dasharray="0.0 251.3"'));
    noBadText(page);
    for (const r of rows(page)) {
      assert.equal(r.querySelector('button.deck-study'), null, 'no Study button on a deck with nothing to do');
      assert.equal(r.querySelector('a.deck-study').textContent, 'Open');
    }
  });

  test('Quiz me asks each deck for its own cards, says so when there are too few, and is left out under four cards', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French'), mkDeck('d2', 'Maths')], cards: [] });
    await page.click(page.$('[data-key="btn-quiz-all"]'));
    await page.settle(20);
    assert.deepEqual(page.calls.filter(c => c.includes('/cards')).sort(), ['GET /api/decks/d1/cards', 'GET /api/decks/d2/cards']);
    assert.notEqual(page.eval('state.view'), 'study');
    assert.match(page.document.getElementById('toasts').textContent, /A quiz needs at least 4 cards with different answers./);
    const few = await signedIn({ decks: [mkDeck('d1', 'French', { cardCount: 3 })] });
    assert.equal(few.$('[data-key="btn-quiz-all"]'), null);
    assert.equal(few.$('.hero-actions'), null);
  });

  test('done some today and nothing left: says how many, the bar is full, still no Study all', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French')], stats: mkStats({ reviewsToday: 12, streak: 4, sparkline: [0, 0, 5, 12] }) });
    const hero = norm(page.$('.home-hero'));
    assert.match(hero, /All caught up/);
    assert.match(hero, /12 reviews today/);
    assert.match(hero, /12 of 12 reviews today/);
    assert.equal(page.$('.hero-bar').getAttribute('aria-valuenow'), '100');
    assert.deepEqual(page.$$('.hero-actions button').map(b => b.textContent), ['Quiz me'], 'only the practice way in');
    noBadText(page);
  });

  test('one deck with cards due: singular words, the numbers, the hero card from /api/study and Study N', async () => {
    const page = await signedIn({
      decks: [mkDeck('d1', 'French', { color: '#34c759', cardCount: 10, newCount: 1, newTotal: 4, reviewCount: 1, dueCount: 1, description: 'Verbs and nouns' })],
      stats: mkStats({ dueNow: 1, newToday: 1, reviewsToday: 2, totalCards: 10, totalReviews: 30, accuracy: 75, streak: 1, sparkline: [4, 6] }),
      study: { cards: [mkCard()], counts: {}, truncated: false, nextDue: null },
    });
    const hero = norm(page.$('.home-hero'));
    assert.match(hero, /2 cards today/);
    assert.match(hero, /1 to review and 1 new across 1 deck\./);
    assert.match(hero, /2 of 4 reviews today/);
    assert.match(hero, /1-day streak/);
    assert.match(norm(page.$('.hero-card')), /French What is the capital of France\?/);
    assert.equal(page.$('.hero-bar').getAttribute('aria-valuenow'), '50');
    assert.match(page.$('.hero-card .sq').style.cssText, /#34c759/);
    assert.match(norm(page.$('.stat-totals')), /1 day Streak 30 Reviews in all 10 Cards in 1 deck 1 Due now/);
    assert.match(norm(page.$('.stat-today')), /75% right this week/);
    const [row] = rows(page);
    assert.match(norm(row), /French Verbs and nouns/);
    assert.match(norm(row), /10 cards · 1 new · 1 due/);
    assert.equal(row.querySelector('.deck-bar').getAttribute('aria-label'), '6 of 10 cards studied');
    assert.match(row.querySelector('.deck-bar i').style.cssText, /width:60%/);
    assert.equal(row.querySelector('.deck-study').textContent.trim(), 'Study 2');
    noBadText(page);
    // One /api/study, asked once for the home load.
    assert.equal(page.calls.filter(c => c === 'GET /api/study').length, 1);
    page.calls.length = 0;
    await page.click(row.querySelector('.deck-study'));
    assert.deepEqual(page.calls.slice(0, 1), ['GET /api/decks/d1/study']);
  });

  test('the hero card is named for what it does and carries the question', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French', { newCount: 1, newTotal: 1 })], stats: mkStats({ newToday: 1 }),
      study: { cards: [mkCard()], counts: {}, truncated: false, nextDue: null } });
    assert.equal(page.$('.hero-card').getAttribute('aria-label'), 'French. Study all decks, starting with: What is the capital of France?');
  });

  test('the hero shows the question the study screen shows: a cloze is blanked, a reversed card shows its back', async () => {
    const cloze = mkCard({ template: 'cloze', ord: 0, front: '{{c1::Mercury}} is the closest planet to the Sun', back: '' });
    let page = await signedIn({ decks: [mkDeck('d1', 'Space', { newCount: 1, newTotal: 1 })], stats: mkStats({ newToday: 1 }),
      study: { cards: [cloze], counts: {}, truncated: false, nextDue: null } });
    const text = page.$('.hero-card-front').textContent;
    assert.ok(!text.includes('Mercury'), text);
    assert.match(text, /is the closest planet/);
    const reverse = mkCard({ template: 'reverse', ord: 1, front: 'Bonjour', back: 'Hello' });
    page = await signedIn({ decks: [mkDeck('d1', 'French', { newCount: 1, newTotal: 1 })], stats: mkStats({ newToday: 1 }),
      study: { cards: [reverse], counts: {}, truncated: false, nextDue: null } });
    assert.equal(page.$('.hero-card-front').textContent, 'Hello');
  });

  test('the hero card and Study all decks start the all-decks queue', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French', { newCount: 1, newTotal: 1 })], stats: mkStats({ newToday: 1 }),
      study: { cards: [mkCard()], counts: {}, truncated: false, nextDue: null } });
    page.calls.length = 0;
    await page.click('.hero-card');
    assert.ok(page.calls.includes('GET /api/study'));
    assert.equal(page.eval('state.view'), 'study');
  });

  test('if /api/study fails or is empty the hero has no question, but still its numbers and button', async () => {
    for (const study of [(url, json) => json(500, { error: 'boom' }), { cards: [], counts: {}, truncated: false, nextDue: null }]) {
      const page = await signedIn({ decks: [mkDeck('d1', 'French', { newCount: 2, newTotal: 2 })], stats: mkStats({ newToday: 2 }), study });
      assert.equal(page.eval('state.view'), 'home');
      assert.ok(page.$('.hero-card'), 'the card is still there to click');
      assert.equal(page.$('.hero-card-front'), null);
      assert.equal(page.$('.hero-card-deck'), null);
      assert.equal(page.$('.hero-card').getAttribute('aria-label'), 'Study all decks');
      assert.match(norm(page.$('.home-hero')), /2 cards today/);
      assert.ok(page.$('.hero-actions button'));
      noBadText(page);
    }
  });

  test('sub-decks nest under their deck as .deck-row.sub, counts include them, the top row is one per top deck', async () => {
    const page = await signedIn({
      decks: [mkDeck('d1', 'Languages', { cardCount: 4, newCount: 1, newTotal: 2 }), mkDeck('d2', 'French', { parentId: 'd1', cardCount: 6, newCount: 2, newTotal: 3, dueCount: 1, reviewCount: 1 }),
        mkDeck('d3', 'Verbs', { parentId: 'd2', cardCount: 3, dueCount: 2, reviewCount: 2 }), mkDeck('d4', 'Maths', { cardCount: 5 })],
      stats: mkStats({ dueNow: 3, newToday: 3, totalCards: 18 }),
    });
    assert.equal(rows(page).length, 2);
    assert.equal(page.$$('.decks-card .deck-row').length, 4);
    const top = rows(page)[0];
    assert.match(norm(top), /Languages 13 cards · 3 new · 3 due/);
    assert.equal(top.querySelector('.deck-bar').getAttribute('aria-label'), '8 of 13 cards studied');
    const subs = top.closest('li').querySelectorAll('.deck-row.sub');
    assert.deepEqual(subs.map(s => s.querySelector('.deck-row-name').textContent), ['French', 'Verbs']);
    assert.equal(subs[0].querySelector('.deck-bar'), null);
    assert.match(norm(subs[0]), /French 9 cards · 2 new · 3 due/);
    assert.ok(top.closest('li').querySelector('.deck-subs .deck-subs'), 'Verbs sits inside French');
    assert.match(norm(page.$('.home-hero')), /across 1 deck\./, 'only Languages (with what is inside it) has anything to do');
    assert.match(norm(page.$('.stat-totals')), /Cards in 4 decks/);
    noBadText(page);
    await page.click(subs[1].querySelector('.deck-study'));
    assert.deepEqual(page.calls.at(-1), 'GET /api/decks/d3/study');
  });

  test('Coming up: up to three upcoming exams, soonest first, with countdowns; done ones and past ones are left out', async () => {
    const page = await signedIn({
      decks: [mkDeck('d1', 'French')],
      exams: [exam('e0', 'Past exam', -3), exam('e1', 'Maths paper', 9), exam('e2', 'French oral', 2), exam('e3', 'Done thing', 1, { kind: 'coursework', doneAt: Date.now() }),
        exam('e4', 'Essay', 4, { kind: 'coursework' }), exam('e5', 'Chemistry', 12)],
    });
    assert.deepEqual(page.$$('.coming-name').map(n => n.textContent), ['French oral', 'Essay', 'Maths paper']);
    const item = page.$('.coming-item');
    assert.equal(item.getAttribute('href'), '#/exams');
    assert.ok(item.querySelector('[data-countdown]'), 'the clock ticks');
    assert.match(item.querySelector('.countdown-main').textContent, /^\d+d/);
    assert.match(page.$$('.coming-when')[1].textContent, /^Due /);
  });

  test('Coming up with no exams says so and links to Exams', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French')] });
    const card = page.$('.coming-card');
    assert.match(norm(card), /Coming up No exams yet Go to Exams/);
    assert.equal(card.querySelector('a').getAttribute('href'), '#/exams');
  });

  test('a deck with an exam shows its badge in the row', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French', { effectiveExamId: 'e1' })], exams: [exam('e1', 'French oral', 5)] });
    const badge = rows(page)[0].querySelector('.deck-card-exam.in-row');
    assert.ok(badge);
    assert.match(badge.textContent, /French oral/);
  });

  test('long names, descriptions, card fronts and exam names are rendered whole into elements that the stylesheet wraps or clamps', async () => {
    const long = 'Pneumonoultramicroscopicsilicovolcanoconiosis and the rest of an extremely long subject name '.repeat(3);
    const front = 'A very long question without any end '.repeat(30);
    const page = await signedIn({
      decks: [mkDeck('d1', long, { description: long, newCount: 1, newTotal: 1, effectiveExamId: 'e1' })],
      stats: mkStats({ newToday: 1 }), exams: [exam('e1', long, 3)],
      study: { cards: [mkCard({ front })], counts: {}, truncated: false, nextDue: null },
    });
    assert.equal(page.$('.deck-row-name').textContent, long);
    assert.ok(page.$('.hero-card-front').textContent.length <= 400);
    const rule = sel => { const i = css.indexOf('\n' + sel + ' {'); return css.slice(i, css.indexOf('}', i)); };
    for (const sel of ['.deck-row-name', '.deck-row-desc', '.coming-name', '.hero-card-front']) {
      assert.match(rule(sel), /overflow-wrap: anywhere/, sel);
      assert.match(rule(sel), /-webkit-line-clamp: \d/, sel);
    }
    assert.match(rule('.hero-card-deck-name'), /text-overflow: ellipsis/);
    assert.match(rule('.hero-card'), /height: 19\.375rem/);
    assert.match(css, /\.deck-row-main \{[^}]*min-width: 0/);
    assert.match(css, /\.deck-row-counts \{[^}]*white-space: nowrap/);
    assert.match(css, /\.deck-row-counts \{[^}]*flex-wrap: wrap/, 'counts wrap on narrow screens');
  });
});

describe('the stylesheet', () => {
  test('keeps the last deck row clear of the Tidal pill on phones when the pill is there', () => {
    const phone = css.slice(css.lastIndexOf('@media (max-width: 640px)'));
    assert.match(phone, /body:has\(\.tidal:not\(:empty\)\) \.main \{ padding-bottom: calc\(8\.5rem \+ env\(safe-area-inset-bottom\)\); \}/);
  });

  test('the phone hides the three wide stat cards and shows the compact one, and the reverse on wide screens', () => {
    assert.match(css, /\.stats-compact \{ display: none; \}/);
    const phone = css.slice(css.lastIndexOf('@media (max-width: 640px)'));
    assert.match(phone, /\.home-stats \{ display: none; \}/);
    assert.match(phone, /\.stats-compact \{ display: grid;/);
    assert.match(phone, /\.deck-row\.sub \.deck-study \{ min-height: 2\.75rem; \}/, 'sub-deck buttons keep the 44px target');
  });

  test('uses the tokens, not pasted hex colours, in the home rules', () => {
    const home = css.slice(css.indexOf('/* ── Home ──'), css.indexOf('.deck-color {'));
    assert.ok(home.length > 1000);
    assert.deepEqual(home.match(/#[0-9a-fA-F]{3,8}\b/g), null);
  });
});

describe('final fixes: signed-in menus, the hero after a session, labels', () => {
  const card = (id, front, deckId = 'd1') => mkCard({ id, front, deckId, noteId: 'n' + id });
  test('Export from the deck menu closes the menu and leaves focus on the More button', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French')], cards: [mkCard()] });
    await page.click('.deck-row-name');
    await page.settle(30);
    await page.click('[data-key="btn-deck-menu"]');
    assert.ok(page.$('.menu'));
    await page.click(page.$$('.menu-item').find(b => b.textContent.trim() === 'Export'));
    assert.equal(page.$('.menu'), null, 'the menu is not drawn open after Export');
    assert.equal(page.document.activeElement.getAttribute('data-key'), 'btn-deck-menu');
  });

  test('the hero asks again after a session, wherever you ended up: a deck page, then home, shows a fresh question', async () => {
    let n = 0;
    const page = await signedIn({ decks: [mkDeck('d1', 'French', { newCount: 1, newTotal: 1 })], stats: mkStats({ newToday: 1 }), study: (url, json) => json(200, { cards: [card('c' + ++n, `Question ${n}?`)], counts: {}, truncated: false, nextDue: null }) });
    assert.match(page.$('.hero-card-front').textContent, /Question 1\?/);
    await page.click('.hero-card');
    page.eval("location.hash = '#/deck/d1'");
    await page.settle(40);
    assert.equal(page.eval('state.view'), 'deck');
    page.eval("location.hash = '#/'");
    await page.settle(40);
    assert.equal(page.eval('state.view'), 'home');
    const asked = n;
    assert.ok(asked >= 3, 'the hero fetched again after the session');
    assert.ok(page.$('.hero-card-front').textContent.includes(`Question ${asked}?`), page.$('.hero-card-front').textContent);
  });

  test('a deleted deck’s question is not shown in the hero', async () => {
    const page = await signedIn({ stats: mkStats({ newToday: 1 }), decks: [mkDeck('d1', 'French', { newCount: 1, newTotal: 1 }), mkDeck('d2', 'Spanish', { newCount: 1, newTotal: 1 })],
      study: { cards: [card('c1', 'Bonjour?', 'd1')], counts: {}, truncated: false, nextDue: null } });
    assert.match(page.$('.hero-card-front').textContent, /Bonjour/);
    page.eval("A.deleteDeck('d1'); render();");
    await page.settle(10);
    assert.equal(page.$('.hero-card-front'), null);
    assert.ok(!page.$('.hero-card').getAttribute('aria-label').includes('Bonjour'));
  });

  test('the hero card’s accessible name starts with its deck name, so it contains the visible label', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French', { newCount: 1, newTotal: 1 })], stats: mkStats({ newToday: 1 }), study: { cards: [card('c1', 'Bonjour?')], counts: {}, truncated: false, nextDue: null } });
    assert.equal(page.$('.hero-card').getAttribute('aria-label'), 'French. Study all decks, starting with: Bonjour?');
  });

  test('Coming up says "Nothing coming up" when exams exist but none are ahead', async () => {
    const some = await signedIn({ decks: [mkDeck('d1', 'French')], exams: [exam('e1', 'Old', -3), exam('c1', 'Lab', 1, { kind: 'coursework', doneAt: Date.now() })] });
    assert.match(norm(some.$('.coming-card')), /Coming up Nothing coming up Go to Exams/);
  });

  test('phone CSS: menu items 44px, toasts above the tab bar, hero eyebrow hidden, no sideways maths, no dead rules', () => {
    assert.match(css, /@media \(max-width: 640px\) \{ \.menu-item \{ min-height: 2\.75rem; \} \}/);
    assert.match(css, /\.toasts \{ bottom: calc\(5\.5rem \+ env\(safe-area-inset-bottom\)\); \}/);
    assert.match(css, /\.hero-text \.eyebrow \{ display: none; \}/);
    assert.match(css, /\.card-face \.katex \{ display: inline-block; max-width: 100%; overflow-x: auto;/);
    assert.match(css, /animation-iteration-count: 1 !important/);
    for (const dead of ['.header-username', '.stat-cell-value.amber', '.btn-label', '.btn-disabled']) assert.ok(!css.includes(dead), dead);
  });
});

describe('round 3: the hero promises the first card, a chart tip only lives with its chart', () => {
  const review = (id, front) => mkCard({ id, front, noteId: 'n' + id, state: 'review', due: 1, stability: 5, difficulty: 5, interval: 5, reviews: 2, lastReview: Date.now() - 5 * DAY });
  const sixDue = ['Alpha?', 'Bravo?', 'Charlie?', 'Delta?', 'Echo?', 'Foxtrot?'].map((f, i) => review('c' + (i + 1), f));

  test('"Study all decks" opens on the card the hero shows, though reviews are shuffled for each session', async () => {
    const page = await signedIn({ decks: [mkDeck('d1', 'French', { reviewCount: 6, dueCount: 6 })], stats: mkStats({ dueNow: 6 }),
      study: { cards: sixDue, counts: {}, truncated: false, nextDue: null } });
    assert.match(page.$('.hero-card-front').textContent, /Alpha\?/);
    const real = Math.random;   // the page shares this Math
    try {
      for (const roll of [0, 0.5, 0.999]) {   // three different shuffles, none of which leaves Alpha in front by luck
        Math.random = () => roll;
        await page.click('[data-key="btn-study-all"]');
        assert.equal(page.eval('state.study.current.id'), 'c1', `roll ${roll}`);
        page.eval("location.hash = '#/'");
        await page.settle(40);
        page.eval('state.study = null');
      }
    } finally { Math.random = real; }
  });

  test('the demo hero and its first card are the same card', async () => {
    const page = await demo();
    const hero = page.$('.hero-card-front').textContent;
    await page.click('[data-key="btn-study-all"]');

    assert.equal(page.eval('Notes.faces(state.study.current).question'), hero);
  });

  test('the chart tooltip is in the page only while it is showing, and leaving the page removes it', async () => {
    const page = await demo();
    assert.equal(page.all('.viz-tip').length, 0, 'none at load');
    page.eval("vizTip.show([{ value: 'No answers', label: 'Mon 6 Apr' }], 40, 40)");
    assert.equal(page.all('.viz-tip').length, 1);
    page.eval('vizTip.hide()');
    assert.equal(page.all('.viz-tip').length, 0, 'hiding takes it out of the page: a display rule can never leave it showing');
    page.eval("vizTip.show([{ value: 'No answers', label: 'Mon 6 Apr' }], 40, 40)");
    page.eval("location.hash = '#/exams'");
    await page.settle(30);
    assert.equal(page.all('.viz-tip').length, 0, 'a page change drops a tip left from a chart');
  });

  test('the demo example reviews spread: Hard, Good and Easy are three different days', async () => {
    const page = await demo();
    const spread = page.eval(`(async () => {
      const q = await api.get('/api/study');
      return q.cards.filter(c => c.state === 'review').map(c => {
        const exam = state.decks.find(d => d.id === c.deckId).effectiveExamId;
        const e = exam && state.exams.find(x => x.id === exam);
        const by = e ? Scheduler.addStudyDays(e.examAt, -1, TZ) : null;
        return [2, 3, 4].map(g => Scheduler.preview(c, g, Date.now(), TZ, { dueBy: by }).interval);
      });
    })()`);
    const rows = await spread;
    assert.ok(rows.length >= 3);
    for (const r of rows) assert.ok(r[0] < r[1] && r[1] < r[2], r.join('/'));
  });

  test('CSS: exams stay one centred column, wide home is a 2x2 grid, study centres', () => {
    assert.ok(!/\.exams-list \{ display: grid/.test(css), 'no multi-column exams grid');
    assert.match(css, /\.main\.is-exams > \* \{ max-width: 60rem; margin-inline: auto; \}/);
    assert.ok(!css.includes('.page-home'), 'home is not centred vertically');
    assert.match(css, /grid-template-areas: "hero side" "stats decks"/);
    assert.match(css, /\.study-content \{ justify-content: center/);
  });
});
