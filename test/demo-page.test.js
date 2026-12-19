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
const deckCards = page => page.$$('.deck-card');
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
    assert.ok(page.$('.stats-strip'), 'the stats strip');
    // The example numbers stand in for zeros; Due now is the real count, the same as the Ready to study strip says.
    const tiles = [...page.$('.stats-strip').querySelectorAll('.stat-cell')].map(c => c.textContent);
    assert.match(tiles[0], /Streak.*9.*days/);
    assert.match(tiles[2], /Reviews Today.*24.*612 all-time/);
    assert.match(tiles[3], /Accuracy \(7d\).*88%/);
    const due = page.eval('state.stats.dueNow');
    assert.ok(due > 0);
    assert.match(tiles[1], new RegExp(`Due Now${due}`));
    assert.ok(page.$('.review-banner').textContent.includes(`${due} review`));
    assert.ok(page.hasText('Your Decks'));
    assert.ok(page.hasText('Study all decks'), 'the study banner a real user sees');
    assert.ok(!page.hasText('Live preview'));
    assert.ok(page.$('.header'), 'the real header');
    noDataCalls(page);
  });

  test('has Sign in with Tidal in the header, a link and never a fetch', async () => {
    const page = await boot();
    const header = page.$('.header');
    const link = header.querySelector('.header-signin');
    assert.ok(link, 'the header button');
    assert.equal(link.getAttribute('href'), '/auth/start?via=password');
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
    const top = page.$('.demo-top');
    assert.ok(top);
    assert.ok(top.querySelector('.demo-top-card .signin-card'));
    assert.ok(top.querySelector('.demo-top-main .stats-strip'));
    assert.ok(top.querySelector('.demo-top-main .review-banner'));
    assert.equal(top.children[0].classList.contains('demo-top-card'), true, 'the card first: top of the phone page');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
    assert.match(css, /@media \(min-width: 901px\)[^{]*\{[^@]*\.demo-top \{ display: grid; grid-template-columns: minmax\(0, 1fr\) 22.5rem;/);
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
    await first.click('.deck-card');
    await first.click('[data-key="btn-study"]');
    await gradeAll(first, '4');
    await first.click(first.button('Back to deck'));
    await first.click(first.button('GetFlashed: all decks'));
    assert.notDeepEqual(homeNumbers(first), before, 'the answers changed this page’s home');
    assert.ok(first.$('.stats-strip').textContent.includes('Reviews Today'));
    assert.ok(first.eval('state.stats.reviewsToday') > 24, 'the grades were added to the example count');
    const again = await boot();
    assert.deepEqual(homeNumbers(again), before);
    assert.equal(again.eval('state.stats.reviewsToday'), 24);
    noDataCalls(first);
    noDataCalls(again);
  });
});

describe('signed out: small things', () => {
  test('the header’s sign-in button has a compact “Sign in” for narrow screens, and the stylesheet switches to it', async () => {
    const page = await boot();
    const link = page.$('.header-signin');
    assert.equal(link.getAttribute('aria-label'), 'Sign in with Tidal');
    assert.equal(link.querySelector('.signin-full').textContent, 'Sign in with Tidal');
    assert.equal(link.querySelector('.signin-short').textContent, 'Sign in');
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
    const narrow = css.slice(css.indexOf('@media (max-width: 700px)'));
    assert.match(narrow, /\.header-signin \.signin-full \{ display: none; \}/);
    assert.match(narrow, /\.header-signin \.signin-short \{ display: inline; \}/);
    assert.match(narrow, /\.header-demo-new \{ display: none; \}/, 'and the demo’s New deck gives up its room');
    assert.ok(page.$('[data-key="btn-new-deck"]').classList.contains('header-demo-new'));
    // The layout itself (scrollWidth at 320 to 430 px) needs a real browser; this harness has no layout. It was measured
    // in Chromium: scrollingElement.scrollWidth equalled the viewport at 320, 360, 390, 430 and 1200 px.
  });

  test('no tile shows a stray dot', async () => {
    const page = await boot();
    const tiles = page.$$('.stat-cell').map(c => c.textContent);
    assert.ok(tiles.some(t => t.includes('Accuracy (7d)88%')), tiles.join(' | '));
    assert.ok(!page.$('.stats-strip').textContent.includes('·'));
    await page.click('.deck-card');
    assert.ok(!page.$('.stats-bar').textContent.includes('·'), 'the deck page’s tiles have no stray dot either');
  });

  test('the demo keeps its study choices in the page, not in the browser', async () => {
    const page = await boot();
    await page.click('.deck-card');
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
    const tiles = page.$('.stats-strip').textContent;
    assert.ok(tiles.includes('Start one today') && tiles.includes('None yet') && tiles.includes('0 all-time'));
    assert.ok(!tiles.includes('612') && !tiles.includes('88%'));
    assert.ok(!page.hasText('The Solar System'), 'none of the sample');
    assert.equal(page.$('.header-signin'), null);

    await page.click('.deck-card');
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
    await page.click('.deck-card');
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
    assert.deepEqual(labels, ['Again1', 'Hard2', 'Good3', 'Easy4']);
    const intervals = page.$$('.rating-interval').map(e => e.textContent);
    assert.equal(intervals.length, 4);
    assert.ok(intervals.every(t => /^\d+(\.\d+)?(m|h|d|mo|y)$/.test(t)), `next-interval labels: ${intervals}`);
    assert.equal(page.eval('state.study.current.state'), 'review', 'a due card comes first');
    assert.equal(intervals[0], '10m', 'forgetting a review card relearns it in 10 minutes');

    // Grade everything with Easy until the session ends (a learning card comes back until it is graduated).
    const shown = await gradeAll(page, '4');
    const fresh = shown.find(c => c.state === 'new');
    assert.ok(fresh, 'new cards were studied too');
    assert.equal(fresh.labels[0], '1m');
    assert.equal(fresh.labels[2], '10m');
    assert.equal(page.eval('state.view'), 'results');
    assert.ok(page.$('.results-actions'));
    assert.ok(page.hasText('Back to deck'));
    noDataCalls(page);
    assert.equal(page.localStorage.length, 0, 'the demo wrote nothing to the browser');
  });

  test('grading changes what the deck and home say, in this page only', async () => {
    const page = await boot();
    const before = page.eval('state.decks.map(d => [d.id, d.newTotal, d.dueCount])');
    await page.click('.deck-card');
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
    await page.click('.deck-card');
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
    await page.click('.deck-card');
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
    await page.click('.deck-card');
    for (const label of ['Add card', 'Bulk add', 'Generate with AI', 'Sub-deck', 'Edit']) {
      await promptAfter(page, () => page.click(page.button(label)));
    }
    for (const label of ['Delete', 'Export']) {
      await promptAfter(page, () => page.click(page.button(label)));
    }
    // The deck is still there, with its cards.
    assert.equal(page.eval('state.decks.length'), 3);
    assert.ok(page.hasText('Which planet is closest to the Sun?'));
    // The keys for them say the same.
    await promptAfter(page, () => page.press('a'));
    noDataCalls(page);
  });

  test('Stats and Exams are pages that say so, with the sign-in choices', async () => {
    const page = await boot({ options: { google: true } });
    for (const [label, hash] of [['Stats', '#/stats'], ['Exams / Coursework', '#/exams']]) {
      await page.click(page.button(label));
      assert.equal(page.location.hash, hash);
      assert.ok(page.hasText(NEEDED), label);
      assert.ok(!page.hasText(CARD_FOOT), label + ': the foot line is gone');
      assert.ok(hrefs(page.$('main')).includes('/auth/start?via=google'), label);
      assert.ok(page.$('.header'), 'the header is still there');
    }
    await page.click(page.button('GetFlashed: all decks'));
    assert.equal(deckCards(page).length, 3);
    noDataCalls(page);
  });

  test('explain and edit while studying say so too', async () => {
    const page = await boot();
    await page.click('.deck-card');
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
    for (const [method, url] of [['GET', '/api/stats/detail'], ['POST', '/api/decks'], ['PUT', '/api/settings'], ['DELETE', '/api/account'], ['GET', '/api/tidal']]) {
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

describe('the deck cards’ look', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');
  const rule = sel => css.split('\n').reduce((out, l, i, a) => out ?? (l.startsWith(sel + ' {') ? a.slice(i, i + a.slice(i).findIndex(x => x.includes('}')) + 1).join('\n') : null), null);

  test('are plain: no ruled lines, no margin line, and the same corners as the tiles and strips', () => {
    const card = rule('.deck-card');
    assert.ok(card && !/repeating-linear-gradient/.test(card), 'no ruled lines');
    assert.ok(!/\.deck-card::before/.test(css), 'no margin line');
    assert.match(card, /border-radius: var\(--r-card\);/);
    assert.match(rule('.stat-cell'), /border-radius: var\(--r-card\);/);
    assert.match(rule('.review-banner'), /border-radius: var\(--r-card\);/);
    assert.match(css, /\.demo-top-card \.auth-box \{[^}]*border-radius: var\(--r-card\)/);
  });

  test('the interface scales with one root size on wide screens, in rem, so nothing that measures the page sees a zoom', () => {
    assert.match(css, /^html \{ font-size: clamp\(100%, [^;]*120%\); \}/m);
    assert.ok(!/(^|[^-\w])zoom\s*:/.test(css), 'no CSS zoom');
    assert.match(rule('.main'), /max-width: 70rem/);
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
