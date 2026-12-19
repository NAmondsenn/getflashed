// The signed-out page's demo: an in-page stand-in for the server, so the real app (home, deck, study, results) runs on
// the sample deck with nothing saved and none of anyone's data. app.js sends every API call here while signed out; this
// module answers the few the demo supports from memory, with the same client scheduler the app studies with, and refuses
// the rest with "Sign in to use this." It never touches the network, the page or storage, and a reload starts again.
// A plain script in the browser (global Demo) and a module in the tests, like scheduler.js.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Demo = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DAY = 24 * 60 * 60 * 1000;
  const NEW_PER_DAY = 20;
  const NEEDS_ACCOUNT = 'Sign in to use this.';

  // What "Try a sample deck" makes, and what the demo shows (shared, so there is one copy of the words).
  const SAMPLE_DECK = {
    name: 'How GetFlashed works',
    description: 'A short sample deck. Delete it whenever you like.',
    cards: [
      { front: 'What is spaced repetition?', back: 'Reviewing something at growing intervals, just before you would forget it.' },
      { front: 'Active recall', back: 'Pulling an answer out of memory instead of re-reading it. Try to answer before you flip!' },
      { front: 'What do the four buttons mean?', back: '**Again**: forgot it\n**Hard**: got it, barely\n**Good**: got it\n**Easy**: no effort at all' },
      { front: 'Reveal the answer with the keyboard', back: '<kbd>Space</kbd> or <kbd>Enter</kbd>, then grade with <kbd>1</kbd>–<kbd>4</kbd>' },
      { front: 'Tapped the wrong button?', back: 'Press **Z** (or Undo at the top) to take the last answer back.' },
      { front: 'Cards understand *Markdown*', back: 'Like **bold**, `code`, and lists:\n- one\n- two' },
      { front: '…and LaTeX maths', back: '$e^{i\\pi} + 1 = 0$' },
      { template: 'cloze', front: 'Cloze cards hide part of a sentence: the {{c1::mitochondria}} makes {{c2::ATP}}.',
        back: 'Each cloze number becomes a card of its own, studied on different days.' },
      { template: 'reverse', front: 'bonjour', back: 'hello', tags: ['french'] },
      { front: 'How many new cards a day?', back: '20 per deck by default. Change it in **Settings**.' },
    ],
  };

  // What the demo shows a visitor: three everyday school subjects, written as a student would write them, using the same
  // features as real cards (bold, lists, maths, cloze and reverse). Separate from SAMPLE_DECK above, which is the signed-in
  // "Try a sample deck" import.
  const NOTES = [
    // The Solar System
    { front: 'Which planet is closest to the Sun?', back: 'Mercury.' },
    { front: 'Which planet is the largest?', back: '**Jupiter**. It has about two and a half times the mass of all the other planets put together.' },
    { template: 'cloze', front: 'Light from the Sun takes about {{c1::eight minutes}} to reach {{c2::Earth}}.', back: 'The Sun is about 150 million km away.' },
    { front: 'Name the four rocky planets.', back: '- Mercury\n- Venus\n- Earth\n- Mars' },
    { front: 'How long does Earth take to orbit the Sun?', back: 'About **365.25 days**, which is why we add a leap day every four years.' },
    { front: 'What is the formula for the force of gravity between two masses?', back: '$F = \\dfrac{G m_1 m_2}{r^2}$' },
    // World War II
    { front: 'When did the Second World War begin in Europe?', back: 'On **1 September 1939**, when Germany invaded Poland. Britain and France declared war two days later.' },
    { template: 'reverse', front: '8 May 1945', back: 'VE Day: Victory in Europe, when Germany’s surrender took effect.' },
    { template: 'cloze', front: 'The Axis powers were Germany, {{c1::Italy}} and {{c2::Japan}}.', back: 'Britain, the Soviet Union, the United States and others fought against them as the Allies.' },
    { front: 'What happened on D-Day?', back: 'On **6 June 1944** Allied forces landed on the beaches of Normandy, opening a second front against Germany in western Europe.' },
    { front: 'How did the war in the Pacific end?', back: '- 6 and 9 August 1945: atomic bombs dropped on Hiroshima and Nagasaki\n- 15 August: Japan announced its surrender\n- 2 September: the surrender was signed' },
    // Artificial Intelligence
    { front: 'What is machine learning?', back: 'A way of building software that **learns patterns from data** instead of following rules written by hand.' },
    { front: 'What is a neural network?', back: 'A model made of layers of simple connected units, whose connection strengths (**weights**) are adjusted during training.' },
    { template: 'cloze', front: 'In {{c1::supervised}} learning, a model learns from {{c2::labelled}} examples.', back: 'For example, photos that people have already marked as “cat” or “dog”.' },
    { front: 'Name the three main types of machine learning.', back: '- supervised learning\n- unsupervised learning\n- reinforcement learning' },
    { front: 'What does gradient descent do?', back: 'It repeatedly adjusts the weights to reduce the error: $w \\leftarrow w - \\eta \\, \\nabla L(w)$, where $\\eta$ is the learning rate.' },
    { front: 'Who coined the term “artificial intelligence”?', back: 'John McCarthy, in the proposal for the **1956** Dartmouth workshop.' },
  ];

  // The sample as three decks, by position in NOTES. `studied` notes start as reviews that came due, so the home page
  // shows due counts as a real user's does; the rest are new.
  const DECKS = [
    { id: 'demo-deck-1', name: 'The Solar System', description: 'The planets, their order and a little gravity.',
      color: '#007aff', notes: [0, 1, 2, 3, 4, 5], studied: [0, 4] },
    { id: 'demo-deck-2', name: 'World War II', description: 'Key dates, the two sides and how the war ended.',
      color: '#ff9500', notes: [6, 7, 8, 9, 10], studied: [6, 9] },
    { id: 'demo-deck-3', name: 'Artificial Intelligence', description: 'What machine learning is, how models learn and where the term came from.',
      color: '#af52de', notes: [11, 12, 13, 14, 15, 16], studied: [11, 14] },
  ];

  // The numbers the demo's Stats tiles start from, so the page looks lived in instead of showing zeros. Made up, and only
  // here: the visitor's own answers are added on top. The streak counts today (24 reviews), the 14-day sparkline ends with
  // today, and accuracyOutOf is how many of the last week's answers accuracyRight was counted from.
  const EXAMPLE_STATS = {
    streak: 9, reviewsToday: 24, totalReviews: 612, accuracyRight: 88, accuracyOutOf: 100,
    sparkline: [14, 21, 17, 26, 0, 19, 23, 28, 16, 22, 20, 27, 18, 24],
  };

  // What the example Stats page adds to EXAMPLE_STATS, so it agrees with home: how the 612 answers were spread over the
  // earlier twelve weeks (days back from today, repeating, so they add up exactly), how the last 30 days were graded
  // (87.8% of the 271 reviews remembered, the 88% home shows), and each deck's share of those reviews.
  const HISTORY = [3, 7, 0, 5, 9, 4, 0, 6, 8, 7];
  const WEEK_RATES = [0.82, 0.84, 0.83, 0.86, 0.85, 0.87, 0.86, 0.88, 0.87, 0.9, 0.89, 0.88];
  const BUTTONS = { learning: [8, 10, 46, 16], review: [33, 24, 170, 44] };
  const DECK_THIRTY = { 'demo-deck-1': [100, 90, 17], 'demo-deck-2': [90, 78, 15], 'demo-deck-3': [81, 70, 14] };   // reviews, recalled, minutes
  const FORECAST = [0, 6, 9, 4, 12, 7, 5, 10, 8, 3, 11, 6, 9, 4, 7, 5, 8, 10, 3, 6, 9, 7, 4, 8, 11, 5, 6, 9, 4, 7];
  const MS_PER_ANSWER = 8000;

  // The example exams and coursework, as days from the visitor's today and an hour (in hours after the 04:00 the study
  // day starts), each linked to the deck in the same position. Adding or editing one still says "Sign in to use this."
  const EXAMS = [
    { id: 'demo-exam-1', name: 'The Solar System test', kind: 'exam', days: 12, at: 5.5, durationMin: 60, location: 'Main hall' },
    { id: 'demo-exam-2', name: 'World War II essay', kind: 'coursework', days: 5, at: 13, durationMin: null, location: '' },
    { id: 'demo-exam-3', name: 'Artificial Intelligence exam', kind: 'exam', days: 26, at: 10, durationMin: 120, location: '' },
  ];

  // Only these go to the real server: who is signed in, whether Google is offered, and whether it is up.
  const PUBLIC = new Set(['/api/me', '/api/auth-options', '/api/health']);
  const isPublic = url => PUBLIC.has(url);

  const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
  const needsAccount = () => fail(403, NEEDS_ACCOUNT, { needsAccount: true });
  const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const copy = c => ({ ...c, tags: [...c.tags] });
  const SCHEDULE = ['state', 'step', 'ease', 'interval', 'due', 'reviews', 'lapses', 'lastReview', 'stability', 'difficulty'];

  function create({ Scheduler = globalThis.Scheduler, Notes = globalThis.Notes, tz = 'UTC', now = Date.now, rng = Math.random } = {}) {
    const start = now();
    const decks = [];
    const cards = [];
    const reviews = [];   // { cardId, noteId, rating, kind, ts, clientId, before }

    // Notes become cards the way the server makes them: one per template side or cloze number.
    DECKS.forEach((def, d) => {
      decks.push({ id: def.id, name: def.name, description: def.description, color: def.color, createdAt: start - d });
      def.notes.forEach((at, n) => {
        const note = NOTES[at];
        const template = note.template || 'basic';
        const noteId = `demo-note-${at}`;
        for (const ord of Notes.ordsFor(template, note.front)) {
          const card = {
            id: `demo-card-${cards.length + 1}`, deckId: def.id, noteId, template, ord, front: note.front, back: note.back,
            tags: [...(note.tags || [])], suspended: false, buriedUntil: null, createdAt: start - DAY * 7 + cards.length,
            state: 'new', step: 0, ease: 2.5, stability: null, difficulty: null, interval: 0, due: 0, reviews: 0, lapses: 0, lastReview: null,
          };
          if (def.studied.includes(at)) {
            // Learnt five days ago, back today (the sample decks show no last-studied date until the visitor studies).
            // A shaky memory (stability 0.2, difficulty 8) so Hard, Good and Easy are three different days even in the World
            // War II deck, whose coursework is due in 5 days: reviews are never set past the day before a deadline, and a
            // sturdier card (stability 4) had Hard, Good and Easy all clamped to the same 5d.
            Object.assign(card, { state: 'review', interval: 4, due: Scheduler.studyDayStart(start, tz), reviews: 3, stability: 0.2,
              difficulty: 8, lastReview: start - DAY * 5 });
          }
          cards.push(card);
        }
      });
    });

    const dayStart = t => Scheduler.studyDayStart(t, tz);
    // "In 12 days" counts calendar days: between midnight and 04:00 the study day is still yesterday's, so start from the
    // 04:00 of the visitor's own date (six hours on lands on it, whatever the clocks did).
    const wallHour = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: 'numeric' }).formatToParts(start).find(p => p.type === 'hour').value;
    const today = dayStart(+wallHour < Scheduler.CONFIG.rolloverHour ? start + 6 * 60 * 60 * 1000 : start);
    const exams = EXAMS.map(e => ({
      id: e.id, name: e.name, location: e.location, notes: '', kind: e.kind, durationMin: e.durationMin, subjectDeckId: null, doneAt: null,
      examAt: Scheduler.addStudyDays(today, e.days, tz) + e.at * 60 * 60 * 1000, createdAt: start, updatedAt: start,
    }));
    const examOfDeck = deck => exams[decks.indexOf(deck)];   // one exam per deck, in the same order
    const deckOf = id => decks.find(d => d.id === id);
    const cardOf = id => cards.find(c => c.id === id);
    // Siblings (cards of one note) are never studied on the same day, as on the server.
    const siblingStudiedToday = (c, t) => reviews.some(r => r.noteId === c.noteId && r.cardId !== c.id && r.kind !== 'practice' && r.ts >= dayStart(t));
    const siblingDue = (c, t) => cards.some(s => s.noteId === c.noteId && s.id !== c.id && s.state !== 'new' && s.due <= t);
    const firstNew = c => c.ord === Math.min(...cards.filter(s => s.noteId === c.noteId && s.state === 'new').map(s => s.ord));
    const newReady = (c, t) => c.state === 'new' && firstNew(c) && !siblingStudiedToday(c, t) && !siblingDue(c, t);
    const reviewReady = (c, t) => c.state === 'review' && c.due <= t && !siblingStudiedToday(c, t);
    const learningDue = (c, t) => Scheduler.isLearning(c) && c.due <= t;
    const onePerNote = (list, seen = new Set()) => list.filter(c => !seen.has(c.noteId) && seen.add(c.noteId));

    function summary(deck, t) {
      const mine = cards.filter(c => c.deckId === deck.id);
      const startedToday = new Set(reviews.filter(r => r.kind === 'new' && r.ts >= dayStart(t) && mine.some(c => c.id === r.cardId)).map(r => r.cardId)).size;
      const learning = mine.filter(c => learningDue(c, t)).length;
      const review = new Set(mine.filter(c => reviewReady(c, t)).map(c => c.noteId)).size;
      const mineReviews = reviews.filter(r => mine.some(c => c.id === r.cardId));
      return {
        id: deck.id, name: deck.name, description: deck.description, createdAt: deck.createdAt,
        lastStudied: Math.max(0, ...mineReviews.map(r => r.ts)) || null,
        parentId: null, color: deck.color, speechFront: '', speechBack: '', examId: examOfDeck(deck)?.id ?? null, effectiveExamId: examOfDeck(deck)?.id ?? null,
        cardCount: mine.length, suspendedCount: 0,
        newCount: Math.max(0, Math.min(mine.filter(c => newReady(c, t)).length, NEW_PER_DAY - startedToday)), newLimit: NEW_PER_DAY,
        newTotal: mine.filter(c => c.state === 'new').length, learningCount: learning, reviewCount: review, dueCount: learning + review, examPace: null,
      };
    }

    function queue(deckId, t) {
      const scope = deckId ? cards.filter(c => c.deckId === deckId) : cards;
      const learning = scope.filter(c => Scheduler.isLearning(c) && c.due <= t + Scheduler.CONFIG.learnAheadMinutes * Scheduler.MINUTE).sort((a, b) => a.due - b.due);
      const seen = new Set(learning.map(c => c.noteId));
      const review = onePerNote(scope.filter(c => reviewReady(c, t)).sort((a, b) => a.due - b.due), seen);
      const fresh = onePerNote(decks.map(d => summary(d, t)).filter(d => d.newCount > 0 && (!deckId || d.id === deckId)).flatMap(d =>
        cards.filter(c => c.deckId === d.id && newReady(c, t)).sort((a, b) => a.createdAt - b.createdAt).slice(0, d.newCount)), seen);
      const next = scope.filter(c => c.state !== 'new' && c.due > t).map(c => c.due);
      return {
        cards: [...learning, ...review, ...fresh].map(c => ({ ...copy(c), deckName: deckOf(c.deckId).name })),
        counts: { learning: learning.length, review: review.length, new: fresh.length },
        truncated: false, nextDue: next.length ? Math.min(...next) : null,
      };
    }

    function stats(t) {
      const all = decks.map(d => summary(d, t));
      const sum = key => all.reduce((n, d) => n + d[key], 0);
      const today = reviews.filter(r => r.ts >= dayStart(t)).length;
      const week = reviews.filter(r => r.ts >= Scheduler.addStudyDays(t, -6, tz));
      // The example numbers plus this page's own answers (the streak already counts today).
      const E = EXAMPLE_STATS;
      return {
        totalCards: sum('cardCount'), newCards: sum('newTotal'), newToday: sum('newCount'), learningNow: sum('learningCount'), dueNow: sum('dueCount'),
        reviewsToday: E.reviewsToday + today, totalReviews: E.totalReviews + reviews.length, streak: E.streak,
        sparkline: [...E.sparkline.slice(0, 13), E.reviewsToday + today],
        accuracy: Math.round(100 * (E.accuracyRight + week.filter(r => r.rating > 1).length) / (E.accuracyOutOf + week.length)),
      };
    }

    // The Stats page: the same example numbers as stats() (streak 9, 612 answers in all, 88% remembered), spread over the
    // earlier weeks, plus the visitor's own answers. Same shape as the server's /api/stats/detail.
    function statsDetail(t) {
      const E = EXAMPLE_STATS;
      const daysAgo = n => Scheduler.addStudyDays(t, -n, tz);
      const mine = new Map();   // study day -> the visitor's answers that day
      for (const r of reviews) mine.set(dayStart(r.ts), (mine.get(dayStart(r.ts)) ?? 0) + 1);
      const base = new Map(E.sparkline.map((n, i) => [daysAgo(13 - i), n]));
      let left = E.totalReviews - E.sparkline.reduce((a, b) => a + b, 0);
      for (let k = 14; left > 0 && k < 84; k++) {
        const n = Math.min(HISTORY[(k - 14) % HISTORY.length], left);
        left -= n;
        base.set(daysAgo(k), n);
      }
      const activity = [...base].map(([day, n]) => ({ day, reviews: n + (mine.get(day) ?? 0) }))
        .filter(a => a.reviews > 0).sort((a, b) => a.day - b.day)
        .map(a => ({ ...a, minutes: Math.round(a.reviews * MS_PER_ANSWER / 60000) }));
      const days = activity.map(a => a.day);
      let longest = 0, run = 0;
      days.forEach((d, i) => { run = i && Scheduler.studyDaysBetween(days[i - 1], d, tz) === 1 ? run + 1 : 1; longest = Math.max(longest, run); });

      const bounds = Array.from({ length: 13 }, (_, j) => daysAgo(7 * (12 - j) - 1));
      const right = r => r.rating > 1;
      const own = reviews.filter(r => r.kind === 'review');
      const retention = bounds.slice(0, 12).map((start, i) => {
        const total = Math.round(0.77 * activity.filter(a => a.day >= start && a.day < bounds[i + 1]).reduce((n, a) => n + a.reviews - (mine.get(a.day) ?? 0), 0));
        const ownWeek = own.filter(r => r.ts >= start && r.ts < bounds[i + 1]);
        return { start, reviews: total + ownWeek.length, recalled: Math.round(WEEK_RATES[i] * total) + ownWeek.filter(right).length };
      });
      const monthAgo = daysAgo(29);
      const ownRecent = reviews.filter(r => r.ts >= monthAgo && r.kind !== 'practice');
      const split = (list, rating) => list.filter(r => r.rating === rating).length;
      const buttons = {
        learning: BUTTONS.learning.map((n, i) => n + split(ownRecent.filter(r => r.kind !== 'review'), i + 1)),
        review: BUTTONS.review.map((n, i) => n + split(ownRecent.filter(r => r.kind === 'review'), i + 1)),
      };
      const reviewTotal = buttons.review.reduce((a, b) => a + b, 0);
      const month = activity.filter(a => a.day >= monthAgo);
      const ms = list => list.reduce((n, a) => n + a.reviews, 0) * MS_PER_ANSWER;
      const time = { today: ms(activity.filter(a => a.day === dayStart(t))), week: ms(activity.filter(a => a.day >= daysAgo(6))), month: ms(month),
        total: ms(activity), studyDays30: month.length };
      const summaries = decks.map(d => summary(d, t));
      return {
        today: dayStart(t), activity, streak: { current: E.streak, longest },
        retention, retention30: { reviews: reviewTotal, recalled: reviewTotal - buttons.review[0] },
        forecast: FORECAST.map((n, i) => ({ day: daysAgo(-i), due: i ? n : summaries.reduce((a, d) => a + d.dueCount, 0) })),
        buttons, time,
        decks: decks.map((d, i) => {
          const cs = cards.filter(c => c.deckId === d.id);
          const [reviews30, recalled30, minutes30] = DECK_THIRTY[d.id];
          return { id: d.id, parentId: null, name: d.name, cards: cs.length, new: summaries[i].newTotal, suspended: 0,
            young: cs.filter(c => c.state === 'review' && c.interval < 21).length, mature: cs.filter(c => c.state === 'review' && c.interval >= 21).length,
            dueToday: summaries[i].dueCount, reviews30, recalled30, minutes30 };
        }),
        forgotten: cards.filter(c => c.lapses > 0).sort((a, b) => b.lapses - a.lapses || b.lastReview - a.lastReview).slice(0, 10)
          .map(c => ({ ...copy(c), deckName: deckOf(c.deckId).name })),
        desiredRetention: Scheduler.CONFIG.defaultRetention,
      };
    }

    function review(cardId, body) {
      const { rating, practice = false, clientId = null } = body ?? {};
      if (![1, 2, 3, 4].includes(rating)) throw fail(400, 'Invalid rating (1-4)');
      if (typeof practice !== 'boolean') throw fail(400, 'Invalid practice flag');
      if (clientId !== null && !(typeof clientId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(clientId))) throw fail(400, 'Invalid client id');
      const card = cardOf(cardId);
      if (clientId && reviews.some(r => r.clientId === clientId)) return { card: card ? copy(card) : null, duplicate: true };
      if (!card) throw fail(404, 'Card not found');
      const t = now();
      const before = Object.fromEntries(SCHEDULE.map(k => [k, card[k]]));
      let kind = 'practice';
      if (!practice) {
        const { kind: was, ...next } = Scheduler.schedule(card, rating, t, { tz, rng });
        Object.assign(card, next, { lastReview: t });
        kind = was;
      }
      reviews.push({ cardId, noteId: card.noteId, rating, kind, ts: t, clientId, before });
      return { card: copy(card) };
    }

    function undo(clientId) {
      const i = reviews.findIndex(r => r.clientId === clientId);
      if (i < 0) throw fail(404, 'Answer not found');
      const r = reviews[i];
      if (reviews.some((o, j) => j > i && o.cardId === r.cardId)) throw fail(409, 'Only the most recent answer for a card can be undone');
      Object.assign(cardOf(r.cardId), r.before);
      reviews.splice(i, 1);
      return { card: copy(cardOf(r.cardId)) };
    }

    function search(q) {
      const word = fold(q.trim());
      if (!word) return { decks: [], cards: [] };
      const t = now();
      const hit = (...text) => text.some(s => fold(s).includes(word));
      return {
        decks: decks.filter(d => hit(d.name, d.description)).map(d => summary(d, t)),
        cards: onePerNote(cards.filter(c => hit(c.front, c.back, c.tags.join(' ')))).slice(0, 30).map(c => ({ ...copy(c), deckName: deckOf(c.deckId).name })),
      };
    }

    async function request(method, url, body) {
      const [pathname, query = ''] = String(url).split('?');
      const params = new URLSearchParams(query);
      const t = now();
      let m;
      if (method === 'GET') {
        if (pathname === '/api/decks') return decks.map(d => summary(d, t));
        if (pathname === '/api/stats') return stats(t);
        if (pathname === '/api/exams') return exams.map(e => ({ ...e }));
        if (pathname === '/api/stats/detail') return statsDetail(t);
        if (pathname === '/api/settings') {
          return { newPerDay: NEW_PER_DAY, desiredRetention: Scheduler.CONFIG.defaultRetention, fsrsParams: null };
        }
        if (pathname === '/api/study') return queue(null, t);
        if (pathname === '/api/search') return search(params.get('q') || '');
        if ((m = pathname.match(/^\/api\/decks\/([\w-]+)\/(cards|study)$/))) {
          if (!deckOf(m[1])) throw fail(404, 'Deck not found');
          return m[2] === 'study' ? queue(m[1], t) : cards.filter(c => c.deckId === m[1]).map(copy);
        }
      } else if (method === 'POST') {
        if ((m = pathname.match(/^\/api\/cards\/([\w-]+)\/review$/))) return review(m[1], body);
        if ((m = pathname.match(/^\/api\/reviews\/([\w-]+)\/undo$/))) return undo(m[1]);
      }
      throw needsAccount();
    }

    return { request };
  }

  return { create, isPublic, SAMPLE_DECK, NOTES, EXAMPLE_STATS, NEEDS_ACCOUNT };
});
