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
    // Cell biology
    { front: 'What does the nucleus do?', back: 'It stores the cell’s **DNA** and controls what the cell does.' },
    { front: 'Which organelle releases most of a cell’s energy?', back: 'The **mitochondria**, by aerobic respiration.' },
    { template: 'cloze', front: '{{c1::Ribosomes}} build {{c2::proteins}} from amino acids.', back: 'Ribosomes are found in the cytoplasm and on the rough endoplasmic reticulum.' },
    { front: 'Plant cells have three things that animal cells lack:', back: '- a cell wall\n- chloroplasts\n- a large permanent vacuole' },
    { front: 'What is the equation for photosynthesis?', back: '$6CO_2 + 6H_2O \\rightarrow C_6H_{12}O_6 + 6O_2$\n\nIt needs light energy.' },
    { front: 'What is osmosis?', back: 'The net movement of **water** across a partially permeable membrane, from a dilute solution to a more concentrated one.' },
    // Spanish verbs
    { template: 'reverse', front: 'hablar', back: 'to speak', tags: ['spanish'] },
    { template: 'cloze', front: 'Yo {{c1::hablo}} español todos los días.', back: 'I speak Spanish every day.', tags: ['spanish'] },
    { front: 'What are the present tense forms of **ser** (to be)?', back: '- yo **soy**\n- tú **eres**\n- él, ella **es**\n- nosotros **somos**\n- vosotros **sois**\n- ellos **son**', tags: ['spanish'] },
    { front: 'When do you use **estar** instead of *ser*?', back: 'For where something is and for states that can change: *estoy cansado* (I am tired).', tags: ['spanish'] },
    { front: 'How do regular **-ar** verbs end in the present tense?', back: 'Drop -ar and add **-o, -as, -a, -amos, -áis, -an**.', tags: ['spanish'] },
    // The solar system
    { front: 'Which planet is closest to the Sun?', back: 'Mercury.' },
    { front: 'Which planet is the largest?', back: '**Jupiter**. It has about two and a half times the mass of all the other planets put together.' },
    { template: 'cloze', front: 'Light from the Sun takes about {{c1::eight minutes}} to reach {{c2::Earth}}.', back: 'The Sun is about 150 million km away.' },
    { front: 'Name the four rocky planets.', back: '- Mercury\n- Venus\n- Earth\n- Mars' },
    { front: 'How long does Earth take to orbit the Sun?', back: 'About **365.25 days**, which is why we add a leap day every four years.' },
    { front: 'What is the formula for the force of gravity between two masses?', back: '$F = \\dfrac{G m_1 m_2}{r^2}$' },
  ];

  // The sample as three decks, by position in NOTES. `studied` notes start as reviews that came due, so the home page
  // shows due counts as a real user's does; the rest are new.
  const DECKS = [
    { id: 'demo-deck-1', name: 'Cell biology', description: 'Organelles, photosynthesis and osmosis.',
      color: '#34c759', notes: [0, 1, 2, 3, 4, 5], studied: [0, 1] },
    { id: 'demo-deck-2', name: 'Spanish verbs', description: 'The present tense, ser and estar, and a few common verbs.',
      color: '#007aff', notes: [6, 7, 8, 9, 10], studied: [8, 9] },
    { id: 'demo-deck-3', name: 'The solar system', description: 'The planets, their order and a little gravity.',
      color: '#ff9500', notes: [11, 12, 13, 14, 15, 16], studied: [11, 15] },
  ];

  // The numbers the demo's Stats tiles start from, so the page looks lived in instead of showing zeros. Made up, and only
  // here: the visitor's own answers are added on top. The streak counts today (24 reviews), the 14-day sparkline ends with
  // today, and accuracyOutOf is how many of the last week's answers accuracyRight was counted from.
  const EXAMPLE_STATS = {
    streak: 9, reviewsToday: 24, totalReviews: 612, accuracyRight: 88, accuracyOutOf: 100,
    sparkline: [14, 21, 17, 26, 0, 19, 23, 28, 16, 22, 20, 27, 18, 24],
  };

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
            Object.assign(card, { state: 'review', interval: 4, due: Scheduler.studyDayStart(start, tz), reviews: 3, stability: 4,
              difficulty: 5.5, lastReview: start - DAY * 5 });
          }
          cards.push(card);
        }
      });
    });

    const dayStart = t => Scheduler.studyDayStart(t, tz);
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
        parentId: null, color: deck.color, speechFront: '', speechBack: '', examId: null, effectiveExamId: null,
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
        if (pathname === '/api/exams') return [];
        if (pathname === '/api/settings') {
          return { hasKey: false, provider: 'anthropic', newPerDay: NEW_PER_DAY, desiredRetention: Scheduler.CONFIG.defaultRetention, fsrsParams: null };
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
