// Note templates, shared by the server (which creates one card per template side) and the
// browser (which shows each card's question and answer).
//
// A note is what you write; its cards are what you study. Every card of a note shares its
// note_id, text and tags, but has its own schedule:
//   basic    one card, front → back
//   reverse  two cards, front → back (ord 0) and back → front (ord 1)
//   cloze    one card per cloze number in the front: "The {{c1::mitochondria::organelle}}
//            makes {{c2::ATP}}" gives card c1 (ord 0) and card c2 (ord 1). The back is
//            optional extra information, shown with the answer.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Notes = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TEMPLATES = Object.freeze(['basic', 'reverse', 'cloze']);
  const CLOZE = /\{\{c(\d{1,3})::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g;
  const MAX_TAGS = 50;
  const MAX_TAG_LENGTH = 60;

  // Cloze numbers used in `text`, ascending: "{{c2::a}} {{c1::b}} {{c2::c}}" → [1, 2].
  function clozeNumbers(text) {
    const seen = new Set();
    for (const m of String(text || '').matchAll(CLOZE)) if (Number(m[1]) > 0) seen.add(Number(m[1]));
    return [...seen].sort((a, b) => a - b);
  }

  // The card ords a note needs.
  function ordsFor(template, front) {
    if (template === 'reverse') return [0, 1];
    if (template === 'cloze') return clozeNumbers(front).map(n => n - 1);
    return [0];
  }

  // Why a note can't be saved, or null.
  function problem(template, front, back) {
    if (!TEMPLATES.includes(template)) return 'Unknown card type';
    if (!String(front || '').trim()) return template === 'cloze' ? 'Text required' : 'Front required';
    if (template === 'cloze') return clozeNumbers(front).length ? null : 'Add at least one cloze, like {{c1::answer}}';
    if (!String(back || '').trim()) return 'Back required';
    return null;
  }

  const span = (cls, text) => `<span class="${cls}">${text}</span>`;
  // Cloze text as Markdown: cloze `n` hidden (question) or highlighted (answer); the others shown.
  // n = null highlights every cloze, for the card list.
  function renderCloze(text, n, side) {
    return String(text || '').replace(CLOZE, (_, num, answer, hint) => {
      if (n != null && Number(num) !== n) return answer;
      if (side === 'question') return span('cloze cloze-blank', hint ? `[${hint}]` : '[…]');
      return span('cloze', answer);
    });
  }

  // What a card shows: { question, answer, extra, expected }, as Markdown. `expected` is the
  // answer someone typing it should give. Practice in reverse swaps question and answer.
  function faces(card, { reverse = false } = {}) {
    const front = card.front || '', back = card.back || '';
    let f;
    if (card.template === 'cloze') {
      const n = (card.ord ?? 0) + 1;
      const expected = [...front.matchAll(CLOZE)].filter(m => Number(m[1]) === n).map(m => m[2]).join(', ');
      f = { question: renderCloze(front, n, 'question'), answer: renderCloze(front, n, 'answer'), extra: back, expected };
    } else if (card.template === 'reverse' && card.ord === 1) {
      f = { question: back, answer: front, extra: '', expected: front };
    } else {
      f = { question: front, answer: back, extra: '', expected: back };
    }
    if (reverse && card.template !== 'cloze') f = { ...f, question: f.answer, answer: f.question, expected: f.question };
    return f;
  }

  // Short label for a card within its note: "Front → back", "Back → front", "Cloze 2".
  function cardLabel(card) {
    if (card.template === 'cloze') return `Cloze ${(card.ord ?? 0) + 1}`;
    if (card.template === 'reverse') return card.ord === 1 ? 'Back → front' : 'Front → back';
    return 'Card';
  }

  // "Biology  cell::organelles  #exam" → ['Biology', 'cell::organelles', 'exam']. Tags are
  // single words, compared without regard to case; the first spelling wins.
  function parseTags(input) {
    const list = Array.isArray(input) ? input : String(input || '').split(/[\s,]+/);
    const out = [], seen = new Set();
    for (const raw of list) {
      const tag = String(raw).trim().replace(/^#/, '');
      if (!tag || tag.length > MAX_TAG_LENGTH || seen.has(tag.toLowerCase())) continue;
      seen.add(tag.toLowerCase());
      out.push(tag);
      if (out.length >= MAX_TAGS) break;
    }
    return out;
  }
  // Stored as " a b c " so a tag can be found with LIKE '% a %'.
  const tagString = tags => tags.length ? ` ${tags.join(' ')} ` : '';
  const tagList = stored => String(stored || '').trim().split(/\s+/).filter(Boolean);

  return { TEMPLATES, CLOZE, clozeNumbers, ordsFor, problem, renderCloze, faces, cardLabel, parseTags, tagString, tagList };
});
