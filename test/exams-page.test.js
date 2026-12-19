// The Exams / Coursework page: the tick on coursework, a done card, and the home banner skipping done coursework.
// Runs public/app.js whole in a vm with the small browser stand-in (test/fake-dom.js).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPage } = require('./fake-dom');

const USER = { id: 'a1b2c3d4-0000-4000-8000-000000000001', username: 'sam', displayName: 'Sam', role: 'user', status: 'approved' };
const HOUR = 3600000, DAY = 24 * HOUR;
const stats = { totalCards: 0, newCards: 0, newToday: 0, learningNow: 0, dueNow: 0, reviewsToday: 0, totalReviews: 0, accuracy: null, streak: 0, sparkline: [0] };
const subject = { id: 'd1', name: 'Networks', description: '', createdAt: 1, lastStudied: null, parentId: null, color: '#2fb39a', speechFront: '', speechBack: '',
  examId: null, effectiveExamId: null, cardCount: 0, suspendedCount: 0, newCount: 0, newLimit: 20, newTotal: 0, learningCount: 0, reviewCount: 0, dueCount: 0, examPace: null };
const exam = (id, name, kind, inDays, extra = {}) => ({ id, name, kind, examAt: Date.now() + inDays * DAY, durationMin: kind === 'exam' ? 90 : null, location: null,
  notes: null, subjectDeckId: null, doneAt: null, ...extra });

async function boot({ exams, hash = '#/exams', done = null }) {
  const sent = [];
  const rows = exams.map(e => ({ ...e })).sort((a, b) => a.examAt - b.examAt);   // the server sends them in date order
  const page = createPage({
    me: { account: USER }, hash,
    fetchOther: (url, opts, json) => {
      if (url === '/api/decks') return json(200, [subject]);
      if (url === '/api/stats') return json(200, stats);
      if (url === '/api/exams') return json(200, rows);
      if (url === '/api/settings') return json(200, { newPerDay: 20 });
      const m = /^\/api\/exams\/([^/]+)\/done$/.exec(url);
      if (m && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        sent.push({ id: m[1], body });
        if (done) return done(m[1], body, json);
        const row = rows.find(r => r.id === m[1]);
        row.doneAt = body.done ? Date.now() : null;
        return json(200, { ...row });
      }
      return json(404, { error: 'Not found' });
    },
  });
  await page.settle(30);
  return { page, sent };
}
const cardOf = (page, name) => page.$$('.exam-card').find(c => c.querySelector('.exam-card-name').textContent.startsWith(name));
const tickOf = (page, name) => cardOf(page, name).querySelector('.exam-tick');
const names = page => page.$$('.exam-card').map(c => c.querySelector('.exam-card-name').textContent.replace(/Coursework$/, ''));

const EXAMS = [
  exam('e1', 'Networks exam', 'exam', 2),
  exam('c1', 'Lab report', 'coursework', 5, { subjectDeckId: 'd1' }),
  exam('c2', 'Essay', 'coursework', 9),
];

describe('the tick on the exams page', () => {
  test('coursework has a tick button named for it, not pressed, ringed in its subject colour; an exam has none', async () => {
    const { page } = await boot({ exams: EXAMS });
    const tick = tickOf(page, 'Lab report');
    assert.equal(tick.tagName, 'BUTTON');
    assert.equal(tick.getAttribute('aria-label'), 'Mark Lab report as completed');
    assert.equal(tick.getAttribute('aria-pressed'), 'false');
    assert.match(tick.style.cssText, /--tick:\s*#2fb39a/);
    assert.equal(tick.querySelector('svg'), null, 'no check yet');
    assert.equal(tickOf(page, 'Essay').style.cssText, '', 'no subject, no colour: the neutral grey from the stylesheet');
    assert.equal(tickOf(page, 'Networks exam'), null, 'an exam has no tick');
    assert.ok(!cardOf(page, 'Lab report').classList.contains('done'));
  });

  test('ticking posts done: true, greys the card, says Done, keeps date order, and does not open the edit form', async () => {
    const { page, sent } = await boot({ exams: EXAMS });
    const before = names(page);
    assert.ok(tickOf(page, 'Lab report'), 'tick exists');
    await page.click(tickOf(page, 'Lab report'));
    assert.deepEqual(sent, [{ id: 'c1', body: { done: true } }]);
    const card = cardOf(page, 'Lab report');
    assert.ok(card.classList.contains('done'));
    assert.equal(card.querySelector('.exam-countdown').textContent, 'Completed');
    assert.equal(card.querySelector('[data-countdown]'), null, 'the live ticker leaves it alone');
    const tick = tickOf(page, 'Lab report');
    assert.deepEqual([tick.getAttribute('aria-label'), tick.getAttribute('aria-pressed')], ['Mark Lab report as not completed', 'true']);
    assert.ok(tick.querySelector('svg'), 'the white check');
    // The strike-through is on the name alone (see the stylesheet test below), not the Coursework pill beside it.
    assert.equal(card.querySelector('.exam-card-title').textContent, 'Lab report');
    assert.equal(card.querySelector('.exam-card-title .exam-kind'), null);
    assert.equal(card.querySelector('.exam-card-name .exam-kind').textContent, 'Coursework');
    assert.deepEqual(names(page), before, 'still in date order among the upcoming');
    assert.equal(page.eval('state.modal'), null, 'no edit form opened');
  });

  test('a ticked-off entry due within a week has no urgency bar or flag, now or after the countdown ticker runs', async () => {
    const { page } = await boot({ exams: EXAMS });
    assert.ok(cardOf(page, 'Lab report').classList.contains('urgent-2'), 'urgent before it is ticked');
    await page.click(tickOf(page, 'Lab report'));
    const check = () => {
      const card = cardOf(page, 'Lab report');
      assert.ok(card.classList.contains('done'));
      assert.ok(!card.classList.contains('urgent-1') && !card.classList.contains('urgent-2') && !card.classList.contains('urgent-3'), 'no urgent class');
      assert.equal(card.querySelector('.exam-flag'), null, 'no flag at all');
    };
    check();
    page.eval('updateCountdownsInDom()');
    await page.settle(5);
    check();
    assert.ok(cardOf(page, 'Networks exam').classList.contains('urgent-2'), 'the live ones keep theirs');
  });

  test('focus stays on the tick after it is pressed, so the new pressed state is announced', async () => {
    const { page } = await boot({ exams: EXAMS });
    const tick = tickOf(page, 'Lab report');
    assert.ok(tick, 'tick exists');
    tick.focus();
    await page.click(tick);
    const after = tickOf(page, 'Lab report');
    assert.equal(after.getAttribute('aria-pressed'), 'true');
    assert.equal(page.eval('document.activeElement') === after, true, 'focus is on the redrawn tick, not the body');
  });

  test('ticking a done card posts done: false and the countdown comes back', async () => {
    const { page, sent } = await boot({ exams: EXAMS.map(e => (e.id === 'c1' ? { ...e, doneAt: Date.now() - HOUR } : e)) });
    assert.ok(cardOf(page, 'Lab report').classList.contains('done'));
    assert.ok(tickOf(page, 'Lab report'), 'tick exists');
    await page.click(tickOf(page, 'Lab report'));
    assert.deepEqual(sent, [{ id: 'c1', body: { done: false } }]);
    const card = cardOf(page, 'Lab report');
    assert.ok(!card.classList.contains('done'));
    assert.ok(card.querySelector('[data-countdown]'));
    assert.equal(tickOf(page, 'Lab report').getAttribute('aria-pressed'), 'false');
  });

  test('a refused tick shows why and leaves the card as it was', async () => {
    const { page } = await boot({ exams: EXAMS, done: (id, body, json) => json(404, { error: 'That entry is gone.' }) });
    assert.ok(tickOf(page, 'Lab report'), 'tick exists');
    await page.click(tickOf(page, 'Lab report'));
    assert.ok(!cardOf(page, 'Lab report').classList.contains('done'));
    assert.ok(page.all('.toast').some(t => t.textContent.includes('That entry is gone.')), 'the reason is shown');
  });

  test('the stylesheet strikes through a done card\'s name and not the whole heading with its pill', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const struck = [...css.matchAll(/([^{}]+)\{[^}]*line-through[^}]*\}/g)].map(m => m[1].trim());
    assert.ok(struck.includes('.exam-card.done .exam-card-title'), 'the name is struck');
    assert.ok(!struck.some(sel => sel.includes('exam-card-name')), 'the heading (and so the pill) is not');
  });

  test('urgency is a flag in words and a bar, a long name wraps, and the charts use the page’s tokens', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = sel => css.match(new RegExp('(?:^|[};,])\\s*' + sel.replace(/[.[\]()]/g, '\\$&') + '\\s*\\{([^}]*)\\}'))?.[1] ?? '';
    assert.match(rule('.exam-card.urgent-2::before'), /width: 0\.25rem/);
    assert.match(rule('.exam-card-name'), /overflow-wrap: anywhere/);
    assert.ok(!/nowrap|ellipsis/.test(rule('.exam-card-name')), 'the name is never cut');
    assert.match(rule('.stats-page'), /--viz-series: var\(--accent\)[^]*--viz-grid: var\(--divider\)/);
    assert.match(rule('.viz-tip'), /background: var\(--surface-2\)/);
    assert.ok(!/#[0-9a-f]{3,8}\b/i.test(rule('.stats-page')), 'no hex colours of its own in the chart palette');
  });
});

describe('the home “Coming up” card', () => {
  test('names the next exams and coursework that are not done, soonest first, at most three', async () => {
    const { page } = await boot({ exams: EXAMS, hash: '' });
    assert.match(page.$('.coming-card').textContent, /Networks exam/);
    const many = await boot({ exams: [exam('c1', 'Lab report', 'coursework', 1, { doneAt: Date.now() }), exam('e1', 'Networks exam', 'exam', 9),
      exam('c2', 'Essay', 'coursework', 3), exam('c3', 'Poster', 'coursework', 4), exam('c4', 'Quiz', 'exam', 5)], hash: '' });
    assert.deepEqual(many.page.$$('.coming-name').map(n => n.textContent), ['Essay', 'Poster', 'Quiz']);
  });

  test('says so, with a link to Exams, when everything left is done', async () => {
    const { page } = await boot({ exams: [exam('c1', 'Lab report', 'coursework', 1, { doneAt: Date.now() })], hash: '' });
    assert.equal(page.$$('.coming-item').length, 0);
    assert.match(page.$('.coming-card').textContent, /Nothing coming up/);
    assert.equal(page.$('.coming-card a').getAttribute('href'), '#/exams');
  });
});
