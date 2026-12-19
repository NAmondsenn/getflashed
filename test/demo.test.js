// The signed-out demo's stand-in for the server (public/demo.js): sample decks in memory, answered with the real client
// scheduler, nothing saved, no network, and "Sign in to use this" for everything that needs an account.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Scheduler = require('../public/scheduler.js');
const Notes = require('../public/notes.js');
const Demo = require('../public/demo.js');

const TZ = 'Europe/London';
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const MIN = 60 * 1000;
const make = (over = {}) => Demo.create({ Scheduler, Notes, tz: TZ, now: () => NOW, rng: () => 0.5, ...over });
const get = (d, url) => d.request('GET', url);
const post = (d, url, body) => d.request('POST', url, body);
let seq = 0;
const answer = (d, cardId, rating, extra = {}) => post(d, `/api/cards/${cardId}/review`, { rating, practice: false, clientId: `demo-answer-${++seq}-abcdef`, ...extra });

describe('the sample decks', () => {
  test('are everyday school subjects, as three decks with counts like a real user’s', async () => {
    const d = make();
    const decks = await get(d, '/api/decks');
    assert.equal(decks.length, 3);
    const fronts = new Set(Demo.NOTES.map(c => c.front));
    const all = [];
    for (const deck of decks) {
      assert.ok(deck.name && deck.description, 'named and described');
      assert.equal(deck.parentId, null);
      assert.match(deck.color, /^#[0-9a-f]{6}$/i);
      const cards = await get(d, `/api/decks/${deck.id}/cards`);
      assert.equal(deck.cardCount, cards.length);
      assert.equal(deck.newTotal + deck.dueCount, cards.length, 'every card is new, due or learning');
      all.push(...cards);
    }
    for (const c of all) assert.ok(fronts.has(c.front), 'every card comes from the demo’s notes');
    // Every demo note is in a deck, and a reverse or cloze note makes its own cards.
    const cardsOf = Demo.NOTES.reduce((n, c) => n + Notes.ordsFor(c.template || 'basic', c.front).length, 0);
    assert.equal(all.length, cardsOf);
    assert.ok(decks.some(x => x.dueCount > 0), 'something is due');
    assert.ok(decks.every(x => x.newCount > 0), 'something is new in each');
    // The ids are the demo's own, never anything a server made.
    assert.ok([...decks, ...all].every(x => /^demo-/.test(x.id)));
  });

  test('have plain names and no last-studied date until the visitor studies one', async () => {
    const d = make();
    const decks = await get(d, '/api/decks');
    assert.deepEqual(decks.map(x => x.name), ['The Solar System', 'World War II', 'Artificial Intelligence']);
    assert.deepEqual(decks.map(x => x.lastStudied), [null, null, null], 'the sample was never studied by the visitor');
    const { cards } = await get(d, `/api/decks/${decks[0].id}/study`);
    await answer(d, cards[0].id, 3);
    const after = (await get(d, '/api/decks')).find(x => x.id === decks[0].id);
    assert.equal(after.lastStudied, NOW, 'their own answer sets it');
  });

  test('home’s numbers add up to the decks’', async () => {
    const d = make();
    const decks = await get(d, '/api/decks');
    const stats = await get(d, '/api/stats');
    assert.equal(stats.totalCards, decks.reduce((n, x) => n + x.cardCount, 0));
    assert.equal(stats.dueNow, decks.reduce((n, x) => n + x.dueCount, 0));
    assert.equal(stats.newToday, decks.reduce((n, x) => n + x.newCount, 0));
    assert.equal(stats.newCards, decks.reduce((n, x) => n + x.newTotal, 0));
    const E = Demo.EXAMPLE_STATS;
    assert.deepEqual([stats.reviewsToday, stats.totalReviews, stats.streak, stats.accuracy], [24, 612, 9, 88]);
    assert.equal(E.sparkline.length, 14);
    assert.deepEqual(stats.sparkline, E.sparkline, 'a believable 14 days that end on today’s example count');
    assert.equal(stats.sparkline[13], stats.reviewsToday);
    assert.ok(stats.sparkline.slice(-9).every(n => n > 0), 'the 9-day streak has a review on each of its days');
    const exams = await get(d, '/api/exams');
    assert.deepEqual(exams.map(x => x.name), ['The Solar System test', 'World War II essay', 'Artificial Intelligence exam']);
    const settings = await get(d, '/api/settings');
    assert.equal(settings.newPerDay, 20);
    assert.equal('hasKey' in settings, false);
    assert.equal(settings.fsrsParams, null);
  });

  test('a deck’s study queue is learning first, then what is due, then new cards, one per note', async () => {
    const d = make();
    const [first] = await get(d, '/api/decks');
    const q = await get(d, `/api/decks/${first.id}/study`);
    assert.ok(q.cards.length > 0);
    assert.equal(new Set(q.cards.map(c => c.noteId)).size, q.cards.length, 'one card per note');
    const states = q.cards.map(c => c.state);
    assert.deepEqual(states, [...states].sort((a, b) => ['learning', 'relearning', 'review', 'new'].indexOf(a) - ['learning', 'relearning', 'review', 'new'].indexOf(b)));
    assert.ok(q.cards.every(c => c.deckName === first.name && c.deckId === first.id));
    assert.deepEqual(Object.keys(q.counts).sort(), ['learning', 'new', 'review']);
    const all = await get(d, '/api/study');
    assert.ok(all.cards.length > q.cards.length, 'all decks is bigger than one');
  });
});

describe('studying in the demo', () => {
  test('grading a new card schedules it like the app does, and the counts follow', async () => {
    const d = make();
    const [deck] = await get(d, '/api/decks');
    const { cards } = await get(d, `/api/decks/${deck.id}/study`);
    const fresh = cards.find(c => c.state === 'new');
    const r = await answer(d, fresh.id, 3);
    const expected = Scheduler.schedule(fresh, 3, NOW, { tz: TZ, rng: () => 0.5 });
    assert.equal(r.card.state, expected.state);
    assert.equal(r.card.due, expected.due);
    assert.equal(r.card.state, 'learning');
    assert.equal(r.card.due, NOW + 10 * MIN);
    assert.equal(r.card.reviews, 1);
    assert.equal(r.card.lastReview, NOW);
    const after = (await get(d, '/api/decks')).find(x => x.id === deck.id);
    assert.equal(after.newTotal, deck.newTotal - 1);
    assert.equal(after.lastStudied, NOW);
    const stats = await get(d, '/api/stats');
    assert.deepEqual([stats.reviewsToday, stats.totalReviews, stats.streak], [25, 613, 9]);
    assert.equal(stats.accuracy, Math.round(100 * 89 / 101), 'a Good adds one right answer to the example week');
    assert.equal(stats.sparkline[13], 25, 'today’s bar grows with it');
  });

  test('Again on a due review card makes it relearn and counts a lapse', async () => {
    const d = make();
    const decks = await get(d, '/api/decks');
    const due = (await get(d, '/api/study')).cards.find(c => c.state === 'review');
    assert.ok(due, 'a review card is due');
    const r = await answer(d, due.id, 1);
    assert.equal(r.card.state, 'relearning');
    assert.equal(r.card.lapses, due.lapses + 1);
    assert.equal((await get(d, '/api/stats')).accuracy, Math.round(100 * 88 / 101), 'an Again adds a wrong answer to the example week');
    assert.ok((await get(d, '/api/decks')).reduce((n, x) => n + x.dueCount, 0) <= decks.reduce((n, x) => n + x.dueCount, 0));
  });

  test('a sibling answered today waits until tomorrow, as on the server', async () => {
    const d = make();
    const cards = (await get(d, '/api/study')).cards;
    const rev = cards.find(c => c.template === 'reverse' || c.template === 'cloze');
    assert.ok(rev, 'the sample has a reverse or cloze note');
    await answer(d, rev.id, 3);
    const again = (await get(d, '/api/study')).cards.filter(c => c.noteId === rev.noteId);
    assert.ok(again.every(c => c.id === rev.id), 'only the answered card, if it is learning, may return');
  });

  test('practice answers are logged but leave the schedule alone', async () => {
    const d = make();
    const [deck] = await get(d, '/api/decks');
    const [card] = await get(d, `/api/decks/${deck.id}/cards`);
    const r = await answer(d, card.id, 4, { practice: true });
    assert.equal(r.card.state, card.state);
    assert.equal(r.card.due, card.due);
    assert.equal(r.card.reviews, card.reviews);
    assert.equal((await get(d, '/api/stats')).reviewsToday, 25, 'but it is an answer today');
  });

  test('undo puts the card back exactly, and the same answer twice counts once', async () => {
    const d = make();
    const { deckName, ...card } = (await get(d, '/api/study')).cards[0];
    const id = 'demo-undo-abcdefgh';
    const r1 = await post(d, `/api/cards/${card.id}/review`, { rating: 2, clientId: id });
    const r2 = await post(d, `/api/cards/${card.id}/review`, { rating: 2, clientId: id });
    assert.equal(r2.duplicate, true);
    assert.equal(r2.card.reviews, r1.card.reviews);
    assert.equal((await get(d, '/api/stats')).totalReviews, 613);
    const u = await post(d, `/api/reviews/${id}/undo`);
    assert.deepEqual(u.card, card);
    assert.equal((await get(d, '/api/stats')).totalReviews, 612);
    await assert.rejects(post(d, `/api/reviews/${id}/undo`), e => e.status === 404);
  });

  test('bad answers are refused the way the server refuses them', async () => {
    const d = make();
    const [card] = (await get(d, '/api/study')).cards;
    await assert.rejects(post(d, `/api/cards/${card.id}/review`, { rating: 5 }), e => e.status === 400);
    await assert.rejects(post(d, '/api/cards/nope/review', { rating: 3 }), e => e.status === 404);
    await assert.rejects(get(d, '/api/decks/nope/cards'), e => e.status === 404);
    await assert.rejects(get(d, '/api/decks/nope/study'), e => e.status === 404);
  });

  test('a reload (a fresh stand-in) is the untouched sample again', async () => {
    const d = make();
    const before = JSON.stringify([await get(d, '/api/decks'), await get(d, '/api/stats'), await get(d, '/api/study')]);
    for (const c of (await get(d, '/api/study')).cards.slice(0, 4)) await answer(d, c.id, 3);
    assert.notEqual(JSON.stringify([await get(d, '/api/decks'), await get(d, '/api/stats'), await get(d, '/api/study')]), before);
    const fresh = make();
    assert.equal(JSON.stringify([await get(fresh, '/api/decks'), await get(fresh, '/api/stats'), await get(fresh, '/api/study')]), before);
  });

  test('answers, replies and the sample itself are copies: changing one never changes the demo', async () => {
    const d = make();
    const [card] = (await get(d, '/api/study')).cards;
    card.front = 'tampered';
    (await get(d, '/api/decks'))[0].name = 'tampered';
    assert.notEqual((await get(d, '/api/study')).cards[0].front, 'tampered');
    assert.notEqual((await get(d, '/api/decks'))[0].name, 'tampered');
    assert.equal(Demo.SAMPLE_DECK.cards[0].front, 'What is spaced repetition?');
  });

  test('a deck’s cards can be searched, one result per note', async () => {
    const d = make();
    const r = await get(d, '/api/search?q=VE%20Day');
    assert.equal(r.cards.length, 1);
    assert.ok(r.cards[0].deckName);
    assert.deepEqual((await get(d, '/api/search?q=')), { decks: [], cards: [] });
    assert.equal((await get(d, '/api/search?q=' + encodeURIComponent('world war'))).decks.length, 1);
  });
});

describe('the example exams', () => {
  // Whether ts is `days` calendar days after `from`'s date in London, at h:m.
  const parts = ts => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    .formatToParts(ts).map(x => [x.type, +x.value]));
  const at = (ts, days, h, m = 0, from = NOW) => {
    const p = parts(ts), f = parts(from);
    return p.hour === h && p.minute === m && Math.round((Date.UTC(p.year, p.month - 1, p.day) - Date.UTC(f.year, f.month - 1, f.day)) / DAY) === days;
  };
  const DAY = 24 * 60 * MIN;

  test('are the three, fixed relative to today, each linked to its deck', async () => {
    const d = make();
    const [solar, essay, ai] = await get(d, '/api/exams');
    assert.ok(at(solar.examAt, 12, 9, 30), 'in 12 days at 09:30');
    assert.deepEqual([solar.kind, solar.location], ['exam', 'Main hall']);
    assert.ok(at(essay.examAt, 5, 17), 'coursework due in 5 days');
    assert.equal(essay.kind, 'coursework');
    assert.ok(at(ai.examAt, 26, 14), 'in 26 days at 14:00');
    const decks = await get(d, '/api/decks');
    assert.deepEqual(decks.map(x => x.examId), [solar.id, essay.id, ai.id]);
    assert.deepEqual(decks.map(x => x.effectiveExamId), [solar.id, essay.id, ai.id]);
    assert.ok([solar, essay, ai].every(x => x.doneAt === null && /^demo-/.test(x.id)));
  });

  test('count calendar days even between midnight and 04:00, when the study day is still yesterday’s', async () => {
    const early = Date.UTC(2026, 11, 17, 1, 30, 0);   // 01:30 in London
    const [solar, essay, ai] = await get(make({ now: () => early }), '/api/exams');
    assert.ok(at(solar.examAt, 12, 9, 30, early), 'in 12 days at 09:30');
    assert.ok(at(essay.examAt, 5, 17, 0, early), 'in 5 days');
    assert.ok(at(ai.examAt, 26, 14, 0, early), 'in 26 days at 14:00');
    // Across the clocks going forward (29 Mar 2026): still the same wall-clock times.
    const march = Date.UTC(2026, 2, 20, 1, 30, 0);
    const [s2] = await get(make({ now: () => march }), '/api/exams');
    assert.ok(at(s2.examAt, 12, 9, 30, march), 'DST: in 12 days at 09:30');
  });

  test('cannot be added, changed, ticked or deleted', async () => {
    const d = make();
    for (const [method, url, body] of [['POST', '/api/exams', {}], ['PUT', '/api/exams/demo-exam-1', {}], ['POST', '/api/exams/demo-exam-2/done', { done: true }], ['DELETE', '/api/exams/demo-exam-1']]) {
      await assert.rejects(d.request(method, url, body), e => e.needsAccount === true, `${method} ${url}`);
    }
  });
});

describe('the example Stats', () => {
  test('agree with home: streak 9, 612 answers in all, 88% remembered', async () => {
    const d = make();
    const st = await get(d, '/api/stats/detail');
    const home = await get(d, '/api/stats');
    assert.equal(st.streak.current, home.streak);
    assert.ok(st.streak.longest >= 9);
    assert.equal(st.activity.reduce((n, a) => n + a.reviews, 0), home.totalReviews, 'every answer is on some day');
    assert.equal(st.activity.at(-1).reviews, home.reviewsToday);
    assert.equal(st.activity.at(-1).day, st.today);
    assert.equal(Math.round(100 * st.retention30.recalled / st.retention30.reviews), home.accuracy);
    assert.equal(st.retention.length, 12);
    assert.equal(st.forecast.length, 30);
    assert.equal(st.forecast[0].due, home.dueNow);
    assert.deepEqual(st.decks.map(x => x.name), ['The Solar System', 'World War II', 'Artificial Intelligence']);
    assert.equal(st.decks.reduce((n, x) => n + x.cards, 0), home.totalCards);
    assert.equal(st.decks.reduce((n, x) => n + x.reviews30, 0), st.retention30.reviews);
    assert.deepEqual(st.forgotten, []);
    assert.ok(st.time.studyDays30 > 9 && st.time.month > 0 && st.desiredRetention > 0.5);
  });

  test('add the visitor’s own answers on top', async () => {
    const d = make();
    const before = await get(d, '/api/stats/detail');
    const { cards } = await get(d, '/api/decks/demo-deck-1/study');
    await answer(d, cards[0].id, 1);
    await answer(d, cards[1].id, 3);
    const after = await get(d, '/api/stats/detail');
    assert.equal(after.activity.at(-1).reviews, before.activity.at(-1).reviews + 2);
    assert.equal(after.time.today, before.time.today + 2 * 8000);
    const count = x => [...x.buttons.learning, ...x.buttons.review].reduce((a, b) => a + b, 0);
    assert.equal(count(after), count(before) + 2);
    assert.equal(after.buttons.learning[0] + after.buttons.review[0], before.buttons.learning[0] + before.buttons.review[0] + 1, 'the Again');
    assert.ok(after.forgotten.length <= 1);
  });
});

describe('what needs an account', () => {
  test('everything else is refused with “Sign in to use this.”, never sent anywhere', async () => {
    const d = make();
    const calls = [
      ['POST', '/api/decks', { name: 'x' }], ['POST', '/api/decks/import', {}], ['PUT', '/api/decks/demo-deck-1', {}], ['DELETE', '/api/decks/demo-deck-1'],
      ['POST', '/api/decks/demo-deck-1/notes', {}], ['POST', '/api/decks/demo-deck-1/generate', {}], ['POST', '/api/cards/delete', { ids: [] }],
      ['POST', '/api/cards/demo-card-1/explain'], ['GET', '/api/account/export'], ['POST', '/api/account/restore', {}],
      ['PUT', '/api/settings', {}], ['PUT', '/api/settings/reminders', {}], ['GET', '/api/exams/x/prep'], ['POST', '/api/exams', {}],
      ['GET', '/api/tidal'], ['POST', '/api/logout'], ['GET', '/api/something-new'], ['POST', '/api/media', {}],
    ];
    for (const [method, url, body] of calls) {
      await assert.rejects(d.request(method, url, body), e => e.needsAccount === true && e.status === 403 && e.message === 'Sign in to use this.', `${method} ${url}`);
    }
  });

  test('only the sign-in questions go to the real server', () => {
    for (const url of ['/api/me', '/api/auth-options', '/api/health']) assert.equal(Demo.isPublic(url), true, url);
    for (const url of ['/api/decks', '/api/stats', '/api/me/', '/api/me?x=1', '/api/auth-options/x', '/api/preview', '/auth/start', '/', '']) assert.equal(Demo.isPublic(url), false, url);
  });

  test('the module has no way to reach the network or the page', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'demo.js'), 'utf8');
    for (const word of ['fetch(', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'localStorage', 'sessionStorage', 'indexedDB', 'document.', 'window.']) {
      assert.ok(!src.includes(word), `demo.js uses ${word}`);
    }
  });
});
