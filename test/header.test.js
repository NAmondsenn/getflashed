// The header, its three tabs and the phone tab bar. Runs public/app.js whole in a vm with the small browser stand-in.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPage } = require('./fake-dom');

const USER = { id: 'a1b2c3d4-0000-4000-8000-000000000001', username: 'sam', displayName: 'Sam', role: 'user', status: 'approved' };
const stats = { totalCards: 0, newCards: 0, newToday: 0, learningNow: 0, dueNow: 0, reviewsToday: 0, totalReviews: 0, accuracy: null, streak: 0, sparkline: [0] };
const deck = { id: 'd1', name: 'Real deck', description: '', createdAt: 1, lastStudied: null, parentId: null, color: null, speechFront: '', speechBack: '',
  examId: null, effectiveExamId: null, cardCount: 1, suspendedCount: 0, newCount: 1, newLimit: 20, newTotal: 1, learningCount: 0, reviewCount: 0, dueCount: 0, examPace: null };
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');

async function signedOut(opts = {}) {
  const page = createPage(opts);
  await page.settle(20);
  return page;
}
async function signedIn(hash = '') {
  const page = createPage({
    me: { account: USER }, hash,
    fetchOther: (url, opts, json) => {
      if (url === '/api/decks') return json(200, [deck]);
      if (url === '/api/stats') return json(200, stats);
      if (url === '/api/exams') return json(200, []);
      if (url === '/api/settings') return json(200, { newPerDay: 20 });
      return json(404, { error: 'Not found' });
    },
  });
  await page.settle(30);
  return page;
}
const tabsOf = el => el.querySelectorAll('a').map(a => [a.textContent.trim(), a.getAttribute('href'), a.getAttribute('aria-current')]);
const only = (name, tabs) => [['Decks', '#/', name === 'Decks' ? 'page' : null], ['Stats', '#/stats', name === 'Stats' ? 'page' : null], ['Exams', '#/exams', name === 'Exams' ? 'page' : null]];

describe('the header, signed out', () => {
  test('has one sign-in on the page besides the card: a "Sign in" link, and a "Create an account" link to the same place as the card', async () => {
    const page = await signedOut();
    const withTidal = page.$$('a, button').filter(e => e.textContent.trim() === 'Sign in with Tidal');
    assert.equal(withTidal.length, 1, 'only the card says Sign in with Tidal');
    assert.ok(withTidal[0].closest('.signin-card'));
    const header = page.$('header');
    const links = header.querySelectorAll('a').filter(a => !a.closest('.tabs'));
    const texts = links.map(a => a.textContent.trim());
    assert.ok(texts.includes('Sign in'));
    assert.ok(texts.includes('Create an account'));
    const signIn = links.find(a => a.textContent.trim() === 'Sign in');
    const create = links.find(a => a.textContent.trim() === 'Create an account');
    assert.equal(signIn.getAttribute('href'), '/auth/start?via=password');
    assert.ok(signIn.classList.contains('btn-ghost'));
    assert.ok(create.classList.contains('btn-primary'));
    const cardCreate = page.$('.signin-card .signin-switch a');
    assert.equal(create.getAttribute('href'), cardCreate.getAttribute('href'));
  });

  test('has the logo, three tabs and the search button in order, and no New deck button', async () => {
    const page = await signedOut();
    const header = page.$('header');
    assert.equal(header.querySelector('.logo').textContent.trim(), 'GetFlashed');
    assert.ok(header.querySelector('.logo-mark img'));
    assert.equal(header.querySelector('.logo-text span'), null, 'no green half');
    assert.deepEqual(tabsOf(header.querySelector('.tabs')), only('Decks'));
    const search = header.querySelector('[data-key="btn-search"]');
    assert.equal(search.getAttribute('aria-label'), 'Search decks and cards');
    assert.match(search.textContent, /Search/);
    assert.equal(search.querySelector('kbd'), null, 'no Ctrl K hint (his call, 19 Dec)');
    assert.equal(header.querySelector('[data-key="btn-new-deck"]'), null);
    assert.ok(page.$('main [data-key="btn-new-deck"]'), 'New deck is on the page, beside Your decks');
    const kids = header.querySelectorAll('.logo, .tabs, [data-key="btn-search"]');
    assert.deepEqual(kids.map(k => k.getAttribute('data-key') || k.className.split(' ')[0]), ['logo', 'tabs', 'btn-search']);
  });

  test('New deck in the page still asks to sign in', async () => {
    const page = await signedOut();
    await page.click(page.$('main [data-key="btn-new-deck"]'));
    assert.ok(page.hasText('Sign in to use this.') || page.$('.modal'));
  });

  test('a waiting account has no header sign-in links', async () => {
    const page = await signedOut({ me: { account: { ...USER, status: 'pending' } } });
    const texts = page.$('header').querySelectorAll('a').map(a => a.textContent.trim());
    assert.ok(!texts.includes('Sign in') && !texts.includes('Create an account'));
  });

  test('a declined account has no header sign-in links either', async () => {
    const page = await signedOut({ me: { account: { ...USER, status: 'declined' } } });
    const texts = page.$('header').querySelectorAll('a').map(a => a.textContent.trim());
    assert.ok(!texts.includes('Sign in') && !texts.includes('Create an account'));
    assert.ok(page.$('.waiting-card'));
  });

  test('the tabs mark the page asked for: Stats and Exams in the demo too', async () => {
    const page = await signedOut();
    await page.click(page.$('.tabs a[href="#/stats"]'));
    assert.deepEqual(tabsOf(page.$('.tabs')), only('Stats'));
    await page.click(page.$('.tabs a[href="#/exams"]'));
    assert.deepEqual(tabsOf(page.$('.tabs')), only('Exams'));
    assert.deepEqual(tabsOf(page.$('nav.tabbar')), only('Exams'));
  });
});

describe('the tabs, signed in', () => {
  test('Decks is current on home and on a deck page, Stats on #/stats, Exams on #/exams', async () => {
    assert.deepEqual(tabsOf((await signedIn('')).$('.tabs')), only('Decks'));
    assert.deepEqual(tabsOf((await signedIn('#/stats')).$('.tabs')), only('Stats'));
    assert.deepEqual(tabsOf((await signedIn('#/exams')).$('.tabs')), only('Exams'));
    const page = await signedIn('');
    await page.click('.deck-row-name');
    assert.equal(page.eval('state.view'), 'deck');
    assert.deepEqual(tabsOf(page.$('.tabs')), only('Decks'));
  });

  test('the ... menu is there, and the header has no New deck button', async () => {
    const page = await signedIn('');
    assert.ok(page.$('header [data-key="btn-menu"]'));
    assert.equal(page.$('header [data-key="btn-new-deck"]'), null);
    assert.ok(page.$('main [data-key="btn-new-deck"]'));
    assert.equal(page.$('header').querySelector('.header-signin'), null);
  });
});

describe('the phone tab bar', () => {
  test('is a nav named Sections with the same three links, outside the header', async () => {
    const page = await signedIn('#/stats');
    const bar = page.$('nav.tabbar');
    assert.equal(bar.getAttribute('aria-label'), 'Sections');
    assert.equal(bar.closest('header'), null);
    assert.deepEqual(tabsOf(bar), only('Stats'));
  });

  test('is there on home, and gone while studying', async () => {
    const page = await signedOut();
    assert.ok(page.$('.tabbar'));
    await page.click('.deck-row-name');
    assert.ok(page.$('.tabbar'), 'a deck page has it');
    await page.click('[data-key="btn-study"]');
    assert.equal(page.eval('state.view'), 'study');
    assert.equal(page.$('.tabbar'), null);
  });

  test('the stylesheet swaps tabs for the bar at 640px and gives the page room under it', () => {
    const phone = css.slice(css.indexOf('@media (max-width: 640px)'));
    assert.match(phone, /\.tabs,[^{]*\{ display: none; \}/);
    assert.match(phone, /\.tabbar \{ display: flex; position: fixed;[^}]*height: 4\.5rem/);
    assert.match(css, /\n\.tabbar \{ display: none; \}/);
    assert.match(css, /\.tabs \.tab\[aria-current="page"\] \{ background: var\(--accent-soft\); color: var\(--accent-soft-text\)/);
    assert.ok(!css.includes('.tab[aria-current="page"]::after'));
    assert.match(phone, /\.results-view \{[^}]*padding-bottom/);
    assert.match(phone, /\.main \{[^}]*padding-bottom/);
    assert.match(phone, /\.tidal \{[^}]*bottom: calc\(/);
  });
});
