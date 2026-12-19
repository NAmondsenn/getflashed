// The signed-out page: the real app in demo mode on the sample decks, nothing saved, no data route ever asked, and a
// sign-in card and button for the way in. Runs public/app.js whole in a vm with a small stand-in for the browser
// (test/fake-dom.js) and a recorder for every fetch.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPage } = require('./fake-dom');

const SAM = { id: 'a1b2c3d4-0000-4000-8000-000000000001', username: 'sam', displayName: 'Sam', role: 'user', status: 'pending' };
const CARD_FOOT = 'This preview doesn’t save changes.';
const TITLE = 'Start making flashcards';
const INTRO = 'Make flashcards for each subject and study them. Cards you get wrong come back sooner. New sign-ups require approval.';
const NEEDED = 'Sign in to use this.';

async function boot(opts = {}) {
  const page = createPage(opts);
  await page.settle(20);
  return page;
}
const hrefs = el => el.querySelectorAll('a').map(a => a.getAttribute('href'));
const deckCards = page => page.$$('.decks-card .deck-row:not(.sub)');
// Everything that must never happen, said once: no data route was asked.
const noDataCalls = page => assert.deepEqual(page.dataCalls(), [], 'no request to a data route');
// What the home page says about the first deck: its name, card count and the chips.
const homeNumbers = page => deckCards(page).map(c => c.textContent);
// Flips and grades every card with `key` until the session is over; returns the next-interval labels each card showed.
async function gradeAll(page, key) {
  const shown = [];
  for (let turns = 0; page.eval('state.view') === 'study'; turns++) {
    assert.ok(turns < 40, 'the session ended');
    if (page.$('.rating-buttons').classList.contains('hidden')) await page.press(' ');
    shown.push({ state: page.eval('state.study.current.state'), labels: page.$$('.rating-interval').map(e => e.textContent) });
    await page.press(key);
  }
  return shown;
}

describe('signed out: the demo home', () => {
  test('shows the real app with the sample decks, counts and a stats strip, not the numbers preview', async () => {
    const page = await boot();
    assert.deepEqual(page.fetches.map(f => f.url).sort(), ['/api/auth-options', '/api/me']);
    const cards = homeNumbers(page);
    assert.equal(cards.length, 3);
    assert.match(cards[0], /The Solar System/);
    assert.match(cards[1], /World War II/);
    assert.match(cards[2], /Artificial Intelligence/);
    assert.match(cards[0], /The planets, their order and a little gravity\./);
    assert.match(cards[1], /Key dates, the two sides and how the war ended\./);
    assert.ok(!/ago|Not studied|Just now/.test(cards.join(' ')), 'no last-studied label on the samples');
    assert.match(cards[0], /7 cards/);   // a cloze with two blanks makes two cards
    assert.match(cards[1], /7 cards/);   // a reverse note and a two-blank cloze make two each
    assert.match(cards[2], /7 cards/);
    assert.match(cards[0], /\d+ new/);
    assert.match(cards[0], /\d+ due/);
    // The example numbers stand in for zeros; Due now is the real count, the same as the hero says.
    const due = page.eval('state.stats.dueNow');
    assert.ok(due > 0);
    assert.ok(page.$('.home-hero').textContent.includes(`${due} to review`));
    assert.match(page.$('.stat-totals').textContent, /9 days.*Streak.*612.*Reviews in all/);
    assert.match(page.$('.stat-today').textContent, /88% right this week/);
    assert.ok(page.hasText('Your decks'));
    assert.ok(page.hasText('Study all decks'), 'the study button a real user sees');
    assert.ok(!page.hasText('Live preview'));
    assert.ok(page.$('.header'), 'the real header');
    noDataCalls(page);
  });

  test('has Sign in and Create an account links in the header, never a fetch', async () => {
    const page = await boot();
    const header = page.$('.header');
    const link = header.querySelector('.header-signin');
    assert.ok(link, 'the header link');
    assert.equal(link.textContent, 'Sign in');
    assert.equal(link.getAttribute('href'), '/auth/start?via=password');
    assert.equal(header.querySelector('.header-create').getAttribute('href'), '/auth/start?via=signup');
    assert.ok(!page.fetches.some(f => f.url.startsWith('/auth/')), 'nothing fetched from /auth');
    // The signed-in menu is not here: no account, no sign-out.
    assert.ok(!page.hasText('Signed in as'));
    assert.equal(page.button('Sign out'), null);
  });

  test('has the sign-in card on home: heading, line, the two buttons and the link, Google and its divider only when offered', async () => {
    const withGoogle = await boot({ options: { google: true } });
    const card = withGoogle.$('.signin-card');
    assert.ok(card);
    assert.equal(card.querySelector('.signin-title').textContent, TITLE);
    assert.equal(card.querySelector('.signin-intro').textContent, INTRO);
    assert.deepEqual(hrefs(card), ['/auth/start?via=google', '/auth/start?via=password', '/auth/start?via=signup']);
    assert.deepEqual(card.querySelectorAll('a').map(a => a.textContent.trim()), ['Continue with Google', 'Sign in with Tidal', 'Create an account']);
    assert.ok(card.querySelector('a.google-button .google-mark'), 'the Google G');
    assert.ok(card.querySelector('.or-divider'), 'the divider');
    assert.equal(card.querySelector('.or-divider').textContent.trim(), 'or');
    assert.ok(card.querySelector('a.signin-button.btn-primary').textContent.includes('Sign in with Tidal'));
    assert.equal(card.querySelector('.signin-switch').textContent.replace(/\s+/g, ' ').trim(), 'New here? Create an account');
    assert.equal(card.querySelector('.signin-switch a').textContent, 'Create an account');
    assert.equal(card.querySelector('.signin-foot'), null);
    assert.ok(!card.textContent.includes(CARD_FOOT), 'the foot line is gone');
    assert.equal(card.querySelectorAll('input').length, 0, 'no username or password boxes: passwords are only typed on Tidal’s page');
    assert.ok(!withGoogle.hasText('Preview: nothing here is saved.'), 'the monospace preview line is gone');
    assert.ok(!withGoogle.hasText('Create a Tidal account'));

    for (const options of [{ google: false }, null]) {   // null: Tidal's options could not be had
      const without = await boot({ options });
      const c = without.$('.signin-card');
      assert.deepEqual(hrefs(c), ['/auth/start?via=password', '/auth/start?via=signup']);
      assert.ok(!without.hasText('Continue with Google'));
      assert.equal(c.querySelector('.google-button'), null);
      assert.equal(c.querySelector('.or-divider'), null, 'no divider without Google');
      assert.ok(!c.textContent.includes(CARD_FOOT), 'the foot line is gone');
    }
  });

  test('on desktop the home top is two columns: the card is the second, and comes first in the page for phones', async () => {
    const page = await boot();
    const top = page.$('.home-layout');
    assert.ok(top);
    assert.ok(top.querySelector('.home-side .signin-card'));
    assert.ok(top.querySelector('.home-hero'));
    const flow = [...top.querySelectorAll('.home-hero, .home-side, .home-stats-wrap, .decks-card')].map(c => c.className.split(' ')[0]);
    assert.deepEqual(flow, ['home-hero', 'home-stats-wrap', 'home-side', 'decks-card'], 'two columns in the source: hero over the numbers, card over the decks');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
    assert.match(css, /@media \(min-width: 1001px\) \{\s*\.home-layout \{ grid-template-columns: minmax\(0, 1fr\) 23.5rem;/);
    assert.match(css, /@media \(min-width: 1600px\) \{\s*(\/\*[^*]*\*\/\s*)?\.home-layout \{ grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\); grid-template-areas: "hero side" "stats decks";/);
  });

  test('?signin=failed says so on the card, and the address bar is cleaned', async () => {
    const page = await boot({ search: '?signin=failed' });
    const card = page.$('.signin-card');
    assert.ok(card.textContent.includes('Signing in didn’t finish. Try again.'));
    const kids = card.children.map(c => c.className);
    assert.ok(kids.findIndex(c => c.includes('auth-error')) > -1 && kids.findIndex(c => c.includes('auth-error')) < kids.findIndex(c => c.includes('signin-button')), 'the message is above the buttons');
    assert.equal(page.location.search, '');
    const cancelled = await boot({ search: '?signin=cancelled' });
    assert.ok(!cancelled.hasText('didn’t finish'));
  });

  test('a waiting account gets the waiting card in the card’s place, the demo behind it, and is checked every 30 seconds', async () => {
    const page = await boot({ me: { account: SAM, tidalUrl: 'http://tidal.example' } });
    const card = page.$('.signin-card');
    assert.ok(card.classList.contains('waiting-card'));
    assert.ok(card.textContent.includes('Thanks for signing up, Sam. New sign-ups require admin approval.'));
    assert.deepEqual(hrefs(card), [], 'no sign-in links in the waiting card');
    assert.equal(page.$$('.signin-card').length, 1);
    assert.equal(deckCards(page).length, 3, 'the demo is still there to look at');
    assert.equal(page.eval('waiter && waiter.running'), true, 'the approval check is running');
    assert.equal(page.$('.header-signin'), null, 'no second sign-in button for a waiting account');
    noDataCalls(page);

    const declined = await boot({ me: { account: { ...SAM, status: 'declined' } } });
    assert.ok(declined.$('.signin-card').textContent.includes('This account was not approved.'));
    assert.equal(declined.eval('waiter === null || waiter.running === false'), true);
  });

  test('a waiting account’s Sign out ends its session on the server (the one call besides the sign-in questions) and shows the plain demo', async () => {
    const page = await boot({ me: { account: SAM }, fetchOther: (url, opts, json) => json(200, { ok: true }) });
    await page.click(page.button('Sign out'));
    assert.deepEqual(page.dataCalls().map(c => `${c.method} ${c.url}`), ['POST /api/logout']);
    assert.equal(page.eval('state.waiting'), null);
    assert.deepEqual(hrefs(page.$('.signin-card')), ['/auth/start?via=password', '/auth/start?via=signup']);
    assert.equal(deckCards(page).length, 3);
  });

  test('a reload shows the untouched sample again', async () => {
    const first = await boot();
    const before = homeNumbers(first);
    await first.click('.deck-row-name');
    await first.click('[data-key="btn-study"]');
    await gradeAll(first, '4');
    await first.click(first.button('Back to deck'));
    await first.click(first.button('GetFlashed: all decks'));
    assert.notDeepEqual(homeNumbers(first), before, 'the answers changed this page’s home');
    assert.ok(first.$('.stat-today').textContent.includes('reviews'));
    assert.ok(first.eval('state.stats.reviewsToday') > 24, 'the grades were added to the example count');
    const again = await boot();
    assert.deepEqual(homeNumbers(again), before);
    assert.equal(again.eval('state.stats.reviewsToday'), 24);
    noDataCalls(first);
    noDataCalls(again);
  });
});

describe('signed out: small things', () => {
  test('the header keeps its sign-in and the page its New deck button, which is not in the header', async () => {
    const page = await boot();
    assert.equal(page.$('.header-signin').textContent, 'Sign in');
    assert.equal(page.$('.header [data-key="btn-new-deck"]'), null);
    assert.ok(page.$('main [data-key="btn-new-deck"]'));
    // The layout itself (scrollWidth at 320 to 430 px) needs a real browser; this harness has no layout. It was measured
    // in Chromium: scrollingElement.scrollWidth equalled the viewport at 320, 360, 390, 430 and 1200 px.
  });

  test('no tile shows a stray dot', async () => {
    const page = await boot();
    assert.ok(page.$('.stat-today').textContent.includes('88% right this week'));
    assert.ok(!page.$('.stat-totals').textContent.includes('·') && !page.$('.stat-today').textContent.includes('·'));
    await page.click('.deck-row-name');
    assert.ok(!page.$('.stats-bar').textContent.includes('·'), 'the deck page’s tiles have no stray dot either');
  });

  test('the demo keeps its study choices in the page, not in the browser', async () => {
    const page = await boot();
    await page.click('.deck-row-name');
    await page.click('[data-key="btn-study"]');
    await page.click('[data-key="study-typing"]');
    assert.equal(page.eval('state.study.typing'), true, 'the choice works');
    assert.equal(page.eval("prefs.get('typeAnswers', false)"), true);
    page.eval("prefs.set('readAloud', true)");
    assert.equal(page.localStorage.length, 0, 'nothing in localStorage');
    const fresh = await boot();
    assert.equal(fresh.eval("prefs.get('typeAnswers', false)"), false, 'a reload forgets it');
  });
});

describe('an approved account leaves the demo', () => {
  const APPROVED = { ...SAM, status: 'approved' };
  const card = { id: 'c1', deckId: 'd1', noteId: 'n1', template: 'basic', ord: 0, front: 'Q', back: 'A', tags: [], suspended: false, buriedUntil: null,
    createdAt: 1, state: 'new', step: 0, ease: 2.5, stability: null, difficulty: null, interval: 0, due: 0, reviews: 0, lapses: 0, lastReview: null };
  const deck = { id: 'd1', name: 'Real deck', description: '', createdAt: 1, lastStudied: null, parentId: null, color: null, speechFront: '', speechBack: '',
    examId: null, effectiveExamId: null, cardCount: 1, suspendedCount: 0, newCount: 1, newLimit: 20, newTotal: 1, learningCount: 0, reviewCount: 0, dueCount: 0, examPace: null };
  const stats = { totalCards: 1, newCards: 1, newToday: 1, learningNow: 0, dueNow: 0, reviewsToday: 0, totalReviews: 0, accuracy: null, streak: 0, sparkline: [0] };

  test('boots to the real app: the server is asked for the decks, and a grade is queued under the account', async () => {
    const answers = [];
    const page = await boot({
      me: { account: APPROVED },
      fetchOther: (url, opts, json) => {
        if (url === '/api/decks') return json(200, [deck]);
        if (url === '/api/stats') return json(200, stats);
        if (url === '/api/exams') return json(200, []);
        if (url === '/api/settings') return json(200, { newPerDay: 20 });
        if (url === '/api/decks/d1/study') return json(200, { cards: [card], counts: {}, truncated: false, nextDue: null });
        if (url === '/api/decks/d1/cards') return json(200, [card]);
        if (url === '/api/cards/c1/review') { answers.push(JSON.parse(opts.body)); return new Promise(() => {}); }   // never answers: it stays queued
        return json(404, { error: 'Not found' });
      },
    });
    assert.equal(page.eval('state.demo'), false);
    assert.equal(page.eval('demo'), null);
    assert.ok(page.fetches.some(f => f.url === '/api/decks'), 'the decks were really fetched');
    assert.ok(page.hasText('Real deck'));
    // The signed-in numbers are the server's, not the demo's examples.
    const tiles = page.$('.home-stats').textContent;
    assert.ok(tiles.includes('0 days') && tiles.includes('No answers this week yet') && tiles.includes('Reviews in all'));
    assert.ok(!tiles.includes('612') && !tiles.includes('88%'));
    assert.ok(!page.hasText('The Solar System'), 'none of the sample');
    assert.equal(page.$('.header-signin'), null);

    await page.click('.deck-row-name');
    await page.click('[data-key="btn-study"]');
    await page.press(' ');
    await page.press('3');
    const queued = JSON.parse(page.localStorage.getItem(`gf.pendingAnswers.${APPROVED.id}`));
    assert.equal(queued.length, 1);
    assert.equal(queued[0].cardId, 'c1');
    assert.equal(queued[0].rating, 3);
    assert.equal(answers.length, 1, 'and it goes to the server');
    assert.ok(page.fetches.some(f => f.url === '/api/cards/c1/review' && f.method === 'POST'));
  });
});

describe('signed out: studying the demo', () => {
  test('open a deck, browse its cards, study, flip, grade, see intervals and the summary, with no data request', async () => {
    const page = await boot();
    await page.click('.deck-row-name');
    assert.equal(page.location.hash, '#/deck/demo-deck-1');
    assert.ok(page.hasText('The Solar System'));
    assert.ok(page.hasText('Which planet is closest to the Sun?'), 'its cards are listed');
    assert.ok(page.hasText('Name the four rocky planets.'));
    assert.ok(page.$('[data-key="btn-study"]'));

    await page.click('[data-key="btn-study"]');
    assert.equal(page.eval('state.view'), 'study');
    assert.ok(page.$('.card-flip-container'));
    assert.equal(page.$('.rating-buttons').classList.contains('hidden'), true, 'the answer is not shown yet');
    await page.press(' ');
    assert.equal(page.$('.rating-buttons').classList.contains('hidden'), false, 'flipped: the grades show');
    const labels = page.$$('.rating-btn').map(b => b.querySelector('.rating-label').textContent);
    assert.deepEqual(labels, ['Again', 'Hard', 'Good', 'Easy']);
    const intervals = page.$$('.rating-interval').map(e => e.textContent);
    assert.equal(intervals.length, 4);
    assert.ok(intervals.every(t => /^\d+(\.\d+)? (min|hours?|days?|months?|years?)$/.test(t)), `next-interval labels, in words: ${intervals}`);
    assert.equal(page.eval('state.study.current.state'), 'review', 'a due card comes first');
    assert.equal(intervals[0], '10 min', 'forgetting a review card relearns it in 10 minutes');

    // Grade everything with Easy until the session ends (a learning card comes back until it is graduated).
    const shown = await gradeAll(page, '4');
    const fresh = shown.find(c => c.state === 'new');
    assert.ok(fresh, 'new cards were studied too');
    assert.equal(fresh.labels[0], '1 min');
    assert.equal(fresh.labels[2], '10 min');
    assert.equal(page.eval('state.view'), 'results');
    assert.ok(page.$('.results-actions'));
    assert.ok(page.hasText('Back to deck'));
    noDataCalls(page);
    assert.equal(page.localStorage.length, 0, 'the demo wrote nothing to the browser');
  });

  test('grading changes what the deck and home say, in this page only', async () => {
    const page = await boot();
    const before = page.eval('state.decks.map(d => [d.id, d.newTotal, d.dueCount])');
    await page.click('.deck-row-name');
    await page.click('[data-key="btn-study"]');
    await page.press(' ');
    await page.press('1');   // Again on the first card, whatever it is
    const answers = page.eval('state.study.answers');
    assert.equal(answers, 1);
    assert.equal(page.eval('state.study.ratings[1]'), 1);
    page.eval("location.hash = '#/'");
    await page.settle(20);
    assert.equal(page.eval('state.stats.reviewsToday'), 25);
    assert.equal(page.eval('state.stats.totalReviews'), 613);
    assert.notDeepEqual(page.eval('state.decks.map(d => [d.id, d.newTotal, d.dueCount])'), before);
    noDataCalls(page);
  });

  test('undo takes the answer back in the demo too', async () => {
    const page = await boot();
    await page.click('.deck-row-name');
    await page.click('[data-key="btn-study"]');
    const first = page.eval('state.study.current.id');
    await page.press(' ');
    await page.press('3');
    assert.equal(page.eval('state.study.answers'), 1);
    await page.press('z');
    await page.settle(10);
    assert.equal(page.eval('state.study.answers'), 0);
    assert.equal(page.eval('state.study.current.id'), first);
    noDataCalls(page);
  });

  test('practice, reverse and quiz run on the demo’s cards; the shuffle and answers stay in the page', async () => {
    const page = await boot();
    await page.click('.deck-row-name');
    await page.click(page.button('More deck actions'));
    await page.click(page.button('Practice all'));
    assert.equal(page.eval('state.view'), 'study');
    assert.equal(page.eval('state.study.practice'), true);
    page.eval("location.hash = '#/deck/demo-deck-2'");
    await page.settle(20);
    await page.click(page.button('Quiz'));
    assert.equal(page.eval("state.study && state.study.mode"), 'choice');
    noDataCalls(page);
  });

  test('searching finds the demo’s decks and cards', async () => {
    const page = await boot();
    page.eval('openSearch()');
    await page.settle();
    page.eval("runSearch('VE Day')");
    await page.settle(20);
    assert.equal(page.eval('state.searchResults.cards.length'), 1);
    noDataCalls(page);
  });
});

describe('signed out: what needs an account', () => {
  // Opens the dialog, checks it says so and offers the way in, and closes it again.
  async function promptAfter(page, act) {
    await act();
    assert.ok(page.$('.modal'), 'a dialog opened');
    const dialog = page.$('.modal');
    assert.ok(dialog.textContent.includes(NEEDED), 'it says to sign in');
    assert.ok(hrefs(dialog).includes('/auth/start?via=password'), 'with the way in');
    assert.ok(!dialog.textContent.includes(CARD_FOOT), 'the foot line is gone');
    await page.click(dialog.querySelectorAll('button').find(b => b.textContent.trim() === 'Close'));
    assert.equal(page.$('.modal'), null);
  }

  test('new deck, import, settings from the menu and the header', async () => {
    const page = await boot();
    await promptAfter(page, () => page.click(page.button('New deck')));
    await promptAfter(page, async () => { await page.click(page.button('More options')); await page.click(page.button('Import…')); });
    await promptAfter(page, async () => { await page.click(page.button('More options')); await page.click(page.button('Settings')); });
    // The menu keeps the shortcuts and has no sign-out.
    await page.click(page.button('More options'));
    assert.ok(page.button('Keyboard shortcuts'));
    assert.equal(page.button('Sign out'), null);
    assert.equal(page.$$('.menu-item').some(i => /Manage your account/.test(i.textContent)), false);
    noDataCalls(page);
  });

  test('on a deck: add, bulk add, AI, sub-deck, edit, delete, export', async () => {
    const page = await boot();
    await page.click('.deck-row-name');
    for (const label of ['Add card', 'Bulk add', 'Generate with AI', 'Sub-deck']) {
      await promptAfter(page, () => page.click(page.button(label)));
    }
    for (const label of ['Edit', 'Delete', 'Export']) {
      await promptAfter(page, async () => { await page.click(page.button('More deck actions')); await page.click(page.button(label)); });
    }
    // The deck is still there, with its cards.
    assert.equal(page.eval('state.decks.length'), 3);
    assert.ok(page.hasText('Which planet is closest to the Sun?'));
    // The keys for them say the same.
    await promptAfter(page, () => page.press('a'));
    noDataCalls(page);
  });

  test('Stats draws its charts from the example numbers and never asks to sign in', async () => {
    const page = await boot();
    await page.click(page.$('.tabs a[href="#/stats"]'));
    await page.settle(10);
    assert.equal(page.location.hash, '#/stats');
    assert.equal(page.eval('state.view'), 'stats');
    assert.ok(!page.hasText(NEEDED), 'no “Sign in to use this.”');
    const tiles = page.$('.stats-strip').textContent;
    assert.match(tiles, /Streak.*9 days/);
    assert.match(tiles, /Remembered \(30 days\).*88%/);
    for (const chart of ['heatmap', 'forecast', 'retention']) assert.ok(page.$(`[data-chart="${chart}"] svg`), `${chart} is drawn`);
    assert.ok(page.$$('.viz-mark').length > 10, 'forecast bars');
    assert.ok(page.$('.viz-line'), 'the retention line');
    assert.ok(page.hasText('Most forgotten') && page.hasText('Nothing forgotten yet.'));
    assert.deepEqual(page.$$('.data-table tbody th a').slice(0, 3).map(a => a.textContent), ['Artificial Intelligence', 'The Solar System', 'World War II']);
    assert.equal(page.$('.tabs a[aria-current="page"]').textContent, 'Stats');
    assert.ok(page.$('.header'), 'the header is still there');
    noDataCalls(page);
  });

  test('Exams lists the three examples with countdowns and the Next flag, and still asks to sign in to change them', async () => {
    const page = await boot();
    await page.click(page.$('.tabs a[href="#/exams"]'));
    await page.settle(10);
    assert.equal(page.location.hash, '#/exams');
    assert.ok(!page.$('.modal'), 'no prompt just for looking');
    const cards = page.$$('.exam-card');
    assert.equal(cards.length, 3);
    // Soonest first: the coursework in 5 days, the test in 12, the exam in 26.
    assert.match(cards[0].textContent, /World War II essay/);
    assert.match(cards[0].textContent, /Coursework/);
    assert.match(cards[1].textContent, /The Solar System test/);
    assert.match(cards[1].textContent, /Main hall/);
    assert.match(cards[2].textContent, /Artificial Intelligence exam/);
    // Countdown text depends on the hour the test runs, so check the calendar days from the entries themselves.
    const calendarDays = page.eval(`state.exams.map(e => Math.round((new Date(e.examAt).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000))`);
    assert.deepEqual(Array.from(calendarDays), [5, 12, 26]);
    for (const c of cards) assert.match(c.querySelector('.countdown-main').textContent, /^\d+d/);
    // Urgency is in words: this week for the first, nothing for the others; Next only on the first.
    assert.deepEqual(page.$$('.exam-flag.next').map(f => f.textContent), ['Next']);
    assert.ok(cards[0].querySelector('.exam-flag.next'));
    assert.equal(cards[0].querySelector('.exam-flag.urgency').textContent, 'This week');
    assert.ok(cards[0].classList.contains('urgent-2'));
    assert.ok(cards[1].querySelector('.exam-flag.urgency').hasAttribute('hidden'));
    assert.ok(hrefs(cards[1]).some(href => href.startsWith('#/deck/demo-deck-1')), 'the linked deck is a link');
    noDataCalls(page);
    // Changing them needs an account.
    await page.click('[data-key="btn-new-exam"]');
    assert.ok(page.$('.modal').textContent.includes(NEEDED));
    noDataCalls(page);
  });

  test('home shows the example exams as badges on the decks, and the deck page keeps its menu', async () => {
    const page = await boot();
    const badges = page.$$('.decks-card .deck-card-exam');
    assert.equal(badges.length, 3);
    assert.match(badges[0].textContent, /The Solar System test/);
    assert.ok(!page.$('.coming-card'), 'signed out, the side column is still the sign-in card');
    // Pinned, so the test does not depend on today's date: every example exam 12 days out (prep opens at 7), then 3 days out.
    page.eval('state.exams.forEach(e => { e.examAt = Date.now() + 12 * 86400000; }); render();');
    await page.click('.deck-row-name');
    await page.click(page.button('More'));
    const items = () => page.$$('.menu button, .menu a').map(m => m.textContent);
    assert.ok(items().length > 0 && items().every(t => !/Exam prep/.test(t)), '12 days out, prep is not open yet');
    page.eval('state.exams.forEach(e => { e.examAt = Date.now() + 3 * 86400000; }); render();');
    assert.ok(items().some(t => /Exam prep/.test(t)), '3 days out, prep is open');
    noDataCalls(page);
  });

  test('explain and edit while studying say so too', async () => {
    const page = await boot();
    await page.click('.deck-row-name');
    await page.click('[data-key="btn-study"]');
    await promptAfter(page, () => page.click('[data-key="study-edit"]'));
    await page.press(' ');
    await promptAfter(page, () => page.press('x'));
    assert.equal(page.eval('state.study.answers'), 0, 'studying carried on untouched');
    noDataCalls(page);
  });

  test('a waiting account sees the same prompt, worded for waiting', async () => {
    const page = await boot({ me: { account: SAM } });
    await page.click(page.button('New deck'));
    const dialog = page.$('.modal');
    assert.ok(dialog.textContent.includes('waiting for approval'));
    assert.deepEqual(hrefs(dialog).filter(h => h.startsWith('/auth/')), [], 'nothing to sign in to: it has an account');
    noDataCalls(page);
  });

  test('anything the stand-in does not know is refused without leaving the page', async () => {
    const page = await boot();
    for (const [method, url] of [['GET', '/api/exams/x/prep'], ['POST', '/api/decks'], ['PUT', '/api/settings'], ['DELETE', '/api/account'], ['GET', '/api/tidal']]) {
      const result = await page.eval(`api.req(${JSON.stringify(method)}, ${JSON.stringify(url)}).then(() => 'answered', e => e.message)`);
      assert.equal(result, NEEDED, `${method} ${url}`);
    }
    noDataCalls(page);
  });
});

describe('the page’s files', () => {
  test('index.html loads demo.js after scheduler.js and notes.js and before app.js', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const at = name => html.indexOf(`/${name}`);
    assert.ok(at('demo.js') > at('scheduler.js') && at('demo.js') > at('notes.js') && at('demo.js') < at('app.js'));
  });

  test('app.js sends every call to the stand-in while signed out, apart from the three public questions', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.match(src, /Demo\.isPublic\(url\)/);
    assert.ok(!/api\/preview/.test(src));
  });
});

describe('the home cards’ look', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
  const rule = sel => css.split('\n').reduce((out, l, i, a) => out ?? (l.startsWith(sel + ' {') ? a.slice(i, i + a.slice(i).findIndex(x => x.includes('}')) + 1).join('\n') : null), null);

  test('are plain: no ruled lines, no margin line, and the same corners as the tiles and strips', () => {
    const card = rule('.decks-card');
    assert.ok(card && !/repeating-linear-gradient/.test(card), 'no ruled lines');
    assert.match(card, /border-radius: var\(--r-card\);/);
    assert.match(rule('.stat-card'), /border-radius: var\(--r-card\);/);
    assert.match(rule('.stat-cell'), /border-radius: var\(--r-card\);/);
    assert.match(css, /\.home-side \.auth-box \{[^}]*border-radius: var\(--r-card\)/);
  });

  test('the interface scales with one root size on wide screens, in rem, so nothing that measures the page sees a zoom', () => {
    assert.match(css, /^html \{ font-size: clamp\(100%, min\(calc\(100% \+ \(100vw - 1500px\) \* 0\.016\), calc\(90vh \/ var\(--home-rem, 57\)\)\), 250%\); \}/m);
    assert.ok(!/(^|[^-\w])zoom\s*:/.test(css), 'no CSS zoom');
    assert.match(rule('.main'), /max-width: 92rem/);
  });

  test('the wide home takes nine tenths of the window from the top: nothing stretched to reach the bottom', () => {
    const wide = css.slice(css.indexOf('@media (min-width: 1600px) {'), css.indexOf('/* ── Wide screens: the study block'));
    assert.ok(!/100vh/.test(wide), 'no row grows to the window');
    assert.match(wide, /\.main\.is-home \{ padding-top: 1\.25rem; padding-bottom: 1\.25rem; \}/);
    assert.match(wide, /\.home-stats \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); grid-template-rows: auto 1fr; grid-template-areas: "today totals" "week week";/);
  });
});

describe('card content cannot carry styles', () => {
  test('renderRich asks the sanitizer to drop style attributes and still runs maths', async () => {
    const page = await boot();
    const seen = [];
    page.context.marked = { parse: t => t };
    page.context.DOMPurify = { sanitize: (html, opts) => { seen.push(opts); return html; } };
    let maths = 0;
    page.context.renderMathInElement = () => { maths++; };
    page.eval("renderRich(document.createElement('div'), 'a $x^2$ <span style=\"color:red\">x</span>')");
    assert.equal(seen.length, 1);
    assert.deepEqual([...seen[0].FORBID_ATTR], ['style']);
    assert.deepEqual([...seen[0].ADD_ATTR], ['target', 'rel']);
    assert.equal(maths, 1, 'KaTeX still runs');
  });
});

describe('the study screen in look A', () => {
  const startAll = async () => {
    const page = await boot();
    await page.click(page.button('Study all decks'));
    assert.equal(page.eval('state.view'), 'study');
    return page;
  };
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
  // The declarations of the first rule that starts a line with exactly this selector.
  const block = sel => {
    const at = css.split('\n').findIndex(l => l.startsWith(sel + ' {'));
    if (at < 0) return '';
    const rest = css.split('\n').slice(at).join('\n');
    return rest.slice(rest.indexOf('{') + 1, rest.indexOf('}'));
  };
  const squash = el => el.textContent.replace(/\s+/g, ' ').trim();

  test('the header has a Decks link, the session name and a progress bar with "1 of N"', async () => {
    const page = await startAll();
    const head = page.$('.study-header');
    const back = head.querySelector('a.back-btn');
    assert.equal(back.textContent.trim(), 'Decks');
    assert.equal(back.getAttribute('href'), '#/');
    assert.equal(head.querySelector('.study-session-name').textContent.trim(), 'All decks');
    const bar = head.querySelector('[role="progressbar"]');
    assert.ok(bar, 'the progress bar is in the header');
    assert.equal(bar.getAttribute('aria-valuenow'), '0');
    const total = page.eval('state.study.total');
    assert.equal(bar.getAttribute('aria-valuemax'), String(total));
    assert.equal(squash(head.querySelector('.study-count')), `1 of ${total}`);
  });

  test('a deck session names the deck and still goes back to the deck', async () => {
    const page = await boot();
    await page.click('.deck-row-name');
    await page.click('[data-key="btn-study"]');
    const head = page.$('.study-header');
    assert.equal(head.querySelector('.study-session-name').textContent.trim(), 'The Solar System');
    assert.equal(head.querySelector('a.back-btn').textContent.trim(), 'Decks');
    assert.equal(head.querySelector('a.back-btn').getAttribute('href'), '#/deck/demo-deck-1');
  });

  test('the tool buttons have visible labels and aria-labels, and keep their data-keys', async () => {
    const page = await startAll();
    const tools = page.$$('.study-header .study-tool');
    const byKey = Object.fromEntries(tools.map(t => [t.getAttribute('data-key'), t]));
    assert.equal(byKey['study-typing'].textContent.trim(), 'Type answer');
    assert.equal(byKey['study-edit'].textContent.trim(), 'Edit');
    assert.equal(byKey['study-undo'].textContent.trim(), 'Undo');
    for (const t of tools) {
      assert.equal(t.getAttribute('aria-label'), t.textContent.trim(), 'the accessible name is the visible label');
      assert.ok(t.getAttribute('title').length > t.textContent.trim().length, 'the longer words are the tooltip');
      assert.ok(t.querySelector('.tool-label'), 'and a label that phones hide');
    }
    await page.click(byKey['study-typing']);
    assert.equal(page.eval('state.study.typing'), true, 'the toggle still works');
  });

  test('the card names its deck and says New or Review with when it was last seen', async () => {
    const page = await startAll();
    const kind = page.eval('state.study.current.state');
    const meta = page.$('.card-face .card-meta');
    assert.ok(meta.querySelector('.card-meta-deck').textContent.trim().length > 0, 'the deck name');
    const status = meta.querySelector('.card-meta-status').textContent.trim();
    if (kind === 'new') assert.equal(status, 'New');
    else assert.match(status, /^Review · last seen (.+ ago|yesterday|just now|on .+)$/);
    assert.equal(page.$$('.card-face .card-meta').length, 2, 'both sides carry it');
  });

  test('last seen reads naturally', async () => {
    const page = await startAll();
    const say = ms => page.eval(`fmtSeen(Date.now() - ${ms})`);
    assert.equal(say(10 * 1000), 'just now');
    assert.equal(say(5 * 60000), '5 min ago');
    assert.equal(say(3 * 3600000), '3 hours ago');
    assert.equal(say(26 * 3600000), 'yesterday');
    assert.equal(say(4 * 86400000), '4 days ago');
  });

  test('after Space the four grades read Again, Hard, Good, Easy with an interval and "key N"', async () => {
    const page = await startAll();
    await page.press(' ');
    const btns = page.$$('.rating-btn');
    assert.deepEqual(btns.map(b => b.querySelector('.rating-label').textContent.trim()), ['Again', 'Hard', 'Good', 'Easy']);
    assert.deepEqual(btns.map(b => b.querySelector('.rating-key').textContent.trim()), ['key 1', 'key 2', 'key 3', 'key 4']);
    assert.ok(btns.every(b => /^\d+(\.\d+)? (min|hours?|days?|months?|years?)$/.test(b.querySelector('.rating-interval').textContent)));
    await page.press('3');
    assert.equal(page.eval('state.study.answers'), 1, 'key 3 still grades');
    assert.ok(squash(page.$('.study-count')).startsWith('2 of'), 'and the count moves on');
    assert.equal(page.$('[role="progressbar"]').getAttribute('aria-valuenow'), '1');
  });

  test('the card is plain: no ruled lines, no paper, and the question is never clipped', () => {
    const face = block('.card-face');
    assert.match(face, /background: var\(--surface\)/);
    assert.ok(!/gradient|url\(/.test(face), 'plain card');
    assert.ok(!/gradient/.test(css.slice(css.indexOf('/* ── Study view'), css.indexOf('/* ── Results'))), 'no ruled lines in the study section');
    assert.ok(!/max-height: 30%/.test(css), 'the question is not cut at a third of the card');
  });

  test('the card grows to fit its text instead of cutting it', () => {
    assert.match(block('.card-flip-inner'), /display: grid/);
    assert.ok(!/\.card-flip-container \{[^}]*height: \d/.test(css), 'no fixed card height');
  });

  test('the grades are a grid of four, 2x2 on phones, and the suggested ring stays', () => {
    assert.match(block('.rating-buttons'), /grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
    assert.match(block('.rating-btn'), /min-height: 4\.5rem/);
    assert.match(css, /\.rating-buttons \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    assert.match(css, /\.rating-btn\.suggested \{ box-shadow: 0 0 0 2px var\(--bg\), 0 0 0 4px currentColor; \}/);
    assert.match(css, /\.rating-3\.suggested \{ box-shadow: 0 0 0 2px var\(--bg\), 0 0 0 4px var\(--accent\); \}/);
  });

  test('on phones the tool buttons are 44px icon-only squares and the session name gives way', () => {
    const phone = css.slice(css.indexOf('/* ── Study on phones'));
    assert.ok(phone.length > 20, 'a phones section exists');
    assert.match(phone, /\.study-tool \{[^}]*width: 2\.75rem; height: 2\.75rem/);
    assert.match(phone, /\.tool-label \{ display: none; \}/);
    assert.match(phone, /\.study-session-name \{ display: none; \}/);
  });

  test('the Studying? card is never fixed over the study view, and has the new shapes', () => {
    assert.match(css, /body:has\(\.study-view\) \.study-prompt:not\(\.in-session\) \{ display: none; \}/);
    assert.match(block('.study-prompt-select'), /background: var\(--surface-2\)/);
    assert.match(block('.study-prompt-select'), /border-radius: var\(--r\)/);
    assert.match(block('.study-prompt-btn'), /border-radius: var\(--r\)/);
  });

  test('the extras keep to the card column, the explain button is quiet with its sparkle, and the hint leaves the gap alone', async () => {
    assert.match(css, /\.study-extras > \* \{ width: 100%; max-width: 45rem; margin-inline: auto; \}/);
    assert.ok(!/\.study-content > \.explain-btn/.test(css), 'no dead selector');
    assert.match(css, /\.btn\.explain-btn \{[^}]*background: transparent/);
    assert.match(css, /card-hint:has\(~ \.rating-buttons\) \{[^}]*margin-block: 0 calc\(var\(--study-gap\) \* -1\)/);
    assert.match(css, /min-height: calc\(100svh - 4\.5rem\)/);
    assert.ok(!/card-meta-deck-name \{[^}]*nowrap/.test(css) && !/study-session-name \{[^}]*nowrap/.test(css), 'deck names wrap');
    const page = await startAll();
    await page.press(' ');
    const ex = page.$('.explain-btn');
    assert.ok(ex && ex.querySelector('svg') && ex.textContent.trim() === 'Explain this answer', 'plain, with its sparkle');
  });

  test('on phones the Tidal pill follows the page while studying, so it never covers a grade or the card text', () => {
    const phone = css.slice(css.indexOf('/* ── Study on phones'));
    assert.match(phone, /body:has\(\.study-view\) \.tidal \{ position: static;/);
  });
});

describe('the results screen in look A', () => {
  test('shows the ring, the title, four breakdown cards and the way back', async () => {
    const page = await boot();
    await page.click(page.button('Study all decks'));
    await gradeAll(page, '4');
    assert.equal(page.eval('state.view'), 'results');
    assert.ok(page.$('.results-circle .results-percent'));
    assert.equal(page.$$('.results-breakdown-cell').length, 4);
    assert.deepEqual(page.$$('.results-breakdown-label').map(e => e.textContent), ['Again', 'Hard', 'Good', 'Easy']);
    assert.ok(page.hasText('Back to home'));
  });
});

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
describe('the deck page: two actions, a More menu, whole-line card rows', () => {
  const openDeck = async () => { const page = await boot(); await page.click('.deck-row-name'); await page.settle(20); return page; };
  const lines = n => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
  // Puts one more card on the open deck, as the card list would load it, and draws the page again.
  async function addCard(page, front, back) {
    page.eval(`state.activeDeck.cards.push({ ...state.activeDeck.cards[0], id: 'long-1', noteId: 'long-note', template: 'basic', ord: 0, front: ${JSON.stringify(front)}, back: ${JSON.stringify(back)}, tags: [] }); render();`);
    await page.settle();
  }
  const rowOf = page => page.$('[data-card-id="long-note"]');

  test('the header has Study, Quiz and More, and nothing else', async () => {
    const page = await openDeck();
    const buttons = page.$('.deck-actions').querySelectorAll('button');
    assert.equal(buttons.length, 3, 'two actions and More');
    assert.equal(buttons[1].textContent.trim(), 'Quiz');
    assert.equal(buttons[2].getAttribute('aria-label'), 'More deck actions');
    assert.match(buttons[0].textContent.trim(), /^Study( \(\d+\))?$/);
    assert.ok(buttons[0].classList.contains('btn-primary'));
    const more = page.button('More deck actions');
    assert.equal(more.getAttribute('aria-haspopup'), 'menu');
    assert.equal(more.getAttribute('aria-expanded'), 'false');
    assert.equal(page.$('.menu'), null, 'closed to begin with');
  });

  test('More lists Practice all, Reverse, Export, Edit and Delete in order, Delete last and in the danger colour', async () => {
    const page = await openDeck();
    await page.click(page.button('More deck actions'));
    assert.equal(page.button('More deck actions').getAttribute('aria-expanded'), 'true');
    const items = page.$$('.menu .menu-item');
    assert.deepEqual(items.map(i => i.textContent.trim()), ['Practice all', 'Reverse', 'Export', 'Edit', 'Delete']);
    assert.ok(items[4].classList.contains('menu-item-danger'));
    // The danger rules must come after the plain item rules (same specificity), and cover hover and focus too.
    const at = sel => css.indexOf(sel);
    assert.ok(at('.menu-item-danger, .menu-item-danger:hover, .menu-item-danger:focus { color: var(--again-text); }') > at('.menu-item:hover, .menu-item:focus {'), 'the danger colour is declared after the item hover and focus rules');
    assert.ok(at('.menu-item-danger, .menu-item-danger:hover') > at('.menu-item {\n'), 'and after the plain item');
    assert.equal(page.document.activeElement.textContent.trim(), 'Practice all', 'focus goes to the first item');
  });

  test('after Edit’s dialog closes, focus is back on the More button', async () => {
    const page = await openDeck();
    const close = () => page.click(page.$('.modal').querySelectorAll('button').find(b => b.textContent.trim() === 'Close'));
    await page.click(page.button('More deck actions'));
    await page.click(page.button('Edit'));   // the demo answers with its sign-in dialog
    assert.ok(page.$('.modal'));
    await close();
    assert.equal(page.$('.modal'), null);
    assert.equal(page.document.activeElement.getAttribute('data-key'), 'btn-deck-menu');
    await page.click(page.button('More deck actions'));
    await page.click(page.button('Delete'));
    await close();
    assert.equal(page.document.activeElement.getAttribute('data-key'), 'btn-deck-menu', 'and after Delete’s sign-in prompt');
  });

  test('a closed dialog’s late focus timer can’t take focus from the More button', async () => {
    const page = await openDeck();
    await page.click(page.button('More deck actions'));
    await page.click(page.button('Edit'));
    await page.click(page.$('.modal').querySelectorAll('button').find(b => b.textContent.trim() === 'Close'));
    await new Promise(r => setTimeout(r, 60));   // past the dialogs' own 30 ms focus timers
    assert.equal(page.document.activeElement.getAttribute('data-key'), 'btn-deck-menu');
  });

  test('the phone rules: More sits at the right on an empty deck, checkboxes and tags have 44px hit areas', () => {
    const phone = css.slice(css.indexOf('/* ── Deck page on phones'), css.indexOf('/* ── Phones: the tabs move'));
    assert.match(phone, /\.deck-actions \{ width: 100%; justify-content: flex-end; \}/);
    assert.match(phone, /\.card-check-hit \{ width: 2\.75rem; height: 2\.75rem; \}/);
    assert.match(phone, /\.note-tag \{ min-height: 2\.75rem; min-width: 2\.75rem;/);
  });

  test('every checkbox sits in a hit-area label, and a tag’s pill is inside its button', async () => {
    const page = await openDeck();
    const boxes = page.$$('.card-check');
    assert.ok(boxes.length > 1);
    assert.ok(boxes.every(b => b.parentNode.classList.contains('card-check-hit')));
    page.eval("state.activeDeck.cards.push({ ...state.activeDeck.cards[0], id: 't1', noteId: 'tn', tags: ['one', 'two'] }); render();");
    await page.settle();
    const tags = page.$$('.note-tag');
    assert.ok(tags.length >= 2);
    assert.ok(tags.every(t => t.querySelector('.note-tag-pill')));
  });

  test('Practice all and Reverse still start practice; Edit opens the deck editor', async () => {
    const page = await openDeck();
    await page.click(page.button('More deck actions'));
    await page.click(page.button('Practice all'));
    assert.equal(page.eval('state.view'), 'study');
    assert.equal(page.eval('!!state.study.practice'), true);
    assert.equal(page.eval('!!state.study.reverse'), false);
    page.eval("location.hash = '#/deck/demo-deck-1'");
    await page.settle(20);
    await page.click(page.button('More deck actions'));
    await page.click(page.button('Reverse'));
    assert.equal(page.eval('!!state.study.reverse'), true);
    assert.equal(page.$('.menu'), null, 'the menu closed');
  });

  test('keys: arrows move between items, Escape closes and focus returns to More, Tab closes', async () => {
    const page = await openDeck();
    await page.click(page.button('More deck actions'));
    const key = k => page.document.activeElement.dispatchEvent({ type: 'keydown', key: k, bubbles: true });
    key('ArrowDown');
    assert.equal(page.document.activeElement.textContent.trim(), 'Reverse');
    key('ArrowUp');
    key('ArrowUp');
    assert.equal(page.document.activeElement.textContent.trim(), 'Delete', 'wraps to the last');
    await page.press('Escape');
    assert.equal(page.$('.menu'), null);
    assert.equal(page.document.activeElement.getAttribute('aria-label'), 'More deck actions');
    await page.click(page.button('More deck actions'));
    key('Tab');
    await page.settle();
    assert.equal(page.$('.menu'), null);
  });

  test('only one menu is open at a time: the header’s and the deck’s', async () => {
    const page = await openDeck();
    await page.click(page.button('More deck actions'));
    await page.click(page.button('More options'));
    assert.equal(page.$$('.menu').length, 1);
    assert.equal(page.$('.menu').getAttribute('aria-label'), 'More options');
  });

  test('the numbers are one card: Cards, Due, Learning and New today', async () => {
    const page = await openDeck();
    const labels = page.$$('.stats-bar .stat-label').map(l => l.textContent);
    assert.deepEqual(labels, ['Cards', 'Due', 'Learning', 'New today']);
    assert.ok(!page.$('.stats-bar').textContent.includes('NaN'));
  });

  test('a row whose back has 12 lines is clamped; Show all opens it and Show less closes it', async () => {
    const page = await openDeck();
    await addCard(page, 'Short question', lines(12));
    const row = rowOf(page);
    assert.ok(row.classList.contains('clamped'));
    const btn = row.querySelector('.row-more');
    assert.equal(btn.tagName.toLowerCase(), 'button');
    assert.equal(btn.textContent.trim(), 'Show all');
    assert.equal(btn.getAttribute('aria-expanded'), 'false');
    await page.click(btn);
    assert.ok(!row.classList.contains('clamped'));
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    assert.equal(btn.textContent.trim(), 'Show less');
    assert.match(css, /-webkit-line-clamp: 4/);
    assert.doesNotMatch(css.match(/\.card-item\.clamped \.card-item-text[^}]*\}/)[0], /max-height/);
    await page.click(btn);
    assert.ok(row.classList.contains('clamped'));
  });

  test('an opened row stays open when the list is drawn again', async () => {
    const page = await openDeck();
    await addCard(page, 'Short question', lines(12));
    await page.click(rowOf(page).querySelector('.row-more'));
    page.eval('updateCardList()');
    await page.settle();
    assert.ok(!rowOf(page).classList.contains('clamped'));
    assert.equal(rowOf(page).querySelector('.row-more').getAttribute('aria-expanded'), 'true');
  });

  test('a long single paragraph (over 280 characters) is clamped too; short rows and four lines are not', async () => {
    const page = await openDeck();
    await addCard(page, 'Q', 'word '.repeat(60));
    assert.ok(rowOf(page).classList.contains('clamped'));
    page.eval("state.activeDeck.cards.pop(); render();");
    await addCard(page, 'Q', lines(4));
    assert.ok(!rowOf(page).classList.contains('clamped'));
    assert.equal(rowOf(page).querySelector('.row-more'), null, 'no button on a row that is whole');
    assert.equal(page.$$('.card-item').filter(r => r.querySelector('.row-more')).length, 0, 'the sample cards are all short');
  });
});

describe('the deck page, signed in', () => {
  test('Delete from More removes the deck with an Undo and asks the server only after the wait', async () => {
    const calls = [];
    const deck = { id: 'd1', name: 'French', description: '', createdAt: 1, lastStudied: null, parentId: null, color: null, speechFront: '', speechBack: '', examId: null, effectiveExamId: null,
      cardCount: 1, suspendedCount: 0, newCount: 1, newLimit: 20, newTotal: 1, learningCount: 0, reviewCount: 0, dueCount: 0, examPace: null };
    const card = { id: 'c1', deckId: 'd1', noteId: 'n1', template: 'basic', ord: 0, front: 'Hello', back: 'Bonjour', tags: [], suspended: false, buriedUntil: null, createdAt: 1,
      state: 'new', step: 0, ease: 2.5, stability: null, difficulty: null, interval: 0, due: 0, reviews: 0, lapses: 0, lastReview: null };
    const page = createPage({
      me: { account: { id: 'a1b2c3d4-0000-4000-8000-000000000001', username: 'sam', displayName: 'Sam', role: 'user', status: 'approved' } },
      hash: '#/deck/d1',
      fetchOther: (url, opts, json) => {
        calls.push(`${opts.method || 'GET'} ${url}`);
        if (url === '/api/decks') return json(200, [deck]);
        if (url === '/api/decks/d1') return json(200, { ...deck, cards: [card] });
        if (url === '/api/decks/d1/cards') return json(200, [card]);
        if (url === '/api/stats') return json(200, { totalCards: 1, newCards: 1, newToday: 1, learningNow: 0, dueNow: 0, reviewsToday: 0, totalReviews: 0, accuracy: null, streak: 0, sparkline: [0] });
        if (url === '/api/exams') return json(200, []);
        if (url === '/api/settings') return json(200, { newPerDay: 20 });
        return json(404, { error: 'Not found' });
      },
    });
    await page.settle(40);
    assert.ok(page.button('More deck actions'), 'the deck page is up');
    await page.click(page.button('More deck actions'));
    await page.click(page.button('Delete'));
    assert.equal(page.eval('state.decks.length'), 0, 'gone from the page');
    const toasts = page.document.getElementById('toasts');
    assert.match(toasts.textContent, /Deleted “French”/, 'with a toast');
    const undo = toasts.querySelectorAll('button').find(b => b.textContent.trim() === 'Undo');
    assert.ok(undo, 'that offers Undo');
    assert.ok(!calls.some(c => c.startsWith('DELETE')), 'nothing deleted on the server yet');
    await page.click(undo);
    assert.equal(page.eval('state.decks.length'), 1, 'Undo brings it back');
  });
});

describe('signed-out Stats and Exams say their data is made up', () => {
  for (const [tab, title] of [['#/stats', 'Stats'], ['#/exams', 'Exams / Coursework']]) {
    test(`${title} shows the Example · made-up data eyebrow above its title`, async () => {
      const page = await boot();
      await page.click(page.$(`.tabs a[href="${tab}"]`));
      await page.settle(20);
      const main = page.$('main');
      const eyebrow = main.querySelector('.eyebrow');
      assert.equal(eyebrow.textContent, 'Example · made-up data');
      assert.ok(main.children.indexOf(eyebrow) < main.children.indexOf(main.querySelector('.page-title')), 'above the title');
    });
  }
});
