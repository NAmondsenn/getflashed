// ── State ──────────────────────────────────────────────────────────────────
let state = {
  view: 'loading',
  user: null,
  decks: [],
  stats: null,
  homeStudy: null,          // the first card of the study queue: { cardId, deckId, front }, for the home page's hero card
  exams: [],
  settings: null,
  activeDeck: null,         // { ...deck, cards: [...] | null }
  cardView: null,           // filter, sort and selection for the open deck's card list
  focusCardId: null,        // card to scroll to after opening a deck (from search)
  modal: null,
  study: null,
  tidalUrl: null,           // where Tidal is, from /api/me: the "Manage your account" link
  demo: false,              // signed out: the page runs on the sample decks, answered in the page (see startDemo)
  signinMessage: null,      // shown above the sign-in buttons
  googleOffered: false,     // /api/auth-options: the Google button shows only when Tidal has it
  waiting: null,            // the account that signed up and waits for approval, or null
  overlay: null,            // 'search' | 'shortcuts' | null
  menuOpen: false,
  showPastExams: false,
  searchQuery: '',
  searchResults: { decks: [], cards: [] },
  searchIndex: 0,
  searchLoading: false,
  statsDetail: null,        // /api/stats/detail, for the stats page
  statsError: null,
};

let demo = null;               // the demo's stand-in for the server, only while state.demo
let searchDebounce = null;
let countdownTicker = null;
let authEpoch = 0;
let statsRequest = 0;

// ── API ────────────────────────────────────────────────────────────────────
// The server uses the browser's time zone for "today", streaks and due dates.
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const api = {
  async req(method, url, body, { keepalive = false } = {}) {
    // Signed out, nothing but the three public questions goes to the server: the demo answers the rest in the page.
    if (state.demo && !Demo.isPublic(url)) return demo.request(method, url, body);
    const epoch = authEpoch;
    const opts = { method, credentials: 'same-origin', keepalive, headers: { 'X-Timezone': TZ } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(url, opts);
    // Proxies (e.g. Cloudflare when the server is down) answer with HTML, not JSON.
    const data = await r.json().catch(() => null);
    if (epoch !== authEpoch) throw Object.assign(new Error('Account changed. Please try again.'), { stale: true });
    if (!r.ok) {
      // The session ended (signed out elsewhere, or Tidal ended it): back to the front page.
      if (r.status === 401 && state.user) signedOut({ expired: true });
      throw Object.assign(new Error(data?.error || `Request failed (${r.status})`), { status: r.status });
    }
    if (data === null) throw new Error('Unexpected response from the server');
    return data;
  },
  get:   url            => api.req('GET',    url),
  post:  (url, b, o)    => api.req('POST',   url, b, o),
  put:   (url, b)       => api.req('PUT',    url, b),
  del:   (url, b, o)    => api.req('DELETE', url, b, o),
};

// ── Utils ──────────────────────────────────────────────────────────────────
const now = () => Date.now();
const DAY = 86400000;
const shuffle = arr => { const a = [...arr]; for (let i = a.length-1; i>0; i--) { const j = Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; };
const plural = (n, word, many = word + 's') => `${n} ${n === 1 ? word : many}`;
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
const foldText = s => String(s).normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
// A note's text without cloze markup, for one-line previews: "{{c1::Paris}} is…" → "Paris is…".
const noteText = s => String(s || '').replace(Notes.CLOZE, (_, n, answer) => answer);
// Keeps the first card of each note: siblings are never studied in the same session.
function onePerNote(cards) {
  const seen = new Set();
  return cards.filter(c => {
    const key = c.noteId ?? c.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
// A deck's cards grouped into notes, in the order the notes were added.
function notesOf(cards) {
  const byNote = new Map();
  for (const c of cards) {
    let n = byNote.get(c.noteId);
    if (!n) byNote.set(c.noteId, n = { id: c.noteId, template: c.template, front: c.front, back: c.back, tags: c.tags || [], cards: [] });
    n.cards.push(c);
  }
  for (const n of byNote.values()) n.cards.sort((a, b) => a.ord - b.ord);
  return [...byNote.values()];
}
// "Just now", "5m ago", ... for past times only.
const fmtDate = ts => {
  if (!ts) return 'Never';
  const d = Math.max(0, now() - ts);
  if (d < 60000)     return 'Just now';
  if (d < 3600000)   return `${Math.floor(d/60000)}m ago`;
  if (d < 86400000)  return `${Math.floor(d/3600000)}h ago`;
  if (d < 604800000) return `${Math.floor(d/86400000)}d ago`;
  return new Date(ts).toLocaleDateString();
};
// "just now", "5 min ago", "3 hours ago", "yesterday", "4 days ago", "on 12 Dec" for a card's last review.
const fmtSeen = ts => {
  const d = Math.max(0, now() - ts);
  if (d < 60000)      return 'just now';
  if (d < 3600000)    return `${Math.floor(d / 60000)} min ago`;
  if (d < 86400000)   { const n = Math.floor(d / 3600000); return `${n} hour${n === 1 ? '' : 's'} ago`; }
  const days = Math.floor(d / 86400000);
  if (days === 1)     return 'yesterday';
  if (days < 14)      return `${days} days ago`;
  return 'on ' + new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};
// "in 10m", "in 3h", "tomorrow", "in 4 days", "on 12 Dec" for future times.
const fmtUntil = ts => {
  const d = ts - now();
  if (d <= 60000)     return 'now';
  if (d < 3600000)    return `in ${Math.round(d / 60000)}m`;
  if (d < 86400000)   return `in ${Math.round(d / 3600000)}h`;
  const days = Math.round(d / 86400000);
  if (days === 1)     return 'tomorrow';
  if (days < 14)      return `in ${days} days`;
  return 'on ' + new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};
const platform = navigator.userAgentData?.platform || navigator.userAgent;
const isMac = /Mac|iPhone|iPad|iPod/i.test(platform);
const cmdKey = isMac ? '⌘' : 'Ctrl';

// ── Exam helpers ───────────────────────────────────────────────────────────
const pad2 = n => String(n).padStart(2, '0');
function dateToInput(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function inputToTs(s) { return s ? new Date(s).getTime() : NaN; }
function defaultExamInput() {
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
  return dateToInput(d.getTime());
}
function fmtExamWhen(ts) {
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
    + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
const fmtTime = ts => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtDay  = ts => new Date(ts).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
// Exam prep (the weakest cards, as practice) opens a week before the exam.
const PREP_DAYS = 7;
const prepOpen = ex => !!ex && ex.kind !== 'coursework' && ex.examAt > Date.now() && ex.examAt - Date.now() <= PREP_DAYS * DAY;
// "~12 new cards a day to be ready by Tue 3 Nov", for a deck pacing itself towards an exam.
const paceText = pace => `~${plural(pace.perDay, 'new card')} a day to be ready by ${fmtDay(pace.examAt)}`;
// When an exam finishes (2 hours if no duration was given). Coursework is over at its due time.
const examEnd = ex => ex.examAt + (ex.kind === 'coursework' ? 0 : (ex.durationMin ?? 120) * 60000);
const isCoursework = ex => ex.kind === 'coursework';
// A subject is a top-level deck. One that has since been deleted counts as no subject.
const subjectDeckOf = id => { const d = id ? deckById(id) : null; return d && !d.parentId ? d : null; };
function fmtCountdown(start, end) {
  const t = Date.now();
  if (t >= end)   return { main: 'Past', sub: fmtExamWhen(start), past: true, urgency: 0 };
  if (t >= start) return { main: 'Now', sub: `ends ${fmtTime(end)}`, live: true, past: false, urgency: 1 };
  const diff  = start - t;
  const days  = Math.floor(diff / 86400000);
  const hours = Math.floor((diff % 86400000) / 3600000);
  const mins  = Math.floor((diff % 3600000) / 60000);
  const secs  = Math.floor((diff % 60000) / 1000);
  let main, sub, urgency;
  if (days >= 30)      { main = `${days}d`;          sub = '';                                urgency = 3; }
  else if (days >= 7)  { main = `${days}d`;          sub = `${hours}h`;                       urgency = 3; }
  else if (days >= 1)  { main = `${days}d ${hours}h`;sub = `${mins}m`;                        urgency = 2; }
  else if (hours >= 1) { main = `${hours}h ${pad2(mins)}m`; sub = `${pad2(secs)}s`;            urgency = 1; }
  else if (mins >= 1)  { main = `${mins}m ${pad2(secs)}s`;  sub = 'almost time';               urgency = 1; }
  else                 { main = `${secs}s`;          sub = 'starts soon';                     urgency = 1; }
  return { main, sub, urgency, past: false };
}
const examCountdown = ex => fmtCountdown(ex.examAt, examEnd(ex));
const countdownAttrs = ex => ({ 'data-countdown': String(ex.examAt), 'data-end': String(examEnd(ex)) });
// The words for how close an entry is, so urgency is never colour alone: nothing for a week or more away.
const urgencyLabel = c => c.past || !c.urgency || c.urgency === 3 ? '' : c.live ? 'Happening now' : c.urgency === 1 ? 'Under a day' : 'This week';
function urgencyClass(u) { return u === 1 ? 'urgent-1' : u === 2 ? 'urgent-2' : u === 3 ? 'urgent-3' : ''; }
// The next exam that hasn't finished yet (one in progress counts). Coursework ticked off as done is skipped.
function nextUpcomingExam() {
  const t = Date.now();
  return state.exams.find(e => examEnd(e) > t && !e.doneAt) || null;
}
function startCountdownTicker() {
  if (countdownTicker) return;
  countdownTicker = setInterval(updateCountdownsInDom, 1000);
}
function stopCountdownTicker() {
  if (countdownTicker) { clearInterval(countdownTicker); countdownTicker = null; }
}
function updateCountdownsInDom() {
  document.querySelectorAll('[data-countdown]').forEach(el => {
    const c = fmtCountdown(parseInt(el.dataset.countdown, 10), parseInt(el.dataset.end, 10));
    const main = el.querySelector('.countdown-main');
    const sub  = el.querySelector('.countdown-sub');
    if (main) main.textContent = c.main;
    if (sub)  sub.textContent  = c.sub;
    const card = el.closest('.exam-card');
    if (card) {
      // A done entry carries no urgency, now or a second later.
      const isDone = card.classList.contains('done');
      card.classList.remove('urgent-1','urgent-2','urgent-3','past');
      if (c.past) card.classList.add('past');
      else if (c.urgency && !isDone) card.classList.add(urgencyClass(c.urgency));
      const flag = card.querySelector('.exam-flag.urgency');
      if (flag) { flag.textContent = isDone ? '' : urgencyLabel(c); flag.hidden = !flag.textContent; }
    }
    const banner = el.closest('.exam-banner');
    if (banner) banner.classList.toggle('urgent', c.urgency === 1);
    if (el.classList.contains('deck-card-exam')) {
      el.classList.remove('u1','u2','u3','past');
      if (c.past) el.classList.add('past');
      else if (c.urgency) el.classList.add('u' + c.urgency);
      const countEl = el.querySelector('.deck-card-exam-count');
      if (countEl) countEl.textContent = c.main;
    }
  });
}

// ── Deck tree ──────────────────────────────────────────────────────────────
// Decks can sit inside other decks. The server sends each deck's own counts; these add up a
// deck and everything inside it.
const deckById = id => state.decks.find(d => d.id === id) || null;
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
const childDecks = id => state.decks.filter(d => d.parentId === id).sort(byName);
// Top-level decks (and any whose parent is gone), newest first as the server sends them.
const topDecks = () => state.decks.filter(d => !d.parentId || !deckById(d.parentId));
function subtreeOf(deck) {
  const out = [deck];
  for (let i = 0; i < out.length && out.length < 10000; i++) out.push(...childDecks(out[i].id));
  return out;
}
// The decks above `deck`, outermost first.
function ancestorsOf(deck) {
  const out = [];
  for (let d = deckById(deck.parentId); d && out.length < 100 && !out.includes(d); d = deckById(d.parentId)) out.unshift(d);
  return out;
}
const deckPath = deck => [...ancestorsOf(deck), deck].map(d => d.name).join(' › ');
function deckTotals(deck) {
  const all = subtreeOf(deck);
  const sum = key => all.reduce((n, d) => n + (d[key] ?? 0), 0);
  return {
    cardCount: sum('cardCount'), newCount: sum('newCount'), newTotal: sum('newTotal'), learningCount: sum('learningCount'),
    reviewCount: sum('reviewCount'), dueCount: sum('dueCount'),
    lastStudied: Math.max(0, ...all.map(d => d.lastStudied ?? 0)) || null,
  };
}
// The exam a deck studies for: its own, or the nearest parent's.
const examOf = deck => deck?.effectiveExamId ? state.exams.find(e => e.id === deck.effectiveExamId) || null : null;

// ── Saving answers ─────────────────────────────────────────────────────────
// Answers are queued and sent in order, retrying with backoff while offline. The
// queue survives a reload (localStorage), and each answer carries a client id so a
// retry after a lost response is never counted twice.
const reviewSync = {
  queue: [], busy: false, failures: 0, timer: null, userId: null, generation: 0,
  key() { return `gf.pendingAnswers.${this.userId}`; },
  load(userId) {
    this.generation++;
    this.busy = false;
    clearTimeout(this.timer);
    this.userId = userId;
    this.paused = false;
    try { this.queue = JSON.parse(localStorage.getItem(this.key()) || '[]'); } catch { this.queue = []; }
    if (!Array.isArray(this.queue)) this.queue = [];
    this.run();
  },
  // On sign-out: stop sending. Unsaved answers stay in localStorage for that account.
  unload() {
    this.generation++;
    this.busy = false;
    clearTimeout(this.timer);
    this.queue = [];
    this.userId = null;
  },
  save() {
    try { localStorage.setItem(this.key(), JSON.stringify(this.queue)); } catch {}
    updateSyncStatus();
  },
  enqueue(item) { this.queue.push(item); this.save(); this.run(); },
  // Drop an answer that hasn't been sent yet (undo). Returns true if it was still queued.
  remove(clientId) {
    const i = this.queue.findIndex(x => x.clientId === clientId);
    if (i < 0 || (i === 0 && this.busy)) return false;
    this.queue.splice(i, 1);
    this.save();
    return true;
  },
  async run() {
    if (this.busy || this.paused || !this.queue.length || !this.userId) return;
    this.busy = true;
    const generation = this.generation;
    clearTimeout(this.timer);
    // The queue belongs to the account that answered. Another account may have signed in on this device since (in
    // another tab, say): its session would accept these answers, so ask who is signed in before sending anything.
    try {
      const verdict = AccountPage.queueVerdict(await api.get('/api/me'), this.userId);
      if (generation !== this.generation) return;
      if (verdict !== 'send') {
        this.paused = true;
        this.busy = false;
        toast(verdict === 'other-account'
          ? `Another account is signed in on this device. Your ${plural(this.queue.length, 'answer')} stay saved for you until you sign in again.`
          : `You've been signed out. Sign in again to save ${plural(this.queue.length, 'answer')}.`,
          { type: 'error', action: { label: 'Reload', run: () => location.reload() } });
        return;
      }
    } catch (e) {
      if (generation !== this.generation) return;
      this.busy = false;
      this.failures++;
      this.timer = setTimeout(() => this.run(), Math.min(30000, 1000 * 2 ** this.failures));
      return;
    }
    while (this.queue.length && this.userId) {
      const { cardId, rating, practice, clientId, durationMs = null } = this.queue[0];
      try {
        await api.post(`/api/cards/${cardId}/review`, { rating, practice, clientId, durationMs });
      } catch (e) {
        if (generation !== this.generation) return;
        if (e.status === 401) {
          // Signed out elsewhere (or the session expired): keep the answers for the next sign-in.
          this.paused = true;
          toast(`You've been signed out. Sign in again to save ${plural(this.queue.length, 'answer')}.`, { type: 'error' });
          break;
        }
        const permanent = e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
        if (!permanent) {
          this.failures++;
          this.timer = setTimeout(() => this.run(), Math.min(30000, 1000 * 2 ** this.failures));
          break;
        }
        // A refusal may only mean another account signed in meanwhile (a 404 for a card that is not its own): ask
        // who is signed in again, and drop the answer only if it is still the account that gave it.
        let verdict;
        try { verdict = AccountPage.queueVerdict(await api.get('/api/me'), this.userId); } catch { verdict = null; }
        if (generation !== this.generation) return;
        if (verdict === null) {
          this.failures++;
          this.timer = setTimeout(() => this.run(), Math.min(30000, 1000 * 2 ** this.failures));
          break;
        }
        if (verdict !== 'send') {
          this.paused = true;
          toast(verdict === 'other-account'
            ? `Another account is signed in on this device. Your ${plural(this.queue.length, 'answer')} stay saved for you until you sign in again.`
            : `You've been signed out. Sign in again to save ${plural(this.queue.length, 'answer')}.`,
            { type: 'error', action: { label: 'Reload', run: () => location.reload() } });
          break;
        }
        toast(`An answer couldn't be saved: ${e.message}`, { type: 'error' });   // e.g. the card was deleted meanwhile
      }
      if (generation !== this.generation) return;
      this.queue.shift();
      this.failures = 0;
      this.save();
    }
    this.busy = false;
    updateSyncStatus();
  },
  // Resolves when everything is saved, or after `ms`.
  async flush(ms = 5000) {
    this.run();
    const until = Date.now() + ms;
    while (this.queue.length && Date.now() < until) await new Promise(r => setTimeout(r, 100));
    return this.queue.length === 0;
  },
};
window.addEventListener('online', () => { reviewSync.failures = 0; reviewSync.run(); });

function updateSyncStatus() {
  const el = document.getElementById('sync-status');
  if (!el) return;
  const n = reviewSync.queue.length;
  el.textContent = !n ? '' : reviewSync.failures ? `Offline · ${plural(n, 'answer')} waiting to save` : 'Saving…';
  el.classList.toggle('offline', n > 0 && reviewSync.failures > 0);
}

// ── Toasts and dialogs ─────────────────────────────────────────────────────
// These live outside #app, so re-rendering the page never wipes them.
const ui = {
  dialogs: 0,
  isOpen() { return ui.dialogs > 0; },
  toast(message, { type = 'info', action = null, duration = type === 'error' ? 7000 : 4500 } = {}) {
    let box = document.getElementById('toasts');
    if (!box) {
      box = h('div', { id: 'toasts', cls: 'toasts', 'aria-live': 'polite' });
      document.body.appendChild(box);
    }
    const el = h('div', { cls: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' },
      h('span', { cls: 'toast-text' }, message));
    let gone = false;
    const dismiss = () => { if (gone) return; gone = true; el.classList.add('leaving'); setTimeout(() => el.remove(), 180); };
    if (action) el.appendChild(h('button', { cls: 'toast-action', onclick: () => { dismiss(); action.run(); } }, action.label));
    el.appendChild(h('button', { cls: 'toast-close', 'aria-label': 'Dismiss', html: I.x, onclick: dismiss }));
    box.appendChild(el);
    setTimeout(dismiss, duration);
    return dismiss;
  },
  // Resolves true/false, or with the typed text when `input` is given (null if cancelled).
  confirm({ title, message = '', confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false, input = null }) {
    return new Promise(resolve => {
      const previous = document.activeElement;
      const titleId = 'dlg-' + newId().slice(0, 8);
      const field = input ? h('input', {
        cls: 'form-input', type: input.type || 'text', placeholder: input.placeholder || '',
        autocomplete: input.autocomplete || 'off', 'aria-label': input.label || title,
      }) : null;
      let overlay;
      const finish = value => {
        ui.dialogs--;
        overlay.remove();
        if (previous?.isConnected) previous.focus({ preventScroll: true });
        resolve(value);
      };
      const accept = () => {
        if (field && !field.value) { field.focus(); return; }
        finish(field ? field.value : true);
      };
      const cancel = () => finish(field ? null : false);
      const box = h('div', { cls: 'modal dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
        h('h2', { id: titleId }, title),
        message ? h('p', { cls: 'dialog-message' }, message) : null,
        field,
        h('div', { cls: 'form-actions' },
          h('button', { cls: 'btn btn-ghost', onclick: cancel }, cancelLabel),
          h('button', { cls: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, onclick: accept }, confirmLabel),
        ),
      );
      overlay = h('div', { cls: 'modal-overlay dialog-overlay fade-in-fast', onclick: e => { if (e.target === overlay) cancel(); } }, box);
      overlay.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
        else if (e.key === 'Enter' && field && e.target === field) { e.preventDefault(); accept(); }
        else trapTab(e, box);
      });
      ui.dialogs++;
      document.body.appendChild(overlay);
      (field || box.querySelector(danger ? '.btn-ghost' : '.btn-primary')).focus();
    });
  },
};
const toast = (message, opts) => ui.toast(message, opts);

// Keeps Tab focus inside a dialog.
function trapTab(e, container) {
  if (e.key !== 'Tab' || !container) return;
  const items = [...container.querySelectorAll('a[href], button:not([disabled]), input:not([type="hidden"]):not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(el => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// ── Deleting with undo ─────────────────────────────────────────────────────
// The item disappears at once and the server delete happens a few seconds later,
// unless Undo is pressed. Leaving the page sends it straight away.
const pendingDeletes = new Map();
const hiddenIds = () => new Set([...pendingDeletes.values()].flatMap(p => p.ids));
function deleteWithUndo({ ids, message, apply, revert, commit }) {
  const epoch = authEpoch;
  const key = newId();
  apply();
  render();
  const run = async (keepalive = false) => {
    pendingDeletes.delete(key);
    if (epoch !== authEpoch) return;
    try { await commit(keepalive); }
    catch (e) {
      if (epoch !== authEpoch) return;
      if (keepalive) return;
      revert();
      render();
      toast(`Couldn't delete: ${e.message}`, { type: 'error' });
    }
    if (!keepalive) refreshCounts(true);
  };
  const timer = setTimeout(run, 6000);
  pendingDeletes.set(key, { ids, timer, run });
  toast(message, { duration: 6000, action: { label: 'Undo', run: () => {
    if (epoch !== authEpoch) return;
    clearTimeout(timer);
    pendingDeletes.delete(key);
    revert();
    render();
  } } });
}
window.addEventListener('pagehide', () => {
  for (const p of pendingDeletes.values()) { clearTimeout(p.timer); p.run(true); }
});

// ── Routing ────────────────────────────────────────────────────────────────
// #/  ·  #/exams  ·  #/deck/<id>  ·  #/deck/<id>/study  ·  #/study (all decks)
const paths = {
  home:  '/',
  exams: '/exams',
  stats: '/stats',
  deck:  id => `/deck/${id}`,
  study: id => id ? `/deck/${id}/study` : '/study',
};
function go(path, { replace = false } = {}) {
  if (location.hash === '#' + path) return route();
  if (replace) { history.replaceState(null, '', '#' + path); return route(); }
  location.hash = path;   // the hashchange listener calls route()
}
window.addEventListener('hashchange', () => route());

async function route() {
  if (!state.user && !state.demo) return;
  const path = location.hash.slice(1) || '/';
  state.overlay = null;
  state.menuOpen = false;
  // Navigating closes a dialog, unless it holds unsaved typing.
  if (state.modal && !modalDirty(state.modal)) state.modal = null;
  let m;
  if ((m = path.match(/^\/deck\/([\w-]+)\/study$/)) || path === '/study') {
    const deckId = m ? m[1] : null;
    if (state.study && state.study.deckId === deckId) {
      state.view = state.study.finished ? 'results' : 'study';
      return render();
    }
    return go(deckId ? paths.deck(deckId) : paths.home, { replace: true });
  }
  // Leaving a session: counts and the deck's cards are reloaded once its answers are saved.
  if (state.study) { state.study = null; reviewSync.flush(3000).then(async () => {
    await refreshCounts();
    // The hero's card was the first of the old queue: ask again now the answers are in, wherever we ended up.
    const epoch = authEpoch;
    const homeStudy = await loadHomeStudy();
    if (epoch !== authEpoch || state.study) return;
    state.homeStudy = homeStudy;
    if (state.view === 'home') render();
  }); }
  if ((m = path.match(/^\/deck\/([\w-]+)$/))) return showDeck(m[1]);
  state.activeDeck = null;
  state.view = path === '/exams' ? 'exams' : path === '/stats' ? 'stats' : 'home';
  if (path !== '/exams' && path !== '/stats' && path !== '/') history.replaceState(null, '', '#/');
  if (state.view === 'stats') loadStats();
  render();
  if (state.view === 'exams') refreshExams(true);
  window.scrollTo(0, 0);
}

async function showDeck(deckId) {
  const info = state.decks.find(d => d.id === deckId);
  if (!info || hiddenIds().has(deckId)) {
    toast('That deck no longer exists.', { type: 'error' });
    return go(paths.home, { replace: true });
  }
  if (state.activeDeck?.id !== deckId) {
    state.activeDeck = { ...info, cards: null };
    state.cardView = newCardView();
    window.scrollTo(0, 0);
  } else {
    state.activeDeck = { ...info, cards: state.activeDeck.cards };
  }
  state.view = 'deck';
  render();
  await reviewSync.flush(3000);   // answers still on their way would be missing from the list
  await reloadActiveDeckCards();
  if (state.view !== 'deck' || state.activeDeck?.id !== deckId) return;
  render();
  if (state.focusCardId) {
    const id = state.focusCardId;
    state.focusCardId = null;
    const row = document.querySelector(`[data-card-id="${CSS.escape(id)}"]`);
    if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('flash'); }
  }
}

// ── Markdown + LaTeX rendering ─────────────────────────────────────────────
// Maths: $$…$$ and \[…\] (display), $…$ and \(…\) (inline; the backslash forms are Anki's).
// Markdown would eat the backslashes in it, so maths is set aside before Markdown runs and
// put back, as plain text, before KaTeX finds it.
const MATH = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?=\S)(?:\\\$|[^$\n])+?\$/g;
const escapeHtml = s => s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
function renderRich(target, text) {
  target.innerHTML = '';
  if (!text) return target;
  // Without the sanitizer, show plain text: never put unsanitized HTML in the page.
  if (typeof marked === 'undefined' || typeof DOMPurify === 'undefined') { target.textContent = text; return target; }
  const maths = [];
  const masked = text.replace(MATH, m => `${maths.push(m) - 1}`);
  let html;
  try { html = marked.parse(masked, { breaks: true, gfm: true }); }
  catch { target.textContent = text; return target; }
  html = html.replace(/(\d+)/g, (_, i) => escapeHtml(maths[i] ?? ''));
  html = DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'rel'], FORBID_ATTR: ['style'] });
  const inner = document.createElement('div');
  inner.className = 'rich-text';
  inner.innerHTML = html;
  target.appendChild(inner);
  if (typeof renderMathInElement === 'function') {
    try {
      renderMathInElement(inner, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
          { left: '\\[', right: '\\]', display: true },
          { left: '\\(', right: '\\)', display: false },
          { left: '$',  right: '$',  display: false },
        ],
        throwOnError: false,
        ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
      });
    } catch {}
  }
  return target;
}

// ── Icons ──────────────────────────────────────────────────────────────────
// Icons are drawn at their pixel size in the markup and sized in rem as well, so they grow with the text when the page
// scales up on a wide screen (the width and height attributes stay as the fallback).
const sized = svg => svg.replace(/width="(\d+)" height="(\d+)"/, (m, w, hh) => `${m} style="width:${w / 16}rem;height:${hh / 16}rem"`);
const I = {
  plus:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  left:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>`,
  edit:     `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
  trash:    `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`,
  download: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  upload:   `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
  play:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3"/></svg>`,
  shuffle:  `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>`,
  user:     `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
  logout:   `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
  search:   `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.65" y2="16.65"/></svg>`,
  rows:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9"  x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/></svg>`,
  keyboard: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M7 16h10"/></svg>`,
  swap:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`,
  calendar: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8"  y1="2" x2="8"  y2="6"/><line x1="3"  y1="10" x2="21" y2="10"/></svg>`,
  clock:    `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
  pin:      `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>`,
  settings: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  sparkles: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 L 13.5 9.5 L 20 11 L 13.5 12.5 L 12 19 L 10.5 12.5 L 4 11 L 10.5 9.5 Z"/><path d="M19 3 L 19.7 5.3 L 22 6 L 19.7 6.7 L 19 9 L 18.3 6.7 L 16 6 L 18.3 5.3 Z"/></svg>`,
  more:     `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>`,
  undo:     `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>`,
  x:        `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>`,
  speaker:  `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/></svg>`,
  chart:    `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="20" x2="20" y2="20"/><line x1="7" y1="16" x2="7" y2="11"/><line x1="12" y1="16" x2="12" y2="6"/><line x1="17" y1="16" x2="17" y2="9"/></svg>`,
  book:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>`,
};
for (const k of Object.keys(I)) I[k] = sized(I[k]);
const LOGO_MARK = '<img src="/icon.svg" alt="" width="24" height="24">';   // the same picture as the browser tab

// ── h() ────────────────────────────────────────────────────────────────────
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'cls')        e.className = v;
    else if (k === 'html')  e.innerHTML = v;
    else if (k === 'value') e.value = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids) {
    if (kid == null || kid === false) continue;
    e.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  }
  return e;
};

// A labelled form field: <label for> + control, with an optional hint wired up for screen readers.
let fieldSeq = 0;
function field(label, control, hint = null) {
  if (!control.id) control.id = `f${++fieldSeq}`;
  let hintEl = null;
  if (hint) {
    hintEl = h('div', { cls: 'form-hint', id: control.id + '-hint' }, ...[].concat(hint));
    control.setAttribute('aria-describedby', hintEl.id);
  }
  return h('div', { cls: 'form-group' }, h('label', { cls: 'form-label', for: control.id }, label), control, hintEl);
}

// ── Download / Import ──────────────────────────────────────────────────────
// One entry per note: { front, back } plus its card type and tags when it has them.
const downloadDeck = deck => {
  if (state.demo) return signInNeeded();
  const blob = new Blob([JSON.stringify({
    name: deck.name,
    description: deck.description,
    cards: notesOf(deck.cards).map(n => ({
      front: n.front, back: n.back,
      ...(n.template !== 'basic' ? { template: n.template } : {}),
      ...(n.tags.length ? { tags: n.tags } : {}),
    })),
  }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (deck.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'deck') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

const parseImportFile = file => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = e => {
    try {
      const d = JSON.parse(e.target.result);
      if (!d.name || !Array.isArray(d.cards)) throw new Error();
      res({ name: String(d.name), description: String(d.description || ''), cards: d.cards.map(c => ({
        front: String(c?.front || ''), back: String(c?.back || ''),
        ...(Notes.TEMPLATES.includes(c?.template) ? { template: c.template } : {}),
        ...(Array.isArray(c?.tags) || typeof c?.tags === 'string' ? { tags: Notes.parseTags(c.tags) } : {}),
      })) });
    } catch { rej(new Error('Invalid file')); }
  };
  r.onerror = () => rej(new Error('Could not read the file'));
  r.readAsText(file);
});

// ── Importing ──────────────────────────────────────────────────────────────
// One dialog for every kind of file: a deck exported from GetFlashed or a full backup
// (.json), a spreadsheet (.csv, .tsv, .txt) or an Anki package (.apkg, .colpkg).
const IMPORT_ACCEPT = '.json,.csv,.tsv,.txt,.apkg,.colpkg,application/json,text/csv,text/plain';
function openImport() {
  openModal({ type: 'import', step: 'pick', error: null }, {});
}

const deckNameFrom = filename => filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 100) || 'Imported deck';
// Every deck as [id, "Parent › Child"], for "put it inside" pickers.
const deckChoices = () => state.decks.map(d => [d.id, deckPath(d)]).sort((a, b) => a[1].localeCompare(b[1]));

// Works out what a chosen file is and moves the dialog to the matching step.
async function chooseImportFile(modal, file) {
  const ext = (file.name.match(/\.[^.]+$/)?.[0] || '').toLowerCase();
  Object.assign(modal, { file, error: null, dirty: true });
  try {
    if (ext === '.apkg' || ext === '.colpkg') {
      modal.step = 'anki';
      Object.assign(modal.draft, { keepScheduling: 'yes', parentId: '' });
    } else if (['.csv', '.tsv', '.txt'].includes(ext) || file.type.startsWith('text/')) {
      if (file.size > 8 * 1024 * 1024) throw new Error('Spreadsheets can be at most 8 MB.');
      modal.text = await file.text();
      modal.step = 'csv';
      Object.assign(modal.draft, { sep: 'auto', template: 'basic', name: deckNameFrom(file.name), parentId: '', ...csvGuess(modal.text) });
    } else if (ext === '.json' || file.type === 'application/json') {
      const data = JSON.parse(await file.text());
      if (data?.format === 'getflashed-backup') {
        modal.backup = data;
        modal.step = 'restore';
        modal.draft.confirm = '';
      } else {
        state.modal = null;
        render();
        await A.importDeck(file);
        return;
      }
    } else throw new Error('Choose a .json, .csv, .tsv, .txt, .apkg or .colpkg file.');
  } catch (e) {
    modal.error = e instanceof SyntaxError ? 'That file isn’t valid JSON.' : e.message;
    modal.step = 'pick';
    modal.dirty = false;
  }
  if (state.modal === modal) render();
}

// Runs an import step: the dialog shows it's busy, then closes and everything is reloaded,
// opening the imported deck (or home). On failure the dialog stays open with the error.
async function runImport(modal, step) {
  if (modal.busy) return;
  Object.assign(modal, { busy: true, error: null });
  render();
  let deckId;
  try { deckId = await step(); }
  catch (e) {
    modal.busy = false;
    modal.error = e.message;
    if (state.modal === modal) render();
    return;
  }
  if (state.modal === modal) state.modal = null;
  try {
    const [decks, exams, settings] = await Promise.all([api.get('/api/decks'), api.get('/api/exams'), api.get('/api/settings')]);
    Object.assign(state, { decks, exams, settings, activeDeck: null });
  } catch {}
  await refreshStats();
  go(deckId ? paths.deck(deckId) : paths.home);
}

// Guesses from the first row whether it's headings, and which columns hold what.
function csvGuess(text) {
  let first = [];
  try { first = Csv.parse(text).rows[0]?.cells ?? []; } catch {}
  const at = re => first.findIndex(c => re.test(c.trim()));
  const header = first.length > 1 && at(/^(front|back|question|answer|term|definition|word|meaning|text|extra|tags?)$/i) >= 0;
  const front = header ? Math.max(0, at(/^(front|question|term|word|text)$/i)) : 0;
  const backAt = header ? at(/^(back|answer|definition|meaning|extra)$/i) : -1;
  const tags = header ? at(/^tags?$/i) : -1;
  return { header: header ? 'yes' : 'no', front: String(front), back: String(backAt >= 0 ? backAt : front === 0 ? 1 : 0), tags: tags >= 0 ? String(tags) : '' };
}

// The spreadsheet as notes, with the dialog's choices applied. Rows whose front has a cloze
// become cloze notes. Throws a Csv.CsvError for malformed text.
function csvNotes(modal) {
  const d = modal.draft;
  const sep = { auto: 'auto', comma: ',', tab: '\t', semicolon: ';' }[d.sep] ?? 'auto';
  const { separator, rows } = Csv.parse(modal.text, sep);
  const data = d.header === 'yes' ? rows.slice(1) : rows;
  const cell = (r, i) => i === '' ? '' : (r.cells[Number(i)] ?? '').trim();
  const notes = data.map(r => {
    const front = cell(r, d.front), back = cell(r, d.back);
    return { front, back, template: Notes.clozeNumbers(front).length ? 'cloze' : d.template, tags: Notes.parseTags(cell(r, d.tags)) };
  });
  return {
    separator, headings: d.header === 'yes' ? rows[0]?.cells ?? [] : [],
    columns: Math.max(0, ...rows.map(r => r.cells.length)),
    usable: notes.filter(n => !Notes.problem(n.template, n.front, n.back)), total: notes.length,
  };
}

function buildImportModal(modal, box, title, close) {
  const d = modal.draft;
  const size = bytes => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  const fileLine = () => h('p', { cls: 'dialog-message' }, h('strong', {}, modal.file.name), ` · ${size(modal.file.size)}`);
  const backBtn = h('button', { cls: 'btn btn-ghost', disabled: modal.busy, onclick: () => { Object.assign(modal, { step: 'pick', error: null, dirty: false }); render(); } }, 'Choose another file');
  const parentPicker = () => {
    const el = h('select', { cls: 'form-input' }, h('option', { value: '' }, 'Nothing (top-level decks)'), ...deckChoices().map(([id, label]) => h('option', { value: id }, label)));
    return field('Put inside', bindDraft(modal, el, 'parentId'));
  };
  const checkbox = (key, label) => {
    const el = h('input', { type: 'checkbox', cls: 'card-check', 'data-key': `modal-${key}` });
    el.checked = d[key] === 'yes';
    el.addEventListener('change', () => { d[key] = el.checked ? 'yes' : 'no'; render(); });
    return h('label', { cls: 'check-row' }, el, h('span', {}, label));
  };
  if (modal.error) {
    box.appendChild(h('div', { cls: 'auth-error', role: 'alert' }, modal.error,
      // A restore needs a recent sign-in: the link goes through Tidal and back here.
      ...(modal.error === AccountPage.RESTORE_SIGN_IN_AGAIN ? [' ', h('a', { href: '/auth/start?via=password' }, 'Sign in again')] : [])));
  }

  if (modal.step === 'pick') {
    const input = h('input', { type: 'file', hidden: true, accept: IMPORT_ACCEPT });
    input.addEventListener('change', () => { const file = input.files?.[0]; input.value = ''; if (file) chooseImportFile(modal, file); });
    const drop = h('button', { cls: 'drop-zone drop-zone-tall', type: 'button', onclick: () => input.click() },
      h('span', { html: I.upload }), h('span', {}, 'Choose a file, or drop it here'));
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('dragging'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
    drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('dragging'); const file = e.dataTransfer.files?.[0]; if (file) chooseImportFile(modal, file); });
    box.prepend(title('Import'));
    box.appendChild(drop);
    box.appendChild(input);
    box.appendChild(h('ul', { cls: 'import-kinds' },
      h('li', {}, h('strong', {}, 'Anki'), ' (.apkg, .colpkg): decks, sub-decks, pictures and, if you like, your scheduling and history.'),
      h('li', {}, h('strong', {}, 'Spreadsheet'), ' (.csv, .tsv, .txt): pick which columns are the front, back and tags, with a preview.'),
      h('li', {}, h('strong', {}, 'GetFlashed'), ' (.json): a deck you exported, or a full backup of an account.'),
    ));
    box.appendChild(h('div', { cls: 'form-actions' }, h('button', { cls: 'btn btn-ghost', onclick: close }, 'Cancel')));

  } else if (modal.step === 'anki') {
    box.prepend(title('Import from Anki'));
    box.appendChild(fileLine());
    box.appendChild(h('div', { cls: 'form-group' },
      checkbox('keepScheduling', 'Keep Anki’s scheduling and review history'),
      h('div', { cls: 'form-hint' }, 'Recommended if you’ve been studying these cards in Anki. Otherwise every card starts as new.')));
    box.appendChild(parentPicker());
    box.appendChild(h('p', { cls: 'form-hint' }, 'Decks named “A::B” become sub-decks. Pictures come across; sounds don’t. A big collection can take a minute.'));
    modal.submit = () => A.importAnki(modal);
    box.appendChild(h('div', { cls: 'form-actions' }, backBtn,
      h('button', { cls: 'btn btn-primary', disabled: modal.busy, onclick: modal.submit }, modal.busy ? 'Importing…' : 'Import')));

  } else if (modal.step === 'csv') {
    box.prepend(title('Import a spreadsheet'));
    box.appendChild(fileLine());
    let result = null;
    try { result = csvNotes(modal); } catch (e) { box.appendChild(h('div', { cls: 'auth-error', role: 'alert' }, e.message)); }
    const columnOptions = (withNone) => [
      ...(withNone ? [h('option', { value: '' }, 'None')] : []),
      ...Array.from({ length: result?.columns ?? 2 }, (_, i) => h('option', { value: String(i) },
        result?.headings[i]?.trim().slice(0, 40) || `Column ${i + 1}`)),
    ];
    const pick = (key, label, withNone = false) => {
      const el = bindDraft(modal, h('select', { cls: 'form-input' }, ...columnOptions(withNone)), key);
      el.addEventListener('change', () => render());
      return field(label, el);
    };
    const sepEl = bindDraft(modal, h('select', { cls: 'form-input' },
      h('option', { value: 'auto' }, `Detect${result ? ` (${{ ',': 'comma', '\t': 'tab', ';': 'semicolon' }[result.separator]})` : ''}`),
      h('option', { value: 'comma' }, 'Comma'), h('option', { value: 'tab' }, 'Tab'), h('option', { value: 'semicolon' }, 'Semicolon')), 'sep');
    sepEl.addEventListener('change', () => render());
    box.appendChild(h('div', { cls: 'import-grid' },
      field('Separator', sepEl), pick('front', 'Front'), pick('back', 'Back'), pick('tags', 'Tags', true)));
    box.appendChild(h('div', { cls: 'form-group' }, checkbox('header', 'The first row is headings, not a card')));
    const typeRow = h('div', { cls: 'bulk-sep-select', role: 'radiogroup', 'aria-label': 'Card type' });
    for (const [k, label] of [['basic', 'Basic'], ['reverse', 'Basic + reverse']]) {
      typeRow.appendChild(h('button', { cls: `bulk-sep-option${d.template === k ? ' active' : ''}`, role: 'radio', 'aria-checked': String(d.template === k),
        onclick: () => { d.template = k; render(); } }, label));
    }
    box.appendChild(h('div', { cls: 'form-group' }, h('div', { cls: 'form-label' }, 'Card type'), typeRow,
      h('div', { cls: 'form-hint' }, 'Rows with a cloze like {{c1::answer}} in the front become cloze cards.')));
    if (result) {
      const skipped = result.total - result.usable.length;
      box.appendChild(h('div', { cls: 'bulk-info' }, h('span', {}, h('strong', {}, String(result.usable.length)), ` ${result.usable.length === 1 ? 'card' : 'cards'} ready`,
        skipped ? ` · ${plural(skipped, 'row')} skipped (an empty front or back)` : '')));
      const preview = h('div', { cls: 'bulk-preview' });
      if (!result.usable.length) preview.appendChild(h('div', { cls: 'bulk-preview-empty' }, 'No cards yet: check the columns.'));
      for (const n of result.usable.slice(0, 8)) {
        preview.appendChild(h('div', { cls: 'bulk-preview-row bulk-preview-3' },
          h('span', {}, noteText(n.front)), h('span', {}, n.template === 'cloze' ? 'Cloze' : n.back), h('span', {}, n.tags.map(t => '#' + t).join(' '))));
      }
      box.appendChild(preview);
    }
    box.appendChild(field('New deck’s name', bindDraft(modal, h('input', { cls: 'form-input', type: 'text', maxlength: '100' }), 'name')));
    box.appendChild(parentPicker());
    modal.submit = () => A.importCsv(modal);
    box.appendChild(h('div', { cls: 'form-actions' }, backBtn,
      h('button', { cls: 'btn btn-primary', disabled: !result?.usable.length || modal.busy, onclick: modal.submit },
        modal.busy ? 'Importing…' : `Import ${result?.usable.length ? plural(result.usable.length, 'card') : ''}`)));

  } else if (modal.step === 'restore') {
    const b = modal.backup;
    const count = key => Array.isArray(b[key]) ? b[key].length : 0;
    box.prepend(title('Restore a full backup'));
    box.appendChild(fileLine());
    box.appendChild(h('p', { cls: 'dialog-message' }, `Made ${b.exportedAt ? new Date(b.exportedAt).toLocaleString() : 'at an unknown time'}: `,
      [plural(count('decks'), 'deck'), plural(count('cards'), 'card'), plural(count('reviews'), 'answer'), plural(count('exams'), 'exam'), plural(count('media'), 'picture')].join(', '), '.'));
    box.appendChild(h('div', { cls: 'warning-box', role: 'note' },
      'This replaces everything in your account (decks, cards, history, exams, pictures and study settings) with the backup. ',
      'The server saves a copy of its database first.'));
    const word = bindDraft(modal, h('input', { cls: 'form-input', type: 'text', autocomplete: 'off', placeholder: 'RESTORE' }), 'confirm');
    word.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); A.restoreBackup(modal); } });
    box.appendChild(field('Type RESTORE to confirm', word, 'You also need to have signed in through Tidal in the last 10 minutes.'));
    modal.submit = () => A.restoreBackup(modal);
    box.appendChild(h('div', { cls: 'form-actions' }, backBtn,
      h('button', { cls: 'btn btn-danger', disabled: modal.busy, onclick: modal.submit }, modal.busy ? 'Restoring…' : 'Replace everything')));
  }
}

const SAMPLE_DECK = Demo.SAMPLE_DECK;   // the same words the demo shows (public/demo.js)

// ── Bulk parse ─────────────────────────────────────────────────────────────
const SEP_MAP = {
  auto:      null,
  tab:       '\t',
  dash:      ' - ',
  colon:     ': ',
  equals:    ' = ',
  pipe:      ' | ',
};
function detectSep(lines) {
  const opts = ['\t', ' — ', ' – ', ' - ', ' = ', ': ', ' | '];
  let best = null, bestScore = 0;
  for (const s of opts) {
    const score = lines.filter(l => {
      const i = l.indexOf(s);
      return i > 0 && l.slice(i + s.length).trim();
    }).length;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return { sep: best, count: bestScore };
}
// A line containing a cloze ({{c1::…}}) is a cloze note, whatever separators it contains.
function parseBulk(text, sepKey) {
  if (!text || !text.trim()) return [];
  const lines = text.split('\n').map(l => l.replace(/\r$/, '').trim()).filter(Boolean);
  const isCloze = l => Notes.clozeNumbers(l).length > 0;
  const sep = sepKey === 'auto' || !sepKey ? detectSep(lines.filter(l => !isCloze(l))).sep : SEP_MAP[sepKey];
  return lines.map(l => {
    if (isCloze(l)) return { front: l, back: '', template: 'cloze' };
    if (!sep) return null;
    const i = l.indexOf(sep);
    if (i <= 0) return null;
    const front = l.slice(0, i).trim();
    const back  = l.slice(i + sep.length).trim();
    return front && back ? { front, back } : null;
  }).filter(Boolean);
}

// ── Actions ────────────────────────────────────────────────────────────────
// The AI key is kept in Tidal: this is the server's answer when the account has none, and where the key is added.
const NO_AI_KEY = 'Add your AI key in Tidal.';
const tidalSettingsHref = () => `${state.tidalUrl.replace(/\/+$/, '')}/settings`;
const tidalKeyLink = message => message === NO_AI_KEY && state.tidalUrl
  ? [' ', h('a', { href: tidalSettingsHref(), target: '_blank', rel: 'noopener noreferrer' }, 'Open Tidal settings')] : [];

const A = {
  // Ends this device's session. Signing in is Tidal's: the buttons on the front page are links to /auth/start.
  async logout() {
    // A waiting account's Sign out is the one call to the server the demo makes besides the sign-in questions.
    try { await (state.demo ? fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { 'X-Timezone': TZ } }) : api.post('/api/logout')); } catch {}
    signedOut();
  },
  async openSettings() {
    try {
      state.settings = await api.get('/api/settings');
    } catch { state.settings = { newPerDay: 20 }; }
    openModal({ type: 'settings' }, { newPerDay: String(state.settings.newPerDay ?? 20) });
  },
  // fields: any of { url, service, time, examReminders }. Returns whether it saved.
  async saveReminders(fields) {
    try {
      const reminders = await api.put('/api/settings/reminders', fields);
      state.settings = { ...state.settings, reminders };
      if (state.modal?.rem) Object.assign(state.modal.rem, { service: reminders.service, time: reminders.time || state.modal.rem.time });
      render();
      toast(!reminders.hasUrl ? 'Reminders are off.' : reminders.time ? `Reminders set for ${reminders.time} every day.` : 'Reminder address saved.', { type: 'success' });
      return true;
    } catch (e) { toast(e.message, { type: 'error' }); return false; }
  },
  async testReminder() {
    try {
      await api.post('/api/settings/reminders/test');
      toast('Test message sent. Check that it arrived.', { type: 'success' });
    } catch (e) { toast(`The test didn’t go through: ${e.message}`, { type: 'error', duration: 9000 }); }
    try { state.settings = await api.get('/api/settings'); render(); } catch {}
  },
  async saveNewPerDay(n) {
    try {
      const r = await api.put('/api/settings', { newPerDay: n });
      state.settings = { ...state.settings, ...r };
      await refreshCounts(true);
      return true;
    } catch (e) { toast(e.message, { type: 'error' }); return false; }
  },
  async saveRetention(desiredRetention) {
    try {
      state.settings = await api.put('/api/settings', { desiredRetention });
      toast(`Target recall set to ${Math.round(desiredRetention * 100)}%. It applies from your next answer.`, { type: 'success' });
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  // Fits FSRS to the learner's history on the server, then reports how it went.
  async optimize() {
    const modal = state.modal;
    try {
      await api.post('/api/settings/optimize');
      if (modal) { modal.optimizing = true; render(); }
      let job;
      do {
        await new Promise(r => setTimeout(r, 1000));
        job = await api.get('/api/settings/optimize');
      } while (job.status === 'running');
      state.settings = await api.get('/api/settings');
      if (job.status === 'failed') toast(job.error, { type: 'error' });
      else if (job.result.accepted) {
        const better = Math.round(100 * (1 - job.result.lossAfter / job.result.lossBefore));
        toast(`Done. Fitted to ${job.result.reviews} reviews; predictions are ${Math.max(better, 1)}% more accurate than before.`, { type: 'success', duration: 8000 });
      } else if (job.result.reason === 'not-enough-reviews') {
        toast(`Not enough history yet (${job.result.reviews} usable reviews).`, { type: 'error' });
      } else {
        toast('Your current settings already fit your history best, so nothing changed.');
      }
    } catch (e) { toast(e.message, { type: 'error' }); }
    if (modal) { modal.optimizing = false; }
    if (state.modal === modal) render();
  },
  async resetOptimization() {
    const ok = await ui.confirm({ title: 'Go back to the standard settings?', message: 'Your fitted parameters are discarded. You can optimise again any time.', confirmLabel: 'Use standard settings' });
    if (!ok) return;
    try {
      state.settings = await api.del('/api/settings/optimize');
      render();
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  async signOutOthers() {
    try {
      const r = await api.post('/api/account/sign-out-others');
      toast(r.signedOut ? `Signed out ${plural(r.signedOut, 'other session')}.` : 'No other devices were signed in.');
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  // Empties this app's side of the account. The Tidal account, and the other apps, are not touched, and this device stays signed in.
  async deleteMyData() {
    const word = await ui.confirm({
      title: 'Delete my GetFlashed data?',
      message: 'This permanently deletes every deck, card and exam in GetFlashed, your pictures, your study history and your settings here. Your Tidal account stays, and you stay signed in. Type DELETE to confirm.',
      confirmLabel: 'Delete my GetFlashed data', danger: true,
      input: { type: 'text', placeholder: 'DELETE', autocomplete: 'off', label: 'Type DELETE to confirm' },
    });
    if (!word) return;
    if (word.trim() !== 'DELETE') { toast('Nothing was deleted. Type the word DELETE exactly to confirm.', { type: 'error' }); return; }
    try {
      await api.del('/api/account', { confirm: 'DELETE' });
      state.modal = null;
      toast('Your GetFlashed data has been deleted.');
      await loadHome();
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  async generateCards(deckId, mode, input, count) {
    const r = await api.post(`/api/decks/${deckId}/generate`, { mode, input, count });
    return r.cards || [];
  },
  async extractFileText(file) {
    const name = (file.name || '').toLowerCase();
    const ext  = name.slice(name.lastIndexOf('.'));
    if (ext === '.txt' || ext === '.md' || ext === '.markdown' || file.type.startsWith('text/')) {
      return await file.text();
    }
    if (ext === '.docx') {
      if (!window.mammoth) throw new Error('DOCX parser not loaded yet, try again in a moment');
      const buf = await file.arrayBuffer();
      const r = await window.mammoth.extractRawText({ arrayBuffer: buf });
      return (r.value || '').trim();
    }
    if (ext === '.pdf' || file.type === 'application/pdf') {
      const pdf = await loadPdf(file);
      return pdfText(pdf, 1, pdf.numPages);
    }
    if (ext === '.doc') {
      throw new Error('Old .doc files are not supported. Save as .docx, PDF, or paste the text.');
    }
    throw new Error(`Unsupported file type "${ext || file.type || 'unknown'}". Use .pdf, .docx, .txt, or .md.`);
  },
  async createExam(data) {
    try {
      const e = await api.post('/api/exams', data);
      state.exams.push(e);
      state.exams.sort((a, b) => a.examAt - b.examAt);
      state.modal = null;
      render();
    } catch (err) { toast(err.message, { type: 'error' }); }
  },
  async updateExam(id, data) {
    try {
      await api.put(`/api/exams/${id}`, data);
      // The server decides what a kind change drops (location, length, deck links), so read both again.
      await Promise.all([refreshExams(), refreshDecks()]);
      state.modal = null;
      render();
    } catch (err) { toast(err.message, { type: 'error' }); }
  },
  // Tick coursework off, or put it back. The server keeps the mark and shares it with Tidal.
  async setExamDone(id, done) {
    try {
      const updated = await api.post(`/api/exams/${id}/done`, { done });
      const i = state.exams.findIndex(e => e.id === id);
      if (i >= 0) state.exams[i] = updated;
      if (state.view === 'exams') render();
    } catch (err) { toast(err.message, { type: 'error' }); }
  },
  deleteExam(id) {
    const index = state.exams.findIndex(e => e.id === id);
    if (index < 0) return;
    const exam = state.exams[index];
    const linked = state.decks.filter(d => d.examId === id);
    deleteWithUndo({
      ids: [id],
      message: `Deleted “${exam.name}”.`,
      apply:  () => { state.exams.splice(index, 1); for (const d of linked) d.examId = null; if (state.activeDeck?.examId === id) state.activeDeck.examId = null; },
      revert: () => { state.exams.splice(index, 0, exam); for (const d of linked) d.examId = id; if (linked.some(d => d.id === state.activeDeck?.id)) state.activeDeck.examId = id; },
      commit: keepalive => api.del(`/api/exams/${id}`, undefined, { keepalive }),
    });
  },
  // fields: { name, description, examId, parentId, speechFront, speechBack }
  async createDeck(fields) {
    try {
      const deck = await api.post('/api/decks', fields);
      state.decks.unshift(deck);
      state.modal = null;
      go(paths.deck(deck.id));
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  async updateDeck(id, fields) {
    try {
      await api.put(`/api/decks/${id}`, fields);
      for (const d of [deckById(id), state.activeDeck?.id === id ? state.activeDeck : null]) if (d) Object.assign(d, fields);
      state.modal = null; render();
      refreshCounts(true);   // inherited exams and pacing may have changed
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  // Deletes a deck and every deck inside it, with undo.
  deleteDeck(id) {
    const deck = deckById(id);
    if (!deck) return;
    const gone = subtreeOf(deck);
    const goneIds = new Set(gone.map(d => d.id));
    const cards = gone.reduce((n, d) => n + d.cardCount, 0);
    if (goneIds.has(state.activeDeck?.id)) {
      state.activeDeck = null;
      state.view = 'home';
      history.replaceState(null, '', '#/');
    }
    deleteWithUndo({
      ids: [...goneIds],
      message: gone.length > 1
        ? `Deleted “${deck.name}”, ${plural(gone.length - 1, 'sub-deck')} and ${plural(cards, 'card')}.`
        : `Deleted “${deck.name}” and its ${plural(cards, 'card')}.`,
      apply:  () => { state.decks = state.decks.filter(d => !goneIds.has(d.id)); },
      revert: () => { state.decks = [...state.decks, ...gone].sort((a, b) => b.createdAt - a.createdAt); },
      commit: keepalive => api.del(`/api/decks/${id}`, undefined, { keepalive }),
    });
  },
  // note: { template, front, back, tags }
  async createNote(deckId, note) {
    const { cards } = await api.post(`/api/decks/${deckId}/notes`, note);
    if (state.activeDeck?.id === deckId) state.activeDeck.cards = (state.activeDeck.cards || []).concat(cards);
    refreshCounts();
    return cards;
  },
  async saveNote(noteId, note) {
    try {
      const { cards } = await api.put(`/api/notes/${noteId}`, note);
      replaceNoteCards(noteId, cards);
      state.modal = null; render();
      refreshCounts();
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  // Returns how many notes were added (a reverse or cloze note makes several cards).
  async bulkAddCards(deckId, cards) {
    const { created, notes } = await postCardsInBatches(deckId, cards);
    if (state.activeDeck?.id === deckId) {
      state.activeDeck.cards = (state.activeDeck.cards || []).concat(created);
    }
    refreshCounts();
    return notes;
  },
  // Delete cards (whole notes, from the card list) from the open deck, with undo.
  deleteCards(ids) {
    const deck = state.activeDeck;
    if (!deck?.cards || !ids.length) return;
    const gone = new Set(ids);
    const removed = deck.cards.map((c, i) => [c, i]).filter(([c]) => gone.has(c.id));
    const notes = new Set(removed.map(([c]) => c.noteId)).size;
    deleteWithUndo({
      ids,
      message: notes === 1 ? 'Card deleted.' : `${plural(notes, 'card')} deleted.`,
      apply:  () => { deck.cards = deck.cards.filter(c => !gone.has(c.id)); for (const [c] of removed) state.cardView?.selected.delete(c.noteId); },
      revert: () => { for (const [c, i] of removed) deck.cards.splice(i, 0, c); },
      commit: keepalive => api.post('/api/cards/delete', { ids }, { keepalive }),
    });
  },
  async suspendCards(ids, suspended) {
    try {
      await api.post('/api/cards/suspend', { ids, suspended });
      const set = new Set(ids);
      for (const c of state.activeDeck?.cards || []) if (set.has(c.id)) c.suspended = suspended;
      state.cardView?.selected.clear();
      render();
      toast(suspended ? `Suspended ${plural(ids.length, 'card')}. They’re left out of studying until you unsuspend them.` : `Unsuspended ${plural(ids.length, 'card')}.`);
      refreshCounts(true);
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  async buryCards(ids, buried) {
    try {
      const r = await api.post('/api/cards/bury', { ids, buried });
      const set = new Set(ids);
      for (const c of state.activeDeck?.cards || []) if (set.has(c.id)) c.buriedUntil = r.buriedUntil;
      state.cardView?.selected.clear();
      render();
      toast(buried ? `Buried ${plural(ids.length, 'card')} until tomorrow.` : `Unburied ${plural(ids.length, 'card')}.`);
      refreshCounts(true);
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  async moveCards(ids, toDeckId) {
    const target = state.decks.find(d => d.id === toDeckId);
    try {
      const r = await api.post('/api/cards/move', { ids, deckId: toDeckId });
      if (state.activeDeck?.cards) state.activeDeck.cards = state.activeDeck.cards.filter(c => !ids.includes(c.id));
      state.cardView.selected.clear();
      render();
      toast(`Moved ${plural(r.moved, 'card')} to “${target?.name}”.`);
      refreshCounts(true);
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  async resetCards(ids) {
    const ok = await ui.confirm({
      title: `Reset ${plural(ids.length, 'card')}?`,
      message: 'They become new cards again and will be scheduled from scratch. Your study history is kept.',
      confirmLabel: 'Reset progress', danger: true,
    });
    if (!ok) return;
    try {
      await api.post('/api/cards/reset', { ids });
      await reloadActiveDeckCards();
      state.cardView.selected.clear();
      render();
      toast(`Reset ${plural(ids.length, 'card')}.`);
      refreshCounts(true);
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  async importDeck(file) {
    try {
      const data = await parseImportFile(file);
      // One request, one transaction: a failed import never leaves an empty deck behind.
      const r = await api.post('/api/decks/import', data);
      state.decks.unshift(r.deck);
      refreshStats();
      toast(r.created < data.cards.length
        ? `Imported “${r.deck.name}”: ${r.created} of ${data.cards.length} cards (the rest had an empty side).`
        : `Imported “${r.deck.name}” with ${plural(r.created, 'card')}.`, { type: 'success' });
      go(paths.deck(r.deck.id));
    } catch (e) {
      toast(e.message === 'Invalid file' ? 'Could not import. Check the file is a deck exported from GetFlashed.' : e.message, { type: 'error' });
    }
  },
  // The steps of the Import dialog. Each keeps the dialog open, showing the error, if it fails.
  async importAnki(modal) {
    const d = modal.draft;
    const query = new URLSearchParams({ keepScheduling: d.keepScheduling === 'yes' ? '1' : '0', ...(d.parentId ? { parentId: d.parentId } : {}) });
    await runImport(modal, async () => {
      const r = await fetch(`/api/import/anki?${query}`, { method: 'POST', credentials: 'same-origin', body: modal.file,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Timezone': TZ } });
      const s = await r.json().catch(() => null);
      if (!r.ok) throw new Error(s?.error || (r.status === 413 ? 'That file is too large (at most 300 MB).' : `Import failed (${r.status})`));
      const skipped = s.skippedNotes ? ` ${plural(s.skippedNotes, 'note')} couldn’t be imported (an empty side, or too long).` : '';
      const pictures = s.images ? `, ${plural(s.images, 'picture')}` : '';
      toast(`Imported ${plural(s.cards, 'card')} in ${plural(s.decks, 'deck')}${pictures}${s.reviews ? ` and ${plural(s.reviews, 'past answer')}` : ''}.${skipped}`,
        { type: 'success', duration: 9000 });
      return s.rootDeckIds.length === 1 ? s.rootDeckIds[0] : d.parentId || null;
    });
  },
  async importCsv(modal) {
    const d = modal.draft;
    await runImport(modal, async () => {
      const { usable } = csvNotes(modal);
      const name = d.name.trim() || deckNameFrom(modal.file.name);
      const r = await api.post('/api/decks/import', { name, parentId: d.parentId || null, cards: usable });
      toast(`Imported “${r.deck.name}” with ${plural(r.created, 'card')}.`, { type: 'success' });
      return r.deck.id;
    });
  },
  async restoreBackup(modal) {
    if (modal.draft.confirm !== 'RESTORE') { document.querySelector('[data-key="modal-confirm"]')?.focus(); return; }
    await runImport(modal, async () => {
      const r = await api.post('/api/account/restore', { confirm: 'RESTORE', backup: modal.backup });
      toast(`Restored ${plural(r.decks, 'deck')}, ${plural(r.cards, 'card')} and ${plural(r.reviews, 'answer')}.`, { type: 'success', duration: 8000 });
      return null;
    });
  },
  async createSampleDeck() {
    try {
      const r = await api.post('/api/decks/import', SAMPLE_DECK);
      state.decks.unshift(r.deck);
      refreshStats();
      go(paths.deck(r.deck.id));
    } catch (e) { toast(e.message, { type: 'error' }); }
  },
  // Scheduled study for one deck (deckId) or all decks (null). If nothing is due, offer practice.
  async startStudy(deckId) {
    let q;
    try { q = await api.get(deckId ? `/api/decks/${deckId}/study` : '/api/study'); }
    catch (e) { toast(e.message, { type: 'error' }); return; }
    const hidden = hiddenIds();
    const cards = q.cards.filter(c => !hidden.has(c.id) && !hidden.has(c.deckId));
    if (!cards.length) {
      openModal({ type: 'nothing-due', deckId, nextDue: q.nextDue });
      return;
    }
    // Learning cards in due order, then today's reviews shuffled, then new cards in the order they were added.
    const learning = cards.filter(Scheduler.isLearning).sort((a, b) => a.due - b.due);
    const reviews  = shuffle(cards.filter(c => c.state === 'review'));
    const fresh    = cards.filter(c => c.state === 'new');
    const ordered = [...learning, ...reviews, ...fresh];
    // The reviews are shuffled afresh each time, but the home page's hero promised a card: "Study all decks" opens on it.
    const promised = deckId ? -1 : ordered.findIndex(c => c.id === state.homeStudy?.cardId);
    if (promised > 0) ordered.unshift(...ordered.splice(promised, 1));
    beginSession({ deckId, cards: ordered, practice: false, truncated: q.truncated });
  },
  // Practice (cram, reverse, retry missed): answers are logged but the schedule is left alone.
  async practice(deckId, { reverse = false, cards = null } = {}) {
    let pool = cards;
    if (!pool) {
      // The whole deck, including the decks inside it.
      const own = state.activeDeck?.id === deckId && state.activeDeck.cards && !childDecks(deckId).length;
      try { pool = own ? state.activeDeck.cards : await api.get(`/api/decks/${deckId}/cards?subdecks=1`); }
      catch (e) { toast(e.message, { type: 'error' }); return; }
      pool = pool.filter(c => !c.suspended);
    }
    if (!pool.length) return;
    state.modal = null;
    beginSession({ deckId, cards: shuffle(pool), practice: true, reverse });
  },
  // Practice the exam's weakest cards, least likely to be remembered on the day first.
  async examPrep(examId) {
    let r;
    try { r = await api.get(`/api/exams/${examId}/prep`); }
    catch (e) { toast(e.message, { type: 'error' }); return; }
    const hidden = hiddenIds();
    const cards = r.cards.filter(c => !hidden.has(c.id) && !hidden.has(c.deckId));
    if (!cards.length) {
      toast(r.unstudied
        ? `Nothing to revise yet: you haven’t studied any of the ${plural(r.unstudied, 'card')} for “${r.exam.name}”.`
        : `No decks are linked to “${r.exam.name}”. Link one from its Edit dialog.`);
      return;
    }
    const decks = new Set(cards.map(c => c.deckId));
    beginSession({ deckId: decks.size === 1 ? [...decks][0] : null, cards, practice: true, label: 'Exam prep' });
  },
  flipCard() {
    const s = state.study;
    if (!s?.current) return;
    if (s.mode === 'choice' && s.chosen == null) return;   // a quiz reveals the answer once you choose
    s.isFlipped = !s.isFlipped;
    const inner = document.querySelector('.card-flip-inner');
    const acts  = document.querySelector('.rating-buttons');
    const hint  = document.querySelector('.card-hint');
    const box   = document.querySelector('.card-flip-container');
    if (inner) inner.classList.toggle('flipped', s.isFlipped);
    if (acts)  acts.classList.toggle('hidden', !s.isFlipped);
    if (hint)  hint.style.opacity = s.isFlipped ? '0' : '1';
    if (box)   box.setAttribute('aria-label', s.isFlipped ? 'Answer shown. Click to see the question' : 'Show the answer');
    document.querySelectorAll('.rating-btn').forEach(b => { b.tabIndex = s.isFlipped ? 0 : -1; });
    document.getElementById('study-extras')?.replaceWith(studyExtras(s));
    if (s.typing && s.isFlipped) {
      // Suggest the grade the typed answer earned.
      const expected = plainText(Notes.faces(s.current, { reverse: s.reverse }).expected);
      const right = s.typed.trim() && normalizeAnswer(s.typed) === normalizeAnswer(expected);
      document.querySelector(`.rating-${right ? 3 : 1}`)?.classList.add('suggested');
    }
    if (document.activeElement?.matches?.('.typed-answer, body')) document.querySelector('[data-key="study-card"]')?.focus({ preventScroll: true });
    if (s.isFlipped) autoRead(s, 'answer');
  },
  // Quiz: pick option i; the card turns to show the answer.
  choose(i) {
    const s = state.study;
    if (s?.mode !== 'choice' || s.chosen != null || !s.options?.[i]) return;
    s.chosen = i;
    A.flipCard();
    document.querySelector('[data-key="quiz-next"]')?.focus();
  },
  nextQuestion() {
    const s = state.study;
    if (s?.mode !== 'choice' || s.chosen == null) return;
    A.rateCard(s.options[s.chosen].correct ? 3 : 1);
  },
  async explain() {
    const s = state.study;
    const card = s?.current;
    if (!card || !s.isFlipped || s.explaining || s.explanations.has(card.id)) return;
    s.explaining = true;
    document.getElementById('study-extras')?.replaceWith(studyExtras(s));
    try { s.explanations.set(card.id, (await api.post(`/api/cards/${card.id}/explain`)).explanation); }
    catch (e) {
      toast(e.message, { type: 'error', ...(e.message === NO_AI_KEY && state.tidalUrl ? { action: { label: 'Tidal settings', run: () => window.open(tidalSettingsHref(), '_blank', 'noopener') } } : {}) });
    }
    s.explaining = false;
    if (state.study === s && s.current === card) document.getElementById('study-extras')?.replaceWith(studyExtras(s));
  },
  // A multiple-choice quiz, as practice: over a deck (and its sub-decks), or with no deck (the
  // home's Quiz me) a short round from all of them, each question's options from every deck.
  async quiz(deckId) {
    let pool;
    try { pool = (deckId ? await api.get(`/api/decks/${deckId}/cards?subdecks=1`) : await allCards()).filter(c => !c.suspended); }
    catch (e) { toast(e.message, { type: 'error' }); return; }
    if (new Set(pool.map(c => normalizeAnswer(plainText(choiceText(c))))).size < 4) {
      toast('A quiz needs at least 4 cards with different answers.');
      return;
    }
    const cards = shuffle(pool);
    beginSession({ deckId, cards: deckId ? cards : onePerNote(cards).slice(0, QUIZ_ME_LENGTH), practice: true, label: 'Quiz', mode: 'choice', pool });
  },
  toggleTyping() {
    const s = state.study;
    if (!s || s.mode === 'choice') return;
    s.typing = !s.typing;
    prefs.set('typeAnswers', s.typing);
    render();
    if (s.typing && !s.isFlipped) document.querySelector('[data-key="typed-answer"]')?.focus();
  },
  toggleReadAloud() {
    const on = !prefs.get('readAloud', false);
    prefs.set('readAloud', on);
    if (!on) speech?.cancel();
    render();
    if (on) readAloud(state.study, state.study?.isFlipped ? 'answer' : 'question');
  },
  rateCard(rating) {
    const s = state.study;
    if (!s?.current || !s.isFlipped) return;
    const card = s.current;
    const answeredAt = Date.now();
    const clientId = newId();
    s.history.push({ clientId, card, before: { ...card }, queue: s.queue.slice(), done: s.done,
      answers: s.answers, ratings: { ...s.ratings }, missed: new Map(s.missed) });
    s.answers++;
    s.ratings[rating]++;
    if (rating === 1) s.missed.set(card.id, card);

    let comesBack = false;
    if (s.practice) {
      // Practice: a missed card comes back a few cards later.
      if (rating === 1) { s.queue.splice(Math.min(s.queue.length, 2 + Math.floor(Math.random() * 4)), 0, card); comesBack = true; }
    } else {
      // Same scheduler as the server, so learning cards come back at the right time even offline.
      const { kind, ...next } = Scheduler.schedule(card, rating, answeredAt, scheduleOptions(card));
      Object.assign(card, next, { lastReview: answeredAt });
      if (Scheduler.isLearning(card)) { s.queue.push(card); comesBack = true; }
    }
    if (!comesBack) s.done++;
    const answer = { cardId: card.id, rating, practice: s.practice, clientId, durationMs: Math.max(0, answeredAt - s.shownAt) };
    // The demo keeps its answers in the page: nothing to save offline or send.
    if (state.demo) api.post(`/api/cards/${card.id}/review`, answer).catch(() => {});
    else reviewSync.enqueue(answer);

    s.current = pickNext(s, card);
    s.shownAt = Date.now();
    Object.assign(s, { isFlipped: false, typed: '', chosen: null });
    speech?.cancel();
    if (s.current) render();
    else finishSession();
  },
  // Take back the most recent answer: the card returns, flipped, ready to be graded again.
  async undoAnswer() {
    const s = state.study;
    const last = s?.history[s.history.length - 1];
    if (!last || s.undoing) return;
    s.undoing = true;
    try {
      if (!reviewSync.remove(last.clientId)) {
        await reviewSync.flush(5000);   // it may be on its way to the server right now
        await api.post(`/api/reviews/${last.clientId}/undo`);
      }
    } catch (e) {
      s.undoing = false;
      toast(`Couldn't undo: ${e.message}`, { type: 'error' });
      return;
    }
    s.undoing = false;
    s.history.pop();
    for (const k of Object.keys(last.card)) if (!(k in last.before)) delete last.card[k];
    Object.assign(last.card, last.before);
    Object.assign(s, { queue: last.queue, done: last.done, answers: last.answers, ratings: last.ratings, missed: last.missed });
    s.current = last.card;
    s.shownAt = Date.now();
    s.isFlipped = s.mode !== 'choice';   // a quiz question is simply asked again
    s.chosen = null;
    if (s.finished) { s.finished = false; s.saved = undefined; }
    state.view = 'study';
    render();
  },
  editCurrentCard() {
    const card = state.study?.current;
    if (card) openNoteEditor(card.deckId, card);
  },
};

// Signed out, these belong to an account (AI, import, settings, editing, exams, deleting): the demo shows the sign-in
// prompt instead of running them. What is left in A (studying, grading, undo, flipping) works on the demo.
for (const name of ['openSettings', 'saveReminders', 'testReminder', 'saveNewPerDay', 'saveRetention', 'optimize',
  'resetOptimization', 'signOutOthers', 'deleteMyData', 'generateCards', 'extractFileText', 'createExam', 'updateExam', 'setExamDone', 'deleteExam',
  'createDeck', 'updateDeck', 'deleteDeck', 'createNote', 'saveNote', 'bulkAddCards', 'deleteCards', 'suspendCards', 'buryCards',
  'moveCards', 'resetCards', 'importDeck', 'importAnki', 'importCsv', 'restoreBackup', 'createSampleDeck', 'examPrep', 'explain', 'editCurrentCard']) {
  const real = A[name];
  A[name] = function (...args) { return state.demo ? signInNeeded() : real.apply(this, args); };
}

// After a note is saved: its cards in the open deck are replaced (a cloze may have been
// added or removed), and any in the study session get the new text.
function replaceNoteCards(noteId, cards) {
  const deck = state.activeDeck;
  if (deck?.cards) {
    const at = deck.cards.findIndex(c => c.noteId === noteId);
    const rest = deck.cards.filter(c => c.noteId !== noteId);
    const mine = cards.filter(c => c.deckId === deck.id);
    rest.splice(at < 0 ? rest.length : at, 0, ...mine);
    deck.cards = rest;
  }
  const byId = new Map(cards.map(c => [c.id, c]));
  for (const c of [state.study?.current, ...(state.study?.queue || [])]) {
    const fresh = c && byId.get(c.id);
    if (fresh) Object.assign(c, { front: fresh.front, back: fresh.back, template: fresh.template, tags: fresh.tags });
  }
}

// The note editor, for a new note in `deckId` or for the note of `card`. New notes start
// with the card type and tags used last.
function openNoteEditor(deckId, card = null) {
  const last = state.lastNote || { template: 'basic', tags: '' };
  openModal({ type: 'card', deckId, editId: card?.noteId ?? null, editCard: card },
    { front: card?.front ?? '', back: card?.back ?? '', template: card?.template ?? last.template, tags: card ? (card.tags || []).join(' ') : last.tags });
}

// ── Images in cards ────────────────────────────────────────────────────────
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
// Uploads an image file and returns its URL. The server checks the type and size again.
async function uploadImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) throw new Error(`“${file.name || 'That file'}” isn’t a PNG, JPEG, GIF or WebP image.`);
  if (file.size > 5 * 1024 * 1024) throw new Error(`“${file.name || 'That image'}” is ${(file.size / 1048576).toFixed(1)} MB; images can be at most 5 MB.`);
  const r = await fetch('/api/media', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': file.type, 'X-Timezone': TZ }, body: file });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error || `Couldn’t add the image (${r.status})`);
  return data.url;
}
// Uploads images and inserts them as Markdown at the caret of a note editor field. The dialog
// may have been redrawn while they uploaded, so the field is looked up again afterwards.
async function addImages(files, modal, key) {
  for (const file of files) {
    let url;
    try { url = await uploadImage(file); } catch (e) { toast(e.message, { type: 'error' }); continue; }
    if (state.modal !== modal) return;
    const el = document.querySelector(`[data-key="modal-${key}"]`);
    const text = `![](${url})`;
    const value = modal.draft[key] ?? '';
    const at = el && document.activeElement === el ? el.selectionStart : value.length;
    const end = el && document.activeElement === el ? el.selectionEnd : at;
    modal.draft[key] = value.slice(0, at) + text + value.slice(end);
    if (el) {
      el.value = modal.draft[key];
      el.setSelectionRange(at + text.length, at + text.length);
      el.dispatchEvent(new Event('input'));
    }
  }
}
// Lets a note editor field take pasted or dropped images.
function acceptImages(el, modal, key) {
  const images = list => [...(list || [])].filter(f => f.type.startsWith('image/'));
  el.addEventListener('focus', () => { modal.imageField = key; });
  el.addEventListener('paste', e => {
    const files = images(e.clipboardData?.files);
    if (files.length) { e.preventDefault(); addImages(files, modal, key); }
  });
  el.addEventListener('dragover', e => { if ([...(e.dataTransfer?.items || [])].some(i => i.kind === 'file')) e.preventDefault(); });
  el.addEventListener('drop', e => {
    const files = images(e.dataTransfer?.files);
    if (files.length) { e.preventDefault(); el.focus(); addImages(files, modal, key); }
  });
  return el;
}

// Wraps the selected text of the note's front in the next cloze, {{cN::…}} (the same number
// as the last cloze with `same`), and switches the note to a cloze note.
function wrapCloze(el, modal, same = false) {
  const text = el.value, start = el.selectionStart, end = el.selectionEnd;
  const used = Notes.clozeNumbers(text);
  const n = same && used.length ? Math.max(...used) : Math.max(0, ...used) + 1;
  const inner = text.slice(start, end) || '…';
  const open = `{{c${n}::`;
  el.value = text.slice(0, start) + open + inner + '}}' + text.slice(end);
  modal.draft.front = el.value;
  el.focus();
  el.setSelectionRange(start + open.length, start + open.length + inner.length);
  if (modal.draft.template !== 'cloze') modal.draft.template = 'cloze';
  render();
}

// PDF.js is loaded on first use (it's large). isEvalSupported: false stops it compiling font
// code from the file, so a crafted PDF can't run script in the page.
async function loadPdf(file) {
  const pdfjsLib = await import('/vendor/pdfjs/pdf.min.mjs');
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
  return pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
}
// The text of pages from–to (1-based, inclusive).
async function pdfText(pdf, from, to) {
  const out = [];
  for (let i = from; i <= to; i++) {
    const page = await pdf.getPage(i);
    out.push((await page.getTextContent()).items.map(it => it.str).join(' '));
  }
  return out.join('\n\n').trim();
}

// Generated cards that look like ones already in the deck (or earlier in the same batch)
// are flagged and unticked: the same words in the front (80% overlap), or the same card the
// other way round.
function flagDuplicates(cards, existing) {
  const words = s => new Set(normalizeAnswer(noteText(s)).split(' ').filter(w => w.length > 1));
  const alike = (x, y) => {
    if (!x.size || !y.size) return false;
    let shared = 0;
    for (const w of x) if (y.has(w)) shared++;
    return shared / (x.size + y.size - shared) >= 0.8;
  };
  const seen = existing.map(c => ({ front: words(c.front), back: words(c.back), text: c.front, inDeck: true }));
  return cards.map(c => {
    const front = words(c.front), back = words(c.back);
    const dup = seen.find(e => alike(e.front, front) || (alike(e.front, back) && alike(e.back, front)));
    seen.push({ front, back, text: c.front, inDeck: false });
    return { ...c, keep: !dup, duplicateOf: dup ? { text: dup.text, inDeck: dup.inDeck } : null };
  });
}

// The server accepts at most 2000 cards per request; send big imports in chunks.
async function postCardsInBatches(deckId, cards, batchSize = 500) {
  const created = [];
  let notes = 0;
  for (let i = 0; i < cards.length; i += batchSize) {
    const r = await api.post(`/api/decks/${deckId}/cards/bulk`, { cards: cards.slice(i, i + batchSize) });
    created.push(...(r.created || []));
    notes += r.notes ?? 0;
  }
  return { created, notes };
}

// Back to the front page: this device's session is over (signed out, or ended elsewhere). Answers still waiting stay
// saved for their account.
function signedOut({ expired = false } = {}) {
  authEpoch++;
  statsRequest++;
  clearTimeout(searchDebounce);
  for (const pending of pendingDeletes.values()) clearTimeout(pending.timer);
  pendingDeletes.clear();
  reviewSync.unload();
  waiter?.stop();
  Object.assign(state, { user: null, waiting: null, decks: [], stats: null, homeStudy: null, exams: [], activeDeck: null, study: null, view: 'loading',
    signinMessage: expired ? 'You’ve been signed out. Sign in again to carry on.' : null, overlay: null, settings: null, modal: null, menuOpen: false, statsDetail: null, statsError: null,
    cardView: null, focusCardId: null, searchQuery: '', searchResults: { decks: [], cards: [] }, searchLoading: false });
  history.replaceState(null, '', '#/');
  startDemo();
}

// ── Study sessions ─────────────────────────────────────────────────────────
const LEARN_AHEAD = Scheduler.CONFIG.learnAheadMinutes * 60000;

// The exam a deck is studying for (its own or a parent's), if it's still ahead.
function upcomingExamFor(deckId) {
  const exam = examOf(deckById(deckId));
  return exam && exam.examAt > Date.now() ? exam : null;
}

// Same options the server schedules with: the learner's FSRS parameters and target recall,
// and no review later than the day before the deck's exam.
function scheduleOptions(card) {
  const exam = upcomingExamFor(card.deckId);
  return {
    tz: TZ,
    params: state.settings?.fsrsParams || null,
    retention: state.settings?.desiredRetention ?? Scheduler.CONFIG.defaultRetention,
    dueBy: exam ? Scheduler.addStudyDays(exam.examAt, -1, TZ) : null,
  };
}

// mode: 'flip' (reveal the answer, then grade it) or 'choice' (a multiple-choice quiz, as
// practice, with distractors drawn from `pool`).
function beginSession({ deckId, cards, practice, reverse = false, truncated = false, label = null, mode = 'flip', pool = null }) {
  cards = onePerNote(cards);
  state.study = {
    deckId, practice, reverse, truncated, label, mode, pool: pool ?? cards,
    typing:    mode === 'flip' && prefs.get('typeAnswers', false),   // type the answer before revealing it
    typed:     '',
    chosen:    null,                    // the option picked in a quiz
    explanations: new Map(),            // card id → "Explain this answer" text
    queue:     cards.map(c => ({ ...c })),
    current:   null,
    isFlipped: false,
    total:     new Set(cards.map(c => c.id)).size,
    done:      0,                       // cards finished for this session (not coming back)
    answers:   0,
    ratings:   { 1: 0, 2: 0, 3: 0, 4: 0 },
    missed:    new Map(),               // cards answered Again at least once
    history:   [],                      // one entry per answer, for undo
    startedAt: Date.now(),
    finished:  false,
  };
  state.study.current = pickNext(state.study);
  state.study.shownAt = Date.now();
  state.view = 'study';
  window.scrollTo(0, 0);   // a session starts at the top, not wherever the deck list was scrolled to
  const path = paths.study(deckId);
  if (location.hash === '#' + path) render();
  else location.hash = path;
  tidalAutoStart(deckId, practice ? 'Practice' : null);
}

// Learning cards as soon as they're due; otherwise the next review or new card; if only
// learning cards are left, show one early if it's due within the learn-ahead window.
function pickNext(s, last = null) {
  if (!s.queue.length) return null;
  const take = i => s.queue.splice(i, 1)[0];
  if (s.practice) return take(0);
  const t = Date.now();
  const earliest = pred => {
    let best = -1;
    s.queue.forEach((c, i) => { if (pred(c) && (best < 0 || c.due < s.queue[best].due)) best = i; });
    return best;
  };
  let i = earliest(c => Scheduler.isLearning(c) && c.due <= t);
  if (i < 0) i = s.queue.findIndex(c => !Scheduler.isLearning(c));
  if (i < 0) i = earliest(c => c.due - t <= LEARN_AHEAD && c !== last);
  if (i < 0) i = earliest(c => c.due - t <= LEARN_AHEAD);
  return i < 0 ? null : take(i);
}

async function finishSession() {
  const s = state.study;
  s.finished = true;
  s.current = null;
  state.view = 'results';
  render();
  document.querySelector('.results-actions .btn')?.focus();
  s.saved = await reviewSync.flush();
  await Promise.all([refreshStats(), refreshDecks(), state.activeDeck ? reloadActiveDeckCards() : null]);
  if (state.view === 'results' && state.study === s) render();
}

// ── Study modes ────────────────────────────────────────────────────────────
// Typing the answer (any session), a multiple-choice quiz (practice), reading cards aloud
// and "Explain this answer". Preferences are this browser's own.
// The demo writes nothing to the browser: its choices live in the page until it is reloaded.
const prefs = {
  demo: new Map(),
  get(key, fallback) {
    if (state.demo && this.demo.has(key)) return this.demo.get(key);
    try { const v = localStorage.getItem(`gf.${key}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    if (state.demo) { this.demo.set(key, value); return; }
    try { localStorage.setItem(`gf.${key}`, JSON.stringify(value)); } catch {}
  },
};

// What a card side says, as plain text: for checking typed answers and reading aloud.
function plainText(md) {
  if (!md) return '';
  const div = document.createElement('div');
  renderRich(div, md);
  div.querySelectorAll('.katex-mathml').forEach(el => el.remove());   // KaTeX renders maths twice; keep the visible copy
  return (div.textContent || '').replace(/\s+/g, ' ').trim();
}
// Answers compared ignoring case, accents, punctuation and spacing.
const normalizeAnswer = s => foldText(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// What was typed against the expected answer, letter by letter (longest common subsequence,
// ignoring case and accents): [{ text, kind: 'same' | 'extra' | 'missing' }].
function answerDiff(typed, expected) {
  const a = [...typed.slice(0, 300)], b = [...expected.slice(0, 300)];
  const same = (x, y) => foldText(x) === foldText(y);
  const n = a.length, m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lcs[i][j] = same(a[i], b[j]) ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out = [];
  const push = (text, kind) => { const last = out[out.length - 1]; if (last?.kind === kind) last.text += text; else out.push({ text, kind }); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (same(a[i], b[j])) { push(b[j], 'same'); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) push(a[i++], 'extra');
    else push(b[j++], 'missing');
  }
  while (i < n) push(a[i++], 'extra');
  while (j < m) push(b[j++], 'missing');
  return out;
}

// Quiz me on the home page asks this many questions, picked at random from all the decks.
const QUIZ_ME_LENGTH = 20;
// Every card of every deck, for Quiz me: each deck's own cards, so none comes twice, less any
// waiting to be deleted (a deck waiting to be deleted is already gone from state.decks).
async function allCards() {
  const hidden = hiddenIds();
  const lists = await Promise.all(state.decks.map(d => api.get(`/api/decks/${d.id}/cards`)));
  return lists.flat().filter(c => !hidden.has(c.id));
}
// The answer a quiz shows for a card: a cloze's hidden words, otherwise the answer side.
const choiceText = c => c.template === 'cloze' ? Notes.faces(c).expected : Notes.faces(c).answer;
// Four options for the current quiz card: its answer and three others from the pool (cards of
// the same type first; in Quiz me, which has every deck, cards of the card's own deck before
// those), each a different answer. Fixed once made, so re-rendering keeps them.
function quizOptions(s) {
  const card = s.current;
  if (s.optionsFor === card.id) return s.options;
  s.answerKeys ??= new Map();
  const key = c => {
    if (!s.answerKeys.has(c.id)) s.answerKeys.set(c.id, normalizeAnswer(plainText(choiceText(c))));
    return s.answerKeys.get(c.id);
  };
  const seen = new Set([key(card)]);
  const rank = c => (s.deckId == null && c.deckId !== card.deckId ? 2 : 0) + (c.template === card.template ? 0 : 1);
  const others = shuffle(s.pool.filter(c => c.id !== card.id && !c.suspended))
    .sort((a, b) => rank(a) - rank(b))
    .filter(c => { const k = key(c); if (!k || seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 3);
  s.optionsFor = card.id;
  s.options = shuffle([{ md: choiceText(card), correct: true }, ...others.map(c => ({ md: choiceText(c), correct: false }))]);
  return s.options;
}

// Reading aloud, with the browser's speech synthesis.
const speech = typeof speechSynthesis !== 'undefined' ? speechSynthesis : null;
const COMMON_LANGUAGES = ['ar-SA', 'de-DE', 'en-GB', 'en-US', 'es-ES', 'fr-FR', 'hi-IN', 'it-IT', 'ja-JP', 'ko-KR', 'nl-NL', 'pl-PL', 'pt-BR', 'pt-PT', 'ru-RU', 'sv-SE', 'tr-TR', 'zh-CN'];
// Languages to offer: this browser's voices and common ones (the deck may be studied on
// another device with other voices).
function speechLanguages() {
  const voices = (speech?.getVoices() ?? []).map(v => v.lang.replace('_', '-')).filter(Boolean);
  return [...new Set([...voices, ...COMMON_LANGUAGES])].sort();
}
const languageName = tag => {
  try { return `${new Intl.DisplayNames(undefined, { type: 'language' }).of(tag)} (${tag})`; } catch { return tag; }
};
speech?.addEventListener?.('voiceschanged', () => { if (state.modal?.type === 'deck') render(); });
function speak(text, lang) {
  if (!speech) { toast('This browser can’t read aloud.', { type: 'error' }); return; }
  speech.cancel();
  if (!text) return;
  const u = new SpeechSynthesisUtterance(text);
  if (lang) {
    u.lang = lang;
    const voices = speech.getVoices();
    u.voice = voices.find(v => v.lang === lang) || voices.find(v => v.lang.split('-')[0] === lang.split('-')[0]) || null;
  }
  speech.speak(u);
}
// A deck's read-aloud language for a side of its notes; sub-decks use their parent's.
function deckSpeech(deckId, side) {
  const key = side === 'back' ? 'speechBack' : 'speechFront';
  for (let d = deckById(deckId), n = 0; d && n < 100; d = deckById(d.parentId), n++) if (d[key]) return d[key];
  return '';
}
// Reads the current card's question or answer, in the language of the note side it shows.
function readAloud(s, which) {
  const card = s?.current;
  if (!card) return;
  const faces = Notes.faces(card, { reverse: s.reverse });
  const cloze = card.template === 'cloze';
  const swapped = !cloze && ((card.template === 'reverse' && card.ord === 1) !== !!s.reverse);
  const side = cloze || ((which === 'question') !== swapped) ? 'front' : 'back';
  speak(plainText(which === 'question' ? faces.question : faces.answer).replace(/\[…\]/g, '…'), deckSpeech(card.deckId, side));
  s.spoken = `${card.id}:${which}`;
}
const autoRead = (s, which) => { if (prefs.get('readAloud', false) && speech && s?.spoken !== `${s.current?.id}:${which}`) readAloud(s, which); };

// The area under the card: the typed answer (or how it compares), the quiz options, and the
// explanation. Rebuilt in place when the card flips, so the flip still animates.
function studyExtras(s) {
  const card = s.current;
  const box = h('div', { id: 'study-extras', cls: 'study-extras' });
  if (s.mode === 'choice') {
    const options = quizOptions(s);
    const grid = h('div', { cls: 'quiz-options', role: 'group', 'aria-label': 'Choose the answer' });
    options.forEach((o, i) => {
      const picked = s.chosen === i;
      const cls = s.chosen == null ? '' : o.correct ? ' right' : picked ? ' wrong' : ' dim';
      grid.appendChild(h('button', { cls: `quiz-option${cls}`, disabled: s.chosen != null, 'data-key': `quiz-${i}`,
        onclick: () => A.choose(i) },
        h('span', { cls: 'quiz-key', 'aria-hidden': 'true' }, String(i + 1)), renderRich(h('span', { cls: 'quiz-text' }), o.md)));
    });
    box.appendChild(grid);
    if (s.chosen != null) {
      const right = options[s.chosen].correct;
      box.appendChild(h('div', { cls: `quiz-result ${right ? 'right' : 'wrong'}`, role: 'status' },
        h('strong', {}, right ? 'Right.' : 'Not this time.'),
        h('button', { cls: 'btn btn-primary', 'data-key': 'quiz-next', onclick: () => A.nextQuestion() }, 'Next', h('kbd', {}, '↵'))));
    }
  } else if (s.typing && !s.isFlipped) {
    const input = h('input', { cls: 'form-input typed-answer', type: 'text', 'data-key': 'typed-answer', value: s.typed,
      placeholder: 'Type the answer, then press Enter', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Your answer' });
    input.addEventListener('input', () => { s.typed = input.value; });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); A.flipCard(); } });
    box.appendChild(input);
  } else if (s.typing && s.isFlipped) {
    const expected = plainText(Notes.faces(card, { reverse: s.reverse }).expected);
    const typed = s.typed.trim();
    const right = typed && normalizeAnswer(typed) === normalizeAnswer(expected);
    box.appendChild(h('div', { cls: `typed-result ${right ? 'right' : 'wrong'}`, role: 'status' },
      h('div', { cls: 'typed-verdict' }, !typed ? 'You didn’t type an answer.' : right ? 'Correct.' : 'Not quite. Here’s how your answer compares:'),
      typed && !right ? h('div', { cls: 'typed-diff' }, ...answerDiff(typed, expected).map(p => h('span', { cls: `diff-${p.kind}` }, p.text))) : null,
      typed && !right ? h('div', { cls: 'typed-legend' }, h('span', { cls: 'diff-extra' }, 'extra'), ' ', h('span', { cls: 'diff-missing' }, 'missing')) : null,
    ));
  }
  if (s.isFlipped) {
    const explanation = s.explanations.get(card.id);
    if (explanation) box.appendChild(renderRich(h('div', { cls: 'explanation', role: 'region', 'aria-label': 'Explanation' }), explanation));
    else box.appendChild(h('button', { cls: 'btn btn-ghost btn-sm explain-btn', disabled: s.explaining, 'data-key': 'study-explain',
      title: 'Ask the AI why this is the answer (X)', onclick: () => A.explain() },
      h('span', { html: I.sparkles }), s.explaining ? 'Explaining…' : 'Explain this answer'));
  }
  return box;
}

// ── Loading data ───────────────────────────────────────────────────────────
async function loadHome() {
  state.view = 'loading';
  render();
  try {
    reviewSync.load(state.user.id);   // send any answers saved while offline last time
    const [decks, stats, exams, settings, homeStudy] = await Promise.all([
      api.get('/api/decks'), api.get('/api/stats'), api.get('/api/exams'),
      api.get('/api/settings').catch(() => ({ newPerDay: 20 })), loadHomeStudy(),
    ]);
    Object.assign(state, { decks, stats, exams, settings, homeStudy });
    state.view = 'home';
    await route();
  } catch (e) {
    if (e.status === 401) { if (state.user) signedOut({ expired: true }); return; }
    state.view = 'error';
    state.loadError = e.message;
    render();
  }
}
// Entries made in Tidal reach the server by sync, so the page asks again when it is opened.
async function refreshExams(redraw = false) {
  try {
    const hidden = hiddenIds();
    const exams = (await api.get('/api/exams')).filter(e => !hidden.has(e.id));
    exams.sort((a, b) => a.examAt - b.examAt);
    // Redrawing under an open dialog would lose what is being typed.
    const changed = JSON.stringify(exams) !== JSON.stringify(state.exams);
    state.exams = exams;
    // The dialog of an entry that has gone closes (see viewModal), so it can't be saved back.
    const gone = state.modal?.type === 'exam' && state.modal.editId && !exams.some(e => e.id === state.modal.editId);
    if (redraw && changed && state.view === 'exams' && (!state.modal || gone)) render();
  } catch {}
}
async function refreshStats() {
  try { state.stats = await api.get('/api/stats'); } catch {}
}
async function refreshDecks() {
  try {
    const hidden = hiddenIds();
    const decks = (await api.get('/api/decks')).filter(d => !hidden.has(d.id));
    // Preserve order/identity, just update fields
    const map = Object.fromEntries(decks.map(d => [d.id, d]));
    state.decks = state.decks.map(d => map[d.id] || d).filter(d => map[d.id]);
    for (const d of decks) if (!state.decks.find(x => x.id === d.id)) state.decks.push(d);
    if (state.activeDeck && map[state.activeDeck.id]) {
      const { cards } = state.activeDeck;
      state.activeDeck = { ...map[state.activeDeck.id], cards };
    }
  } catch {}
}
// refreshDecks() replaces state.activeDeck while this waits, so the cards go on whichever
// object is current when they arrive.
async function reloadActiveDeckCards() {
  const deckId = state.activeDeck?.id;
  if (!deckId) return;
  try {
    const hidden = hiddenIds();
    const cards = (await api.get(`/api/decks/${deckId}/cards`)).filter(c => !hidden.has(c.id));
    if (state.activeDeck?.id === deckId) state.activeDeck.cards = cards;
  } catch (e) {
    if (state.activeDeck?.id === deckId && state.activeDeck.cards === null) state.activeDeck.cards = [];
    toast(`Couldn't load cards: ${e.message}`, { type: 'error' });
  }
}
// Counts change after adding, moving or deleting cards. Fetch them quietly; they show
// on the next render, or straight away with `andRender`.
async function refreshCounts(andRender = false) {
  await Promise.all([refreshDecks(), refreshStats()]);
  if (andRender) render();
}

// ── Search ─────────────────────────────────────────────────────────────────
let searchSeq = 0;
async function runSearch(q) {
  state.searchQuery = q;
  const seq = ++searchSeq;
  if (!q.trim()) {
    state.searchResults = { decks: [], cards: [] };
    state.searchIndex = 0;
    state.searchLoading = false;
    renderSearchResults();
    return;
  }
  state.searchLoading = true;
  try {
    const r = await api.get('/api/search?q=' + encodeURIComponent(q));
    if (seq !== searchSeq) return;   // a newer search has started; ignore this answer
    const hidden = hiddenIds();
    state.searchResults = { decks: r.decks.filter(d => !hidden.has(d.id)), cards: r.cards.filter(c => !hidden.has(c.id) && !hidden.has(c.deckId)) };
    state.searchIndex = 0;
  } catch {}
  if (seq === searchSeq) { state.searchLoading = false; renderSearchResults(); }
}
function searchItems() {
  return [
    ...state.searchResults.decks.map(d => ({ type: 'deck', deck: d })),
    ...state.searchResults.cards.map(c => ({ type: 'card', card: c })),
  ];
}
function selectSearchResult(item) {
  state.overlay = null;
  if (item.type === 'card') state.focusCardId = item.card.noteId ?? item.card.id;   // card list rows are notes
  go(paths.deck(item.type === 'deck' ? item.deck.id : item.card.deckId));
}
function renderSearchResults() {
  const box = document.getElementById('search-results');
  if (!box) return;
  box.innerHTML = '';
  const items = searchItems();
  const input = document.getElementById('search-input');
  if (!state.searchQuery.trim()) {
    box.appendChild(h('div', { cls: 'search-empty' }, 'Start typing to search decks and cards'));
    return;
  }
  if (state.searchLoading && items.length === 0) {
    box.appendChild(h('div', { cls: 'search-empty' }, 'Searching…'));
    return;
  }
  if (items.length === 0) {
    box.appendChild(h('div', { cls: 'search-empty' }, 'No results'));
    return;
  }
  const option = (idx, onclick, title, sub) => h('button', {
    cls: `search-result${idx === state.searchIndex ? ' active' : ''}`,
    id: `search-opt-${idx}`, role: 'option', 'aria-selected': String(idx === state.searchIndex), tabindex: '-1', onclick,
  },
    h('span', { cls: 'search-result-title' }, title),
    h('span', { cls: 'search-result-sub' }, sub),
  );
  if (state.searchResults.decks.length > 0) {
    box.appendChild(h('div', { cls: 'search-section-label' }, 'Decks'));
    state.searchResults.decks.forEach((d, i) => box.appendChild(option(i, () => selectSearchResult({ type: 'deck', deck: d }),
      d.name, d.description || 'Deck')));
  }
  if (state.searchResults.cards.length > 0) {
    box.appendChild(h('div', { cls: 'search-section-label' }, 'Cards'));
    const off = state.searchResults.decks.length;
    state.searchResults.cards.forEach((c, i) => box.appendChild(option(off + i, () => selectSearchResult({ type: 'card', card: c }),
      noteText(c.front), [c.deckName, c.back, c.tags?.length ? c.tags.map(t => '#' + t).join(' ') : ''].filter(Boolean).join(' · '))));
  }
  input?.setAttribute('aria-activedescendant', `search-opt-${state.searchIndex}`);
  document.getElementById(`search-opt-${state.searchIndex}`)?.scrollIntoView({ block: 'nearest' });
}

// ── Views ──────────────────────────────────────────────────────────────────
function viewLoading() { return h('div', { cls: 'loading-view', role: 'status' }, 'Loading…'); }

function viewError() {
  return h('div', { cls: 'loading-view' },
    h('div', { cls: 'empty-state' },
      h('h2', {}, 'Couldn’t reach the server'),
      h('p', {}, state.loadError || 'Check your connection and try again.'),
      h('button', { cls: 'btn btn-primary', onclick: () => (state.user ? loadHome() : boot()) }, 'Try again'),
    ));
}

// ── The front page, for anyone who isn't signed in ─────────────────────────
// The real app in demo mode: the sample decks, studied and graded in the page by public/demo.js, nothing saved and none
// of anyone's data, with the sign-in card on home and a sign-in button in the header. Features that need an account say
// "Sign in to use this." (signInNeeded). An account that signed up and waits for approval sees the waiting card in the
// sign-in card's place and the same demo.
let waiter = null;
const signedInAs = () => `Signed in as ${state.user?.displayName || state.user?.username || ''} (${state.user?.username ?? ''}) through Tidal`;

async function startDemo() {
  demo = Demo.create({ tz: TZ });
  Object.assign(state, { demo: true, view: 'loading' });
  render();
  try {
    // All of it answered in the page, except which sign-in buttons Tidal offers.
    const [decks, stats, exams, settings, options, homeStudy] = await Promise.all([
      api.get('/api/decks'), api.get('/api/stats'), api.get('/api/exams'), api.get('/api/settings'),
      api.get('/api/auth-options').catch(() => null), loadHomeStudy(),
    ]);
    Object.assign(state, { decks, stats, exams, settings, homeStudy, googleOffered: options?.google === true, view: 'home' });
    await route();
  } catch (e) {
    state.view = 'error';
    state.loadError = e.message;
    render();
  }
}

// Tidal's G, drawn small inside the white Google button.
const GOOGLE_G = sized('<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285f4" d="M23 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.2a5.3 5.3 0 0 1-2.3 3.5v2.9h3.7c2.2-2 3.4-5 3.4-8.5z"/><path fill="#34a853" d="M12 23.5c3.1 0 5.7-1 7.6-2.8l-3.7-2.9c-1 .7-2.3 1.1-3.9 1.1-3 0-5.5-2-6.4-4.7H1.8v3A11.5 11.5 0 0 0 12 23.5z"/><path fill="#fbbc05" d="M5.6 14.2a6.9 6.9 0 0 1 0-4.4v-3H1.8a11.5 11.5 0 0 0 0 10.4l3.8-3z"/><path fill="#ea4335" d="M12 4.6c1.7 0 3.2.6 4.4 1.7l3.3-3.3A11.5 11.5 0 0 0 1.8 6.8l3.8 3c.9-2.8 3.4-5.2 6.4-5.2z"/></svg>');

// What the sign-in card does, as Tidal's own card does it but without password boxes (passwords are typed on Tidal's page
// only): Google and "or" when Tidal offers it, the Sign in with Tidal button, the Create an account link and the small
// line under them. Every one is a full-page link to /auth/start, never fetched.
function signInLinks() {
  return [
    ...(state.googleOffered ? [
      h('a', { cls: 'google-button', href: AccountPage.signInHref('google') }, h('span', { cls: 'google-mark', html: GOOGLE_G }), AccountPage.GOOGLE_LABEL),
      h('div', { cls: 'or-divider', 'aria-hidden': 'true' }, h('span'), 'or', h('span')),
    ] : []),
    h('a', { cls: 'btn btn-primary signin-button', href: AccountPage.signInHref('password') }, AccountPage.SIGN_IN_LABEL),
    h('p', { cls: 'signin-switch' }, `${AccountPage.NEW_HERE} `, h('a', { href: AccountPage.signInHref('signup') }, AccountPage.CREATE_LABEL)),
  ];
}

// The card. Its own heading and line on the front page; a page that needs an account passes its words as `title` and
// gets no line.
function signInCard(title = AccountPage.SIGN_IN_TITLE) {
  const failed = state.signinMessage;
  const front = title === AccountPage.SIGN_IN_TITLE;
  return h('div', { cls: 'auth-box signin-card', role: 'region', 'aria-labelledby': 'signin-title' },
    h('h2', { cls: 'signin-title', id: 'signin-title' }, title),
    front ? h('p', { cls: 'signin-intro' }, AccountPage.SIGN_IN_INTRO) : null,
    failed ? h('div', { cls: 'auth-error', role: 'alert' }, failed) : null,
    ...signInLinks());
}

function waitingCard(account) {
  const declined = account.status === 'declined';
  return h('div', { cls: 'auth-box signin-card waiting-card', role: 'region', 'aria-labelledby': 'waiting-title' },
    h('h2', { cls: 'signin-title', id: 'waiting-title' }, declined ? 'Not approved' : 'Waiting for approval'),
    // The live region: its words are read out when they change.
    h('p', { cls: 'waiting-text', role: 'status', 'aria-live': 'polite' },
      declined ? 'This account was not approved.' : AccountPage.waitingText(account.displayName || account.username)),
    h('button', { cls: 'btn btn-ghost signin-button', onclick: () => A.logout() }, 'Sign out'));
}

// What takes the place of anything that needs an account while the page is a demo.
function signInNeeded() {
  state.menuOpen = false;
  state.modal = { type: 'signin-needed', draft: {}, initial: {}, returnFocus: document.activeElement?.dataset?.key || null };
  render();
}

// A reply from /api/me: what to show. An approved account opens the app; a waiting one gets the waiting card and is
// checked every 30 seconds; anyone else gets the demo with the sign-in card.
async function enter(me) {
  state.tidalUrl = typeof me?.tidalUrl === 'string' ? me.tidalUrl : null;
  const account = me?.account ?? null;
  // The query string says how the last sign-in went; it is read once and removed, whoever is signed in.
  const signinMessage = AccountPage.signinMessage(location.search);
  if (location.search) history.replaceState(null, '', location.pathname + location.hash);
  if (account?.status === 'approved') {
    AccountPage.adoptLegacyAnswers(localStorage, account);
    state.user = account;
    state.demo = false; demo = null;
    await loadHome();
    // A signed-in person who came back from a failed sign-in (to restore a backup, say) is told too.
    if (signinMessage) toast(signinMessage, { type: 'error' });
    return;
  }
  state.user = null;
  state.waiting = account && (account.status === 'pending' || account.status === 'declined') ? account : null;
  state.signinMessage = signinMessage;
  startDemo();
  if (state.waiting?.status === 'pending') watchApproval(state.waiting);
}

// Reloads on any answer that is no longer "pending": approved (the app opens), declined or signed out.
function watchApproval(account) {
  waiter?.stop();
  waiter = AccountPage.createWaiter({
    accountId: account.id,
    check: async signal => {
      const r = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store', signal });
      if (!r.ok) throw new Error(`Request failed (${r.status})`);
      return r.json();
    },
    onChange: () => location.reload(),
  });
  waiter.start();
}

async function boot() {
  try {
    await enter(await api.get('/api/me'));
  } catch (e) {
    state.view = 'error'; state.loadError = e.message; render();
  }
}

// The three sections, as links: in the header on a wide screen, in the bottom bar on a phone (the stylesheet shows one).
function buildTabs(where) {
  const current = state.view === 'stats' ? 'Stats' : state.view === 'exams' ? 'Exams' : 'Decks';
  const tab = (label, href) => h('a', { cls: 'tab', href, 'aria-current': current === label ? 'page' : null }, label);
  const links = [tab('Decks', '#/'), tab('Stats', '#/stats'), tab('Exams', '#/exams')];
  return where === 'bar' ? h('nav', { cls: 'tabbar', 'aria-label': 'Sections' }, ...links) : h('nav', { cls: 'tabs', 'aria-label': 'Main' }, ...links);
}

function buildHeader() {
  return h('header', { cls: 'header' },
    h('a', { cls: 'logo', href: '#/', 'aria-label': 'GetFlashed: all decks' },
      h('span', { cls: 'logo-mark', html: LOGO_MARK }),
      h('span', { cls: 'logo-text' }, 'GetFlashed')),
    buildTabs('header'),
    h('div', { cls: 'header-right' },
      h('button', { cls: 'header-search-trigger', onclick: () => openSearch(), 'aria-label': 'Search decks and cards', 'data-key': 'btn-search' },
        h('span', { html: I.search }),
        h('span', { cls: 'search-label' }, 'Search'),
      ),
      // Signed out the way in is a full-page link; a waiting account has its card on home instead.
      state.demo && !state.waiting ? h('a', { cls: 'btn btn-ghost header-signin', href: AccountPage.signInHref('password') }, 'Sign in') : null,
      state.demo && !state.waiting ? h('a', { cls: 'btn btn-primary header-create', href: AccountPage.signInHref('signup') }, AccountPage.CREATE_LABEL) : null,
      buildMenu(),
    ),
  );
}

// One menu at a time: state.menuOpen is false, or the name of the open menu ('header' or 'deck').
function menuItem(icon, label, run, extra = {}) {
  return h('button', { cls: `menu-item${extra.cls ? ' ' + extra.cls : ''}`, role: 'menuitem', tabindex: '-1', 'data-key': extra.key, onclick: e => {
      const which = state.menuOpen;
      state.menuOpen = false;
      render();
      // The item is gone with the menu, so a dialog opened from it must hand focus back to the menu's own button.
      if (which) document.querySelector(`.menu-button[data-menu="${which}"]`)?.focus();
      run();
    } },
    h('span', { html: icon }), label);
}
function menuToggler(which) {
  return e => {
    e.stopPropagation();
    state.menuOpen = state.menuOpen === which ? false : which;
    render();
    if (state.menuOpen) document.querySelector('.menu .menu-item')?.focus();
  };
}
function buildMenu() {
  const item = menuItem;
  const toggle = menuToggler('header');
  const open = state.menuOpen === 'header';
  return h('div', { cls: 'menu-wrap' },
    h('button', { cls: 'btn btn-ghost btn-icon menu-button', 'aria-label': 'More options', 'aria-haspopup': 'menu',
      'aria-expanded': String(open), 'data-key': 'btn-menu', 'data-menu': 'header', onclick: toggle }, h('span', { html: I.more })),
    open ? h('div', { cls: 'menu', role: 'menu', 'aria-label': 'More options', onkeydown: menuKeys },
      state.demo ? null : h('div', { cls: 'menu-user' }, signedInAs()),
      state.tidalUrl && !state.demo ? h('a', { cls: 'menu-item', role: 'menuitem', tabindex: '-1', href: state.tidalUrl, target: '_blank', rel: 'noopener noreferrer' }, h('span', { html: I.user }), 'Manage your account in Tidal') : null,
      item(I.upload,   'Import…',            () => openImport()),
      item(I.settings, 'Settings',           () => A.openSettings()),
      item(I.keyboard, 'Keyboard shortcuts', () => { state.overlay = 'shortcuts'; render(); }),
      state.demo ? null : item(I.logout, 'Sign out', () => A.logout()),
    ) : null,
  );
}
function menuKeys(e) {
  const items = [...document.querySelectorAll('.menu .menu-item')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
  else if (e.key === 'Tab') closeMenu(false);
}
function closeMenu(refocus = true) {
  if (!state.menuOpen) return;
  const which = state.menuOpen;
  state.menuOpen = false;
  render();
  if (refocus) document.querySelector(`.menu-button[data-menu="${which}"]`)?.focus();
}
document.addEventListener('click', e => {
  if (state.menuOpen && !e.target.closest?.('.menu-wrap')) closeMenu(false);
});

// ── Home page numbers ──────────────────────────────────────────────────────
// What the home page says about today, worked out once so no part of it can divide by zero or show NaN. `week` is the
// last seven days of the sparkline (padded with zeros at the front), oldest first, today last.
function homeNumbers(stats, decks = state.decks) {
  const s = stats || {};
  const n = v => (Number.isFinite(v) && v > 0 ? v : 0);
  const due = n(s.dueNow), fresh = n(s.newToday), done = n(s.reviewsToday);
  const toGo = due + fresh, total = done + toGo;
  const spark = (Array.isArray(s.sparkline) ? s.sparkline : []).map(n);
  const week = [...Array(Math.max(0, 7 - spark.length)).fill(0), ...spark].slice(-7);
  const busy = d => { const t = deckTotals(d); return t.dueCount + t.learningCount + t.newCount > 0; };
  return {
    toGo, due, fresh, done, total,
    pct: total ? Math.round(100 * done / total) : 0,
    deckCount: decks.filter(d => !d.parentId || !decks.some(p => p.id === d.parentId)).filter(busy).length,
    week, weekSum: week.reduce((a, b) => a + b, 0), weekDays: week.filter(v => v > 0).length,
  };
}

// The first card of the study queue, for the card on the hero: { deckId, front } or null. Asked once per home load, with
// the decks and stats; if it fails or the queue is empty the hero simply has no question on it.
async function loadHomeStudy() {
  try {
    const q = await api.get('/api/study');
    const hidden = hiddenIds();
    const first = (q.cards || []).find(c => !hidden.has(c.id) && !hidden.has(c.deckId));
    return first ? { cardId: first.id, deckId: first.deckId, front: String(Notes.faces(first).question ?? '') } : null;   // the question as the study screen asks it: cloze blanked, reversed cards on their other side
  } catch { return null; }
}

const DAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

// The ring: the share of today's reviews done, SVG drawn here from numbers only.
function progressRing(nums) {
  const C = 2 * Math.PI * 40;
  const svg = `<svg width="96" height="96" viewBox="0 0 96 96" aria-hidden="true" focusable="false"><circle class="ring-track" cx="48" cy="48" r="40" fill="none" stroke-width="10"/><circle class="ring-bar" cx="48" cy="48" r="40" fill="none" stroke-width="10" stroke-linecap="round" stroke-dasharray="${(C * nums.pct / 100).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 48 48)"/><text x="48" y="54" text-anchor="middle" class="ring-label">${nums.pct}%</text></svg>`;
  return h('span', { cls: 'ring', role: 'img', 'aria-label': `${nums.done} of ${nums.total} reviews done today`, html: svg });
}

function weekBars(nums) {
  const max = Math.max(1, ...nums.week);
  const today = new Date();
  const days = nums.week.map((v, i) => ({ v, letter: DAY_LETTERS[new Date(today.getFullYear(), today.getMonth(), today.getDate() - (6 - i)).getDay()], now: i === 6 }));
  return h('div', { cls: 'week-chart', role: 'img', 'aria-label': `Reviews per day this week, oldest first: ${nums.week.join(', ')}` },
    h('div', { cls: 'week-bars' }, ...days.map(d => h('div', { cls: 'week-col' },
      h('div', { cls: `week-bar${d.now ? ' today' : ''}${d.v ? '' : ' empty'}`, style: `height:${d.v ? Math.max(8, Math.round(100 * d.v / max)) : 6}%` })))),
    h('div', { cls: 'week-days' }, ...days.map(d => h('span', { cls: d.now ? 'today' : '' }, d.letter))));
}

const rightText = s => (s.accuracy == null ? null : `${s.accuracy}%`);

// Wide screens: ring, week and totals as three cards. Phones: one compact card of three numbers (see Phone mock).
function homeStats(s, nums) {
  const right = rightText(s);
  const big = (value, label) => h('div', {}, h('div', { cls: 'tot-value' }, value), h('div', { cls: 'tot-label' }, label));
  return [
    h('section', { cls: 'home-stats', 'aria-label': 'Your progress' },
      h('div', { cls: 'stat-card stat-today' },
        progressRing(nums),
        h('div', { cls: 'stat-today-text' },
          h('div', { cls: 'eyebrow' }, 'Today'),
          h('div', { cls: 'stat-today-big' }, String(nums.done), h('span', {}, ` / ${plural(nums.total, 'review')}`)),
          right ? h('div', { cls: 'stat-right' }, `${right} right this week`) : h('div', { cls: 'stat-right none' }, 'No answers this week yet'))),
      h('div', { cls: 'stat-card stat-week' },
        h('div', { cls: 'eyebrow' }, 'This week'),
        weekBars(nums),
        h('div', { cls: 'stat-week-sum' }, h('b', {}, String(nums.weekSum)), ` ${nums.weekSum === 1 ? 'review' : 'reviews'} · studied `, h('b', {}, `${nums.weekDays} of 7`), ' days')),
      h('div', { cls: 'stat-card stat-totals' },
        big(plural(s.streak ?? 0, 'day'), 'Streak'),
        big(String(s.totalReviews ?? 0), 'Reviews in all'),
        big(String(s.totalCards ?? 0), `Cards in ${plural(state.decks.length, 'deck')}`),
        big(String(nums.due), 'Due now'))),
    h('section', { cls: 'stat-card stats-compact', 'aria-label': 'Your progress' },
      big(String(s.streak ?? 0), 'Day streak'),
      big(String(nums.done), 'Reviews today'),
      h('div', {}, h('div', { cls: `tot-value${right ? ' good' : ''}` }, right ?? 'None yet'), h('div', { cls: 'tot-label' }, 'Right this week'))),
  ];
}

// The hero: the green panel with the tilted card, and the numbers beside it.
function homeHero(s, nums) {
  const hs0 = state.homeStudy;
  const hs = hs0 && deckById(hs0.deckId) && !hiddenIds().has(hs0.deckId) ? hs0 : null;
  const deck = hs ? deckById(hs.deckId) : null;
  const subject = deck ? (ancestorsOf(deck)[0] ?? deck) : null;
  const front = hs ? plainText(hs.front).slice(0, 400) : '';
  const start = () => A.startStudy(null);
  const done = nums.toGo === 0;
  // A quieter way in beside Study all decks (and the only one once all is done): practice that leaves the schedule alone.
  const quiz = state.decks.reduce((n, d) => n + (d.cardCount ?? 0), 0) >= 4
    ? h('button', { cls: 'btn btn-ghost btn-lg', 'data-key': 'btn-quiz-all', onclick: () => A.quiz(null),
      title: `${QUIZ_ME_LENGTH} multiple-choice questions from all your decks. Doesn’t change your schedule.` }, 'Quiz me')
    : null;
  const panel = done ? null : h('div', { cls: 'hero-panel' },
    h('span', { cls: 'hero-card-back', 'aria-hidden': 'true' }),
    h('button', { cls: 'hero-card', type: 'button', 'aria-label': front ? `${deck ? deck.name + '. ' : ''}Study all decks, starting with: ${front}` : 'Study all decks', onclick: start },
      deck ? h('span', { cls: 'hero-card-deck' }, h('span', { cls: 'sq', style: subject && isDeckColor(subject.color) ? `background:${subject.color}` : '' }), h('span', { cls: 'hero-card-deck-name' }, deck.name)) : null,
      front ? h('span', { cls: 'hero-card-front' }, front) : null,
      h('span', { cls: 'hero-card-lines', 'aria-hidden': 'true' }, h('i'), h('i'))));
  const parts = [nums.due ? `${nums.due} to review` : null, nums.fresh ? `${nums.fresh} new` : null].filter(Boolean).join(' and ');
  const line = done
    ? (nums.done ? `You’ve done ${plural(nums.done, 'review')} today. Cards come back here when they’re ready.` : 'Nothing is due right now. Cards come back here when they’re ready.')
    : `${parts} across ${plural(nums.deckCount, 'deck')}.`;
  return h('section', { cls: `home-hero${done ? ' is-done' : ''}`, 'aria-label': done ? 'All caught up' : 'Ready to study' },
    panel,
    h('div', { cls: 'hero-text' },
      h('div', { cls: 'eyebrow' }, done ? 'Today' : 'Ready to study'),
      h('h2', {}, done ? 'All caught up' : `${plural(nums.toGo, 'card')} today`),
      h('p', { cls: 'hero-line' }, line, done ? null : h('span', { cls: 'hero-more' }, ' Cards you get wrong come back sooner.')),
      nums.total ? h('div', { cls: 'hero-bar', role: 'progressbar', 'aria-label': `${nums.done} of ${nums.total} reviews done today`, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(nums.pct) },
        h('i', { style: `width:${nums.pct}%` })) : null,
      nums.total ? h('div', { cls: 'hero-meta' }, h('span', {}, h('b', {}, String(nums.done)), ` of ${nums.total} reviews today`),
        h('span', {}, s.streak > 0 ? `${s.streak}-day streak` : 'No streak yet')) : null,
      done && !quiz ? null : h('div', { cls: 'hero-actions' },
        done ? null : h('button', { cls: 'btn btn-primary btn-lg', 'data-key': 'btn-study-all', onclick: start }, 'Study all decks'), quiz)));
}

// The card beside the hero for an approved account: the next few exams and coursework.
function comingUpCard() {
  const t = Date.now();
  const next = state.exams.filter(e => examEnd(e) > t && !e.doneAt).sort((a, b) => a.examAt - b.examAt).slice(0, 3);
  return h('section', { cls: 'coming-card', 'aria-labelledby': 'coming-title' },
    h('h2', { id: 'coming-title' }, 'Coming up'),
    next.length
      ? h('ul', { cls: 'coming-list' }, ...next.map(ex => {
        const c = examCountdown(ex);
        return h('li', {}, h('a', { cls: 'coming-item', href: '#/exams' },
          h('span', { cls: 'coming-main' }, h('span', { cls: 'coming-name' }, ex.name),
            h('span', { cls: 'coming-when' }, c.live ? `Ends ${fmtTime(examEnd(ex))}` : (isCoursework(ex) ? 'Due ' : '') + fmtExamWhen(ex.examAt))),
          h('span', { cls: `coming-count u${c.urgency}`, ...countdownAttrs(ex) }, h('span', { cls: 'countdown-main' }, c.main))));
      }))
      : h('div', { cls: 'coming-empty' }, h('p', {}, state.exams.length ? 'Nothing coming up' : 'No exams yet'), h('a', { href: '#/exams' }, 'Go to Exams')));
}

// One deck on the home page: colour square, name, description, counts, a bar of how much has been studied and a button.
// Sub-decks follow as smaller nested rows (no description or bar).
function deckRow(deck, sub = false) {
  const totals = deckTotals(deck);
  const exam = sub ? null : examOf(deck);
  const go = totals.dueCount + totals.newCount;
  const studied = Math.max(0, Math.min(totals.cardCount, totals.cardCount - totals.newTotal));
  const href = '#' + paths.deck(deck.id);
  const kids = childDecks(deck.id);
  const row = h('div', { cls: `deck-row${sub ? ' sub' : ''}` },
    h('span', { cls: 'deck-sq', style: !sub && isDeckColor(deck.color) ? `background:${deck.color}` : '', 'aria-hidden': 'true' }),
    h('div', { cls: 'deck-row-main' },
      h('a', { cls: 'deck-row-name', href }, deck.name),
      !sub && deck.description ? h('div', { cls: 'deck-row-desc' }, deck.description) : null,
      exam ? examBadge(exam, 'in-row') : null),
    h('div', { cls: 'deck-row-counts' },
      h('span', {}, h('b', {}, String(totals.cardCount)), totals.cardCount === 1 ? ' card' : ' cards'),
      h('span', { cls: 'sep', 'aria-hidden': 'true' }, '·'),
      h('span', {}, h('b', {}, String(totals.newCount)), ' new'),
      h('span', { cls: 'sep', 'aria-hidden': 'true' }, '·'),
      h('span', { cls: totals.dueCount ? 'due' : '' }, h('b', {}, String(totals.dueCount)), ' due')),
    sub ? null : h('div', { cls: 'deck-bar', role: 'img', 'aria-label': `${studied} of ${totals.cardCount} cards studied` },
      h('i', { style: `width:${totals.cardCount ? Math.round(100 * studied / totals.cardCount) : 0}%` })),
    go > 0
      ? h('button', { cls: 'btn deck-study', type: 'button', 'aria-label': `Study ${go} in ${deck.name}`, onclick: () => A.startStudy(deck.id) }, 'Study', h('span', { cls: 'deck-study-n' }, ` ${go}`))
      : h('a', { cls: 'btn btn-ghost deck-study', href, 'aria-label': `Open ${deck.name}` }, 'Open'));
  return h('li', { cls: 'deck-item' }, row,
    kids.length ? h('ul', { cls: 'deck-subs', 'aria-label': `Decks inside ${deck.name}` }, ...kids.map(k => deckRow(k, true))) : null);
}

// "12 new", "2 learning", "5 due" chips for a deck, skipping zeros.
function countChips(deck) {
  return [
    deck.newCount      ? h('span', { cls: 'count-chip chip-new',      title: 'New cards available today' }, `${deck.newCount} new`) : null,
    deck.learningCount ? h('span', { cls: 'count-chip chip-learning', title: 'Cards being learned, due now' }, `${deck.learningCount} learning`) : null,
    deck.reviewCount   ? h('span', { cls: 'count-chip chip-due',      title: 'Reviews due' }, `${deck.reviewCount} due`) : null,
  ].filter(Boolean);
}

function examBadge(exam, extraCls = '') {
  const c = examCountdown(exam);
  return h('div', { cls: `deck-card-exam ${c.past ? 'past' : `u${c.urgency}`} ${extraCls}`, ...countdownAttrs(exam) },
    h('span', { html: I.calendar }),
    h('span', { cls: 'deck-card-exam-name' }, exam.name),
    h('span', { cls: 'deck-card-exam-count' }, c.main),
  );
}

// A sub-deck as a row with its counts (including its own sub-decks), and those nested below.
function subdeckItem(deck) {
  const kids = childDecks(deck.id);
  return h('li', {},
    h('a', { cls: 'subdeck-link', href: '#' + paths.deck(deck.id) },
      h('span', { cls: 'subdeck-name' }, deck.name),
      h('span', { cls: 'subdeck-counts' }, ...countChips(deckTotals(deck)))),
    kids.length ? h('ul', { cls: 'subdeck-list' }, ...kids.map(subdeckItem)) : null,
  );
}

function viewHome() {
  const wrap = h('div', { cls: 'fade-in' });
  wrap.appendChild(buildHeader());
  const main = h('main', { cls: 'main is-home', id: 'main' });
  const decks = state.decks;

  if (decks.length === 0) {
    main.appendChild(h('section', { cls: 'onboarding' },
      h('h1', {}, 'Welcome to GetFlashed'),
      h('p', { cls: 'onboarding-lead' }, 'Flashcards that come back just before you’d forget them.'),
      h('ol', { cls: 'onboarding-steps' },
        h('li', {}, h('strong', {}, 'Make a deck'), ' for a subject or an exam.'),
        h('li', {}, h('strong', {}, 'Add cards'), ' one at a time, paste a whole list, or generate them from your notes with AI.'),
        h('li', {}, h('strong', {}, 'Study a little each day. '), 'Cards you know come back less often; ones you miss come back sooner.'),
      ),
      h('div', { cls: 'onboarding-actions' },
        h('button', { cls: 'btn btn-primary btn-lg', 'data-key': 'btn-first-deck', onclick: () => openDeckModal(null) },
          h('span', { html: I.plus }), 'Create a deck'),
        h('button', { cls: 'btn btn-ghost btn-lg', onclick: () => A.createSampleDeck() },
          h('span', { html: I.book }), 'Try a sample deck'),
        h('button', { cls: 'btn btn-ghost btn-lg', onclick: () => openImport() },
          h('span', { html: I.upload }), 'Import (Anki, spreadsheet…)'),
      ),
    ));
    wrap.appendChild(main);
    return wrap;
  }

  const s = state.stats || {};
  const nums = homeNumbers(state.stats, decks);
  main.appendChild(state.demo
    ? h('div', { cls: 'home-head' }, h('div', { cls: 'eyebrow home-eyebrow' }, 'Example · made-up data'), h('h1', {}, 'GetFlashed'))
    : h('h1', { cls: 'visually-hidden' }, 'GetFlashed'));
  const list = h('ul', { cls: 'deck-list' });
  for (const deck of topDecks()) list.appendChild(deckRow(deck));
  // Two columns on wide screens (the hero over the numbers, the side card over the decks); one flow below that.
  main.appendChild(h('div', { cls: 'home-layout' },
    h('div', { cls: 'home-col home-col-a' },
      homeHero(s, nums),
      h('div', { cls: 'home-stats-wrap' }, ...homeStats(s, nums))),
    h('div', { cls: 'home-col home-col-b' },
      h('div', { cls: 'home-side' }, state.demo ? (state.waiting ? waitingCard(state.waiting) : signInCard()) : comingUpCard()),
      h('section', { cls: 'decks-card', 'aria-labelledby': 'decks-title' },
        h('div', { cls: 'decks-card-head' },
          h('h2', { id: 'decks-title' }, 'Your decks'),
          h('button', { cls: 'btn btn-ghost', 'data-key': 'btn-new-deck', onclick: () => openDeckModal(null) },
            h('span', { html: I.plus }), 'New deck')),
        list))));
  wrap.appendChild(main);
  return wrap;
}

// ── Wide screens: the home takes nine tenths of the window ──────────────────────
// Every size in app.css is in rem, so html's font-size scales the whole interface. On a wide screen that size is the
// smaller of a width limit and nine tenths of the window's height over the home page's height in rem, --home-rem
// (app.css). The home measures itself here, so it keeps that share of the window with any number of decks; the other
// pages keep the same size, so the header doesn't change between them. Kept on this device (the demo keeps it in the
// page) so a page opened directly starts at the same size.
const FIT_WIDE = '(min-width: 1600px)';
function fitHome() {
  if (typeof window.matchMedia !== 'function' || typeof getComputedStyle !== 'function') return;
  const root = document.documentElement;
  const page = document.querySelector('#app > .fade-in');
  if (!root || !page?.querySelector('.main.is-home > .home-layout') || !window.matchMedia(FIT_WIDE).matches) return;
  const fontSize = () => parseFloat(getComputedStyle(root).fontSize);
  let most = 0;
  for (let i = 0; i < 3; i++) {
    const now = Number(root.style.getPropertyValue('--home-rem')) || 0, size = fontSize();
    const rem = page.getBoundingClientRect().height / size;
    if (!(rem > 0)) return;
    // Close enough, and a little short rather than over: text wraps differently at nearby sizes, and chasing that
    // would change the size each time the page is drawn again.
    if (now && rem <= now * 1.005 && rem >= now * 0.97) break;
    most = Math.max(most, rem);
    root.style.setProperty('--home-rem', String(Math.ceil(most * 100) / 100));
    if (fontSize() === size) break;   // held at a limit (1x, or the width's): measuring again changes nothing
  }
  const rem = Number(root.style.getPropertyValue('--home-rem'));
  if (rem) prefs.set('homeRem', rem);
}
try {
  const rem = Number(JSON.parse(localStorage.getItem('gf.homeRem')));
  if (rem >= 20 && rem <= 200) document.documentElement.style.setProperty('--home-rem', String(rem));
} catch {}
let fitResize = null;
window.addEventListener('resize', () => { clearTimeout(fitResize); fitResize = setTimeout(() => { if (state.view === 'home') fitHome(); }, 150); });
// The text's own font arrives after the first drawing and changes its height a little: measure again then.
document.fonts?.addEventListener?.('loadingdone', () => { if (state.view === 'home') fitHome(); });

// ── Deck view and its card list ────────────────────────────────────────────
const CARD_PAGE = 200;
const newCardView = () => ({ q: '', status: 'all', tag: '', sort: 'added', limit: CARD_PAGE, selected: new Set(), expanded: new Set() });

// Plain-language status for the card list.
function cardStatus(c) {
  const t = now();
  const recall = Scheduler.retrievability(c, t);
  const detail = c.state === 'new' ? 'Not studied yet' : [
    `Next ${c.due <= t ? 'due now' : fmtUntil(c.due)}`,
    recall != null ? `${Math.round(recall * 100)}% chance you'd remember it now` : null,
    c.stability != null ? `memory lasts ~${plural(Math.round(c.stability), 'day')}` : null,
    c.difficulty != null ? `difficulty ${c.difficulty.toFixed(1)}/10` : null,
    `${plural(c.reviews, 'review')}, ${plural(c.lapses, 'lapse')}`,
  ].filter(Boolean).join(' · ');
  if (c.suspended)              return { label: 'Suspended', cls: 'chip-suspended', detail: `Left out of studying until you unsuspend it. ${detail}` };
  if (c.buriedUntil > t)        return { label: 'Buried', cls: 'chip-later', detail: `Back ${fmtUntil(c.buriedUntil)}. ${detail}` };
  if (c.state === 'new')        return { label: 'New', cls: 'chip-new', detail };
  if (c.lapses >= 6)            return { label: 'Leech', cls: 'chip-leech', detail: `Forgotten ${c.lapses} times; consider rewriting or splitting it. ${detail}` };
  if (Scheduler.isLearning(c))  return { label: 'Learning', cls: 'chip-learning', detail };
  if (c.due <= t)               return { label: 'Due', cls: 'chip-due', detail };
  return { label: fmtUntil(c.due).replace(/^in /, ''), cls: 'chip-later', detail };
}

// Every tag used in a deck, sorted.
const deckTags = deck => [...new Map((deck.cards || []).flatMap(c => c.tags || []).map(t => [t.toLowerCase(), t])).values()]
  .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

// The open deck's notes after the list's filter, status, tag and sort. A note matches a
// status if any of its cards does.
function visibleNotes(deck) {
  const cv = state.cardView;
  const t = now();
  const q = foldText(cv.q.trim());
  let notes = notesOf(deck.cards);
  if (q) notes = notes.filter(n => foldText(`${n.front}\n${n.back}\n${n.tags.join(' ')}`).includes(q));
  if (cv.tag) notes = notes.filter(n => n.tags.some(tag => tag.toLowerCase() === cv.tag.toLowerCase()));
  const byStatus = {
    new:        c => c.state === 'new',
    learning:   c => Scheduler.isLearning(c),
    due:        c => c.state !== 'new' && c.due <= t && !c.suspended,
    struggling: c => c.lapses >= 3,
    suspended:  c => c.suspended,
    buried:     c => c.buriedUntil > t,
  };
  if (byStatus[cv.status]) notes = notes.filter(n => n.cards.some(byStatus[cv.status]));
  const dueKey = n => Math.min(...n.cards.map(c => c.state === 'new' ? Infinity : c.due));
  const lapses = n => Math.max(...n.cards.map(c => c.lapses));
  const sorters = {
    due:    (a, b) => dueKey(a) - dueKey(b) || 0,
    lapses: (a, b) => lapses(b) - lapses(a),
    alpha:  (a, b) => noteText(a.front).localeCompare(noteText(b.front), undefined, { sensitivity: 'base' }),
  };
  return sorters[cv.sort] ? notes.slice().sort(sorters[cv.sort]) : notes;
}

// Rebuilds just the card list (not the whole page), e.g. while typing in the filter.
let cardListTimer = null;
function updateCardList({ debounce = false } = {}) {
  clearTimeout(cardListTimer);
  const run = () => {
    const region = document.getElementById('card-list-region');
    if (region && state.activeDeck?.cards) region.replaceWith(buildCardListRegion(state.activeDeck));
  };
  if (debounce) cardListTimer = setTimeout(run, 150); else run();
}

function buildCardListRegion(deck) {
  const cv = state.cardView;
  const all = notesOf(deck.cards);
  const notes = visibleNotes(deck);
  const shown = notes.slice(0, cv.limit);
  const numbers = new Map(all.map((n, i) => [n.id, i + 1]));
  const selectedNotes = all.filter(n => cv.selected.has(n.id));
  const region = h('div', { id: 'card-list-region' });

  const allShownSelected = shown.length > 0 && shown.every(n => cv.selected.has(n.id));
  const selectAll = h('input', { type: 'checkbox', cls: 'card-check', 'aria-label': 'Select all cards shown' });
  const selectAllBox = h('label', { cls: 'card-check-hit' }, selectAll);
  selectAll.checked = allShownSelected;
  selectAll.addEventListener('change', () => {
    for (const n of shown) selectAll.checked ? cv.selected.add(n.id) : cv.selected.delete(n.id);
    updateCardList();
  });
  // "12 cards", or "10 notes · 14 cards" once some notes have several cards.
  const word = deck.cards.length === all.length ? 'card' : 'note';
  const count = notes.length === all.length ? plural(all.length, word) : `${notes.length} of ${plural(all.length, word)}`;
  region.appendChild(h('div', { cls: 'card-list-summary' },
    selectAllBox,
    h('span', {}, word === 'note' ? `${count} · ${plural(deck.cards.length, 'card')}` : count),
  ));

  if (selectedNotes.length) {
    const cards = selectedNotes.flatMap(n => n.cards);
    const ids = cards.map(c => c.id);
    const allSuspended = cards.every(c => c.suspended);
    const allBuried = cards.every(c => c.buriedUntil > now());
    const others = state.decks.filter(d => d.id !== deck.id).map(d => [d.id, deckPath(d)]).sort((a, b) => a[1].localeCompare(b[1]));
    const moveSel = h('select', { cls: 'form-input bulk-move', 'aria-label': 'Move selected cards to deck' },
      h('option', { value: '' }, 'Move to…'),
      ...others.map(([id, label]) => h('option', { value: id }, label)));
    moveSel.addEventListener('change', () => { if (moveSel.value) A.moveCards(ids, moveSel.value); });
    region.appendChild(h('div', { cls: 'bulk-bar', role: 'region', 'aria-label': 'Selected cards' },
      h('strong', {}, `${selectedNotes.length} selected`),
      h('button', { cls: 'btn btn-ghost', title: 'Practise just these. Doesn’t change your schedule.', onclick: () => A.practice(deck.id, { cards }) },
        h('span', { html: I.play }), 'Practise'),
      others.length ? moveSel : null,
      h('button', { cls: 'btn btn-ghost', title: allSuspended ? 'Bring them back into studying' : 'Leave them out of studying until you unsuspend them',
        onclick: () => A.suspendCards(ids, !allSuspended) }, allSuspended ? 'Unsuspend' : 'Suspend'),
      h('button', { cls: 'btn btn-ghost', title: allBuried ? 'Bring them back today' : 'Hide them until tomorrow',
        onclick: () => A.buryCards(ids, !allBuried) }, allBuried ? 'Unbury' : 'Bury'),
      h('button', { cls: 'btn btn-ghost', onclick: () => A.resetCards(ids) }, 'Reset progress'),
      h('button', { cls: 'btn btn-danger', onclick: () => A.deleteCards(ids) }, h('span', { html: I.trash }), 'Delete'),
      h('button', { cls: 'btn btn-ghost', onclick: () => { cv.selected.clear(); updateCardList(); } }, 'Clear'),
    ));
  }

  const list = h('div', { cls: 'cards-list' });
  if (all.length === 0) {
    list.appendChild(h('div', { cls: 'cards-loading' }, 'No cards yet. Add one above, paste many at once with Bulk add, or generate them with AI.'));
  } else if (notes.length === 0) {
    list.appendChild(h('div', { cls: 'cards-loading' }, 'No cards match.'));
  }
  for (const note of shown) list.appendChild(noteRow(note, numbers.get(note.id), deck));
  region.appendChild(list);
  if (notes.length > shown.length) {
    region.appendChild(h('button', { cls: 'btn btn-ghost show-more', onclick: () => { cv.limit += CARD_PAGE; updateCardList(); } },
      `Show ${Math.min(CARD_PAGE, notes.length - shown.length)} more`));
  }
  return region;
}

// Short name for a card within its note, on its status chip: "c2", "→", "←".
const cardTag = c => c.template === 'cloze' ? `c${c.ord + 1}` : c.template === 'reverse' ? (c.ord === 1 ? '←' : '→') : '';

// One row per note: its text, type and tags, and a status for each of its cards.
const ROW_LINES = 4, ROW_CHARS = 280;
function noteRow(note, number, deck) {
  const cv = state.cardView;
  const selected = cv.selected.has(note.id);
  const check = h('input', { type: 'checkbox', cls: 'card-check', 'aria-label': `Select card ${number}` });
  const checkBox = h('label', { cls: 'card-check-hit' }, check);
  check.checked = selected;
  check.addEventListener('change', () => { check.checked ? cv.selected.add(note.id) : cv.selected.delete(note.id); updateCardList(); });
  const cloze = note.template === 'cloze';
  const front = renderRich(h('div', { cls: 'card-item-text' }), cloze ? Notes.renderCloze(note.front, null, 'answer') : note.front);
  const back  = renderRich(h('div', { cls: 'card-item-text' }), note.back);
  // Long rows show four whole lines and a Show all button; short ones show everything and no button.
  const long = [note.front, note.back].some(t => {
    const text = String(t ?? '');
    return text.split('\n').filter(l => l.trim()).length > ROW_LINES || plainText(text).length > ROW_CHARS;
  });
  const clamped = long && !cv.expanded.has(note.id);
  const more = long ? h('button', { cls: 'row-more', type: 'button', 'aria-expanded': String(!clamped) }, clamped ? 'Show all' : 'Show less') : null;
  const edit = () => openNoteEditor(deck.id, note.cards[0]);
  const multi = note.cards.length > 1;
  const chips = note.cards.map(c => {
    const s = cardStatus(c);
    return h('span', { cls: `count-chip card-status ${s.cls}`, title: (multi ? `${Notes.cardLabel(c)}: ` : '') + s.detail },
      multi ? h('span', { cls: 'card-status-side' }, cardTag(c)) : null, s.label);
  });
  const meta = [
    note.template === 'reverse' ? h('span', { cls: 'note-type' }, 'Front ⇄ back') : null,
    cloze ? h('span', { cls: 'note-type' }, `Cloze · ${plural(note.cards.length, 'card')}`) : null,
    ...note.tags.map(tag => h('button', { cls: 'note-tag', title: `Show cards tagged ${tag}`,
      onclick: e => { e.stopPropagation(); cv.tag = tag; cv.limit = CARD_PAGE; render(); } }, h('span', { cls: 'note-tag-pill' }, '#' + tag))),
  ].filter(Boolean);
  const row = h('div', { cls: `card-item${selected ? ' selected' : ''}${clamped ? ' clamped' : ''}`, 'data-card-id': note.id },
    checkBox,
    h('div', { cls: 'card-item-number', 'aria-hidden': 'true' }, String(number)),
    h('div', { cls: 'card-item-main' },
      h('div', { cls: 'card-item-content', ondblclick: edit },
        h('div', {}, h('div', { cls: 'card-item-label' }, cloze ? 'Text' : 'Front'), front),
        h('div', {}, h('div', { cls: 'card-item-label' }, cloze ? 'Extra' : 'Back'), back),
      ),
      more,
      meta.length ? h('div', { cls: 'card-item-meta' }, ...meta) : null,
    ),
    h('div', { cls: 'card-statuses' }, ...chips),
    h('div', { cls: 'card-item-actions' },
      h('button', { cls: 'btn btn-icon', 'aria-label': `Edit card ${number}`, title: 'Edit', 'data-key': `edit-${note.id}`, onclick: edit }, h('span', { html: I.edit })),
      h('button', { cls: 'btn btn-icon', 'aria-label': `Delete card ${number}`, title: 'Delete', onclick: () => A.deleteCards(note.cards.map(c => c.id)) }, h('span', { html: I.trash })),
    ),
  );
  if (more) more.addEventListener('click', () => {
    const open = row.classList.contains('clamped');   // clamped now, so this click opens it
    row.classList.toggle('clamped', !open);
    more.setAttribute('aria-expanded', String(open));
    more.textContent = open ? 'Show less' : 'Show all';
    open ? cv.expanded.add(note.id) : cv.expanded.delete(note.id);
  });
  return row;
}

// The deck page's actions: Study and Quiz stay in view; the rest live in a More menu (same keys as the header menu), Delete last.
function buildDeckMenu(deck, hasCards, linkedExam) {
  const open = state.menuOpen === 'deck';
  const prep = hasCards && prepOpen(linkedExam);
  return h('div', { cls: 'menu-wrap' },
    h('button', { cls: 'btn btn-ghost menu-button deck-more', 'aria-label': 'More deck actions', 'aria-haspopup': 'menu', 'aria-expanded': String(open),
      'data-key': 'btn-deck-menu', 'data-menu': 'deck', onclick: menuToggler('deck') }, h('span', { html: I.more }), h('span', { cls: 'deck-more-label' }, 'More')),
    open ? h('div', { cls: 'menu', role: 'menu', 'aria-label': 'More deck actions', onkeydown: menuKeys },
      prep ? menuItem(I.calendar, 'Exam prep', () => A.examPrep(linkedExam.id)) : null,
      hasCards ? menuItem(I.play, 'Practice all', () => A.practice(deck.id)) : null,
      hasCards ? menuItem(I.swap, 'Reverse', () => A.practice(deck.id, { reverse: true })) : null,
      hasCards ? menuItem(I.download, 'Export', () => downloadDeck(deck)) : null,
      menuItem(I.edit, 'Edit', () => openDeckModal(deck), { key: 'btn-edit-deck' }),
      menuItem(I.trash, 'Delete', () => A.deleteDeck(deck.id), { cls: 'menu-item-danger', key: 'btn-delete-deck' }),
    ) : null,
  );
}

function viewDeck() {
  const deck = state.activeDeck;
  if (!deck) return viewLoading();
  const wrap = h('div', { cls: 'fade-in' });
  wrap.appendChild(buildHeader());
  const main = h('main', { cls: 'main', id: 'main' });
  main.appendChild(h('nav', { cls: 'breadcrumbs', 'aria-label': 'Decks above this one' },
    h('a', { cls: 'back-link', href: '#/' }, h('span', { html: I.left }), 'All decks'),
    ...ancestorsOf(deck).flatMap(a => [h('span', { cls: 'crumb-sep', 'aria-hidden': 'true' }, '›'),
      h('a', { cls: 'back-link', href: '#' + paths.deck(a.id) }, a.name)]),
  ));

  // Counts, studying and practice cover the decks inside this one too.
  const kids = childDecks(deck.id);
  const totals = deckTotals(deckById(deck.id) || deck);
  const cardCount = kids.length ? totals.cardCount : (deck.cards?.length ?? deck.cardCount ?? 0);
  const readyCount = totals.dueCount + totals.newCount;
  const hasCards = cardCount > 0;
  const linkedExam = examOf(deck);

  main.appendChild(h('div', { cls: 'deck-header' },
    h('div', { cls: 'deck-header-left' },
      h('h1', {}, deck.name),
      deck.description ? h('p', {}, deck.description) : null,
      linkedExam ? h('a', { href: '#/exams', cls: 'deck-exam-link', 'aria-label': `Exam: ${linkedExam.name}` }, examBadge(linkedExam)) : null,
    ),
    h('div', { cls: 'deck-actions' },
      hasCards ? h('button', { cls: 'btn btn-primary', 'data-key': 'btn-study', onclick: () => A.startStudy(deck.id) },
        h('span', { html: I.play }), `Study${readyCount > 0 ? ` (${readyCount})` : ''}`) : null,
      hasCards ? h('button', { cls: 'btn btn-ghost', title: 'Multiple choice: pick each answer from four. Doesn’t change your schedule.', onclick: () => A.quiz(deck.id) }, 'Quiz') : null,
      buildDeckMenu(deck, hasCards, linkedExam),
    ),
  ));

  const stat = (value, label, extra = {}) => h('div', { cls: 'stat' },
    h('div', { cls: `stat-value${extra.accent ? ' accent' : ''}` }, String(value)), h('div', { cls: 'stat-label', title: extra.title }, label));
  main.appendChild(h('div', { cls: 'stats-bar', title: kids.length ? 'Including the decks inside this one' : null },
    stat(cardCount, 'Cards'),
    stat(totals.reviewCount, 'Due', { accent: totals.reviewCount > 0 }),
    stat(totals.learningCount, 'Learning'),
    stat(totals.newCount, 'New today', { title: `New cards you can start today (${totals.newTotal} not yet studied in total)` }),
    // Nothing to say for the demo's sample decks until the visitor has studied one.
    totals.lastStudied || !state.demo ? h('div', { cls: 'stats-last' }, `Last studied: ${totals.lastStudied ? fmtDate(totals.lastStudied) : 'not yet'}`) : null,
  ));
  if (kids.length) {
    main.appendChild(h('section', { cls: 'subdecks', 'aria-label': 'Decks inside this one' },
      h('h2', { cls: 'subdecks-title' }, 'Inside this deck'),
      h('ul', { cls: 'subdeck-list' }, ...kids.map(subdeckItem)),
    ));
  }
  if (deck.examPace) {
    const pace = deck.examPace;
    main.appendChild(h('p', { cls: 'pace-note' },
      h('span', { html: I.calendar }),
      h('span', {}, h('strong', {}, `Exam pace: ${paceText(pace)}`),
        pace.perDay > (state.settings?.newPerDay ?? 20)
          ? ` (${plural(pace.days, 'study day')} left, so this deck goes above your usual ${state.settings?.newPerDay ?? 20} a day).`
          : '.'),
    ));
  }

  main.appendChild(h('div', { cls: 'add-bar' },
    h('button', { cls: 'btn btn-ghost', 'data-key': 'btn-add-card', onclick: () => openNoteEditor(deck.id) },
      h('span', { html: I.plus }), 'Add card'),
    h('button', { cls: 'btn btn-ghost', 'data-key': 'btn-bulk', onclick: () => openModal({ type: 'bulk', deckId: deck.id }, { text: '', sep: 'auto', template: 'basic' }) },
      h('span', { html: I.rows }), 'Bulk add'),
    h('button', { cls: 'btn btn-ghost', 'data-key': 'btn-generate', onclick: () => openModal({ type: 'generate', deckId: deck.id, step: 'input', mode: 'notes', cards: [], error: null }, { input: '', count: '15' }) },
      h('span', { html: I.sparkles }), 'Generate with AI'),
    h('button', { cls: 'btn btn-ghost', 'data-key': 'btn-subdeck', title: 'A deck inside this one', onclick: () => openDeckModal(null, deck.id) },
      h('span', { html: I.plus }), 'Sub-deck'),
  ));
  if (kids.length && deck.cards) main.appendChild(h('p', { cls: 'subdeck-note' }, 'The cards below are this deck’s own; open a sub-deck to see its cards.'));

  if (deck.cards === null) {
    main.appendChild(h('div', { cls: 'cards-loading', role: 'status' }, 'Loading cards…'));
  } else {
    const cv = state.cardView;
    const filterIn = h('input', { cls: 'form-input card-filter', type: 'search', placeholder: 'Filter cards…', 'aria-label': 'Filter cards', 'data-key': 'card-filter', value: cv.q });
    filterIn.addEventListener('input', () => { cv.q = filterIn.value; cv.limit = CARD_PAGE; updateCardList({ debounce: true }); });
    const select = (label, key, options, value, onchange) => {
      const el = h('select', { cls: 'form-input', 'aria-label': label, 'data-key': key },
        ...options.map(([v, text]) => h('option', { value: v }, text)));
      el.value = value;
      el.addEventListener('change', () => { onchange(el.value); updateCardList(); });
      return el;
    };
    const tags = deckTags(deck);
    if (cv.tag && !tags.some(t => t.toLowerCase() === cv.tag.toLowerCase())) cv.tag = '';
    main.appendChild(h('div', { cls: 'card-toolbar' },
      filterIn,
      select('Show', 'card-status', [['all', 'All cards'], ['new', 'New'], ['learning', 'Learning'], ['due', 'Due now'], ['struggling', 'Often forgotten'],
        ['suspended', 'Suspended'], ['buried', 'Buried']],
        cv.status, v => { cv.status = v; cv.limit = CARD_PAGE; }),
      tags.length ? select('Tag', 'card-tag', [['', 'All tags'], ...tags.map(t => [t, '#' + t])], cv.tag, v => { cv.tag = v; cv.limit = CARD_PAGE; }) : null,
      select('Sort by', 'card-sort', [['added', 'Order added'], ['due', 'Due soonest'], ['lapses', 'Most forgotten'], ['alpha', 'A → Z']],
        cv.sort, v => { cv.sort = v; }),
    ));
    main.appendChild(buildCardListRegion(deck));
  }
  wrap.appendChild(main);
  return wrap;
}

function viewStudy() {
  const s = state.study;
  if (!s?.current) return viewLoading();
  const card = s.current;
  const mixed = !s.deckId;
  const deckName = mixed ? card.deckName : (state.decks.find(d => d.id === s.deckId)?.name || card.deckName);
  const faces = Notes.faces(card, { reverse: s.reverse });
  const cloze = card.template === 'cloze';
  // Which side of the note the question shows (reverse cards and reverse practice swap them).
  const swapped = !cloze && ((card.template === 'reverse' && card.ord === 1) !== !!s.reverse);
  const questionLabel = cloze ? `Cloze ${card.ord + 1}` : swapped ? 'Back' : 'Front';
  const answerLabel   = cloze ? 'Answer' : swapped ? 'Front' : 'Back';
  const pct = s.total ? (s.done / s.total) * 100 : 0;
  const answeredAt = Date.now();

  const wrap = h('div', { cls: 'study-view fade-in' });
  const count = Math.min(s.done + 1, Math.max(s.total, 1));
  // The accessible name is the visible label (WCAG 2.5.3); the longer words and the key go in the tooltip.
  const tool = (key, label, tip, icon, extra = {}) => h('button', { cls: `study-tool${extra.current ? ' current' : ''}`, type: 'button', 'aria-label': label, title: tip,
    'data-key': key, disabled: extra.disabled, onclick: extra.onclick, ...(extra.pressed != null ? { 'aria-pressed': String(extra.pressed) } : {}) },
    h('span', { html: icon }), h('span', { cls: 'tool-label' }, label));
  wrap.appendChild(h('header', { cls: 'study-header' },
    h('a', { cls: 'back-btn', href: '#' + (mixed ? paths.home : paths.deck(s.deckId)), title: mixed ? 'Back to your decks' : `Back to ${deckName || 'the deck'}` },
      h('span', { html: I.left }), 'Decks'),
    h('div', { cls: 'study-session' },
      h('span', { cls: 'study-session-name' }, mixed ? 'All decks' : (deckName || 'Deck')),
      s.practice ? h('span', { cls: 'study-mode-badge', title: 'Answers don’t change your schedule' }, s.label || 'Practice') : null,
      s.reverse ? h('span', { cls: 'study-mode-badge' }, 'Reverse') : null,
      h('div', { cls: 'progress-bar-container', role: 'progressbar', 'aria-label': 'Session progress',
        'aria-valuemin': '0', 'aria-valuemax': String(s.total), 'aria-valuenow': String(s.done) },
        h('div', { cls: 'progress-bar-fill', style: `width:${pct}%` })),
      h('span', { cls: 'study-count', 'aria-live': 'polite' }, h('b', {}, String(count)), ` of ${s.total}`),
    ),
    h('div', { cls: 'study-header-right' },
      h('span', { id: 'sync-status', cls: 'sync-status', role: 'status' }),
      s.mode === 'choice' ? null : tool('study-typing', 'Type answer', 'Type each answer before revealing it (T)', I.keyboard,
        { current: s.typing, pressed: s.typing, onclick: () => A.toggleTyping() }),
      speech ? tool('study-speech', 'Read aloud', 'Read each side aloud as it appears. R reads the current side.', I.speaker,
        { current: prefs.get('readAloud', false), pressed: prefs.get('readAloud', false), onclick: () => A.toggleReadAloud() }) : null,
      tool('study-edit', 'Edit', 'Edit this card (E)', I.edit, { onclick: () => A.editCurrentCard() }),
      tool('study-undo', 'Undo', 'Undo last answer (Z)', I.undo, { disabled: !s.history.length, onclick: () => A.undoAnswer() }),
    ),
  ));
  // Where the "Studying?" row goes in a many-decks session (see renderStudyPrompt).
  if (mixed) wrap.appendChild(h('div', { cls: 'study-prompt-slot' }));

  // The deck and where the card stands, on both sides of it.
  const cardDeck = deckById(card.deckId);
  const cardSubject = cardDeck ? (ancestorsOf(cardDeck)[0] ?? cardDeck) : null;
  const seen = card.state === 'new' ? 'New'
    : `${Scheduler.isLearning(card) ? 'Learning' : 'Review'}${card.lastReview ? ` · last seen ${fmtSeen(card.lastReview)}` : ''}`;
  const cardMeta = () => h('div', { cls: 'card-meta' },
    h('span', { cls: 'card-meta-deck' },
      h('span', { cls: 'sq', style: cardSubject && isDeckColor(cardSubject.color) ? `background:${cardSubject.color}` : '', 'aria-hidden': 'true' }),
      h('span', { cls: 'card-meta-deck-name' }, deckName || cardDeck?.name || '')),
    h('span', { cls: 'card-meta-status' }, seen));

  const frontFace = h('div', { cls: 'card-face', 'aria-hidden': String(s.isFlipped) },
    cardMeta(),
    h('div', { cls: 'card-face-label' }, questionLabel),
    renderRich(h('div', { cls: 'card-face-text' }), faces.question),
  );
  // The answer side repeats the question, so you can check yourself against it. A cloze
  // answer is the whole text with the cloze filled in, followed by any extra information.
  const backFace = h('div', { cls: 'card-face card-face-back', 'aria-hidden': String(!s.isFlipped) },
    cardMeta(),
    cloze ? null : renderRich(h('div', { cls: 'card-face-question' }), faces.question),
    cloze ? null : h('div', { cls: 'card-face-divider' }),
    h('div', { cls: 'card-face-label' }, answerLabel),
    renderRich(h('div', { cls: 'card-face-text' }), faces.answer),
    faces.extra ? h('div', { cls: 'card-face-divider' }) : null,
    faces.extra ? renderRich(h('div', { cls: 'card-face-extra' }), faces.extra) : null,
  );

  const flipInner = h('div', { cls: `card-flip-inner${s.isFlipped ? ' flipped' : ''}` }, frontFace, backFace);
  const flipWrap  = h('div', { cls: 'card-flip-container', role: 'button', tabindex: '0', 'data-key': 'study-card',
    'aria-label': s.isFlipped ? 'Answer shown. Click to see the question' : 'Show the answer', onclick: () => A.flipCard() }, flipInner);

  const hint = s.mode === 'choice'
    ? h('div', { cls: 'card-hint', style: s.chosen != null ? 'opacity:0' : '' }, 'Pick the answer, or press', h('kbd', {}, '1'), '–', h('kbd', {}, '4'))
    : s.typing ? null
    : h('div', { cls: 'card-hint', style: s.isFlipped ? 'opacity:0' : '' }, 'Click card or press', h('kbd', {}, 'Space'), 'to reveal');

  // In practice mode nothing is rescheduled, so there's no interval to show.
  const nextLabel = n => s.practice
    ? (n === 1 ? 'see again soon' : 'practice')
    : Scheduler.formatInterval(Scheduler.preview(card, n, answeredAt, TZ, scheduleOptions(card)), answeredAt);
  const ratingBtn = (n, label) => h('button', {
    cls: `rating-btn rating-${n}`, 'aria-label': `${label}: next ${nextLabel(n)} (${n})`, tabindex: s.isFlipped ? null : '-1',
    onclick: () => A.rateCard(n),
  },
    h('div', { cls: 'rating-label' }, label),
    h('div', { cls: 'rating-sub', 'aria-hidden': 'true' },
      h('span', { cls: 'rating-interval' }, nextLabel(n)), h('span', { cls: 'rating-key' }, `key ${n}`)),
  );

  const acts = h('div', { cls: `rating-buttons${s.isFlipped ? '' : ' hidden'}`, role: 'group', 'aria-label': 'How well did you know it?' },
    ratingBtn(1, 'Again'),
    ratingBtn(2, 'Hard'),
    ratingBtn(3, 'Good'),
    ratingBtn(4, 'Easy'),
  );

  wrap.appendChild(h('main', { cls: 'study-content' }, flipWrap, hint, studyExtras(s), s.mode === 'choice' ? null : acts));
  setTimeout(() => {
    updateSyncStatus();
    if (state.study !== s || s.current !== card) return;
    if (s.typing && !s.isFlipped && (!document.activeElement || document.activeElement === document.body)) {
      document.querySelector('[data-key="typed-answer"]')?.focus();
    }
    autoRead(s, s.isFlipped ? 'answer' : 'question');
  }, 0);
  return wrap;
}

function viewResults() {
  const s = state.study;
  if (!s) return viewLoading();
  // Same rule as "Accuracy (7d)" on the home page: answers not marked Again.
  const pct   = s.answers ? Math.round(100 * (s.answers - s.ratings[1]) / s.answers) : 0;
  const title = pct === 100 ? 'Perfect.' : pct >= 80 ? 'Great work.' : pct >= 50 ? 'Keep going.' : 'Keep practicing.';
  const elapsed = Math.round((Date.now() - s.startedAt) / 1000);
  const mins = Math.floor(elapsed / 60), secs = elapsed % 60;
  const elapsedStr = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  const learningLater = s.queue.filter(Scheduler.isLearning);
  const backSoon = learningLater.length ? Math.min(...learningLater.map(c => c.due)) : null;
  const back = s.deckId ? paths.deck(s.deckId) : paths.home;

  const acts = h('div', { cls: 'results-actions' });
  if (s.missed.size > 0) {
    acts.appendChild(h('button', { cls: 'btn btn-primary btn-lg', title: 'Practice: doesn’t change your schedule',
      onclick: () => A.practice(s.deckId, { reverse: s.reverse, cards: [...s.missed.values()] }) },
      h('span', { html: I.shuffle }), `Retry ${s.missed.size} missed`));
  }
  acts.appendChild(h('a', { cls: `btn ${s.missed.size ? 'btn-ghost' : 'btn-primary'} btn-lg`, href: '#' + back },
    h('span', { html: I.left }), s.deckId ? 'Back to deck' : 'Back to home'));
  if (s.history.length) {
    acts.appendChild(h('button', { cls: 'btn btn-ghost btn-lg', title: 'Undo last answer (Z)', onclick: () => A.undoAnswer() },
      h('span', { html: I.undo }), 'Undo last answer'));
  }

  const notes = [];
  if (s.truncated) notes.push('There were more cards due than fit in one session; start another to continue.');
  if (backSoon) notes.push(`${plural(learningLater.length, 'card')} you're learning will be ready again ${fmtUntil(backSoon)}.`);
  if (s.saved === false) notes.push('Some answers are still waiting to be saved. They’ll be sent as soon as the connection is back.');

  const cell = (n, label) => h('div', { cls: `results-breakdown-cell r${n}` },
    h('div', { cls: 'results-breakdown-value' }, String(s.ratings[n])),
    h('div', { cls: 'results-breakdown-label' }, label),
  );
  return h('main', { cls: 'results-view fade-in' },
    h('div', { cls: 'results-circle', title: 'Answers not marked Again' }, h('div', { cls: 'results-percent' }, `${pct}%`)),
    h('h1',  { cls: 'results-h1' }, title),
    h('p',   { cls: 'results-sub' },
      `${plural(s.total, 'card')} · ${plural(s.answers, 'answer')} · ${elapsedStr}${s.practice ? ' · practice' : ''}`),
    h('div', { cls: 'results-breakdown' }, cell(1, 'Again'), cell(2, 'Hard'), cell(3, 'Good'), cell(4, 'Easy')),
    notes.length ? h('div', { cls: 'results-notes' }, ...notes.map(n => h('p', {}, n))) : null,
    acts,
  );
}

let openingExamForm = false;
function viewExams() {
  const wrap = h('div', { cls: 'fade-in' });
  wrap.appendChild(buildHeader());
  const main = h('main', { cls: 'main is-exams', id: 'main' });
  const newExam = () => openModal({ type: 'exam', editId: null }, { kind: 'exam', name: '', subject: '', when: defaultExamInput(), dur: '', loc: '', notes: '' });

  if (state.demo) main.appendChild(h('div', { cls: 'eyebrow demo-eyebrow' }, 'Example · made-up data'));
  main.appendChild(h('div', { cls: 'page-title' },
    h('div', {},
      h('h1', {}, 'Exams / Coursework'),
      h('p', {}, state.exams.length === 0
        ? 'Track exam dates and coursework deadlines, and watch the countdowns'
        : plural(state.exams.length, 'entry', 'entries') + ' tracked'),
    ),
    h('button', { cls: 'btn btn-primary', 'data-key': 'btn-new-exam', onclick: newExam },
      h('span', { html: I.plus }), 'New entry'),
  ));

  if (state.exams.length === 0) {
    main.appendChild(h('div', { cls: 'empty-state' },
      h('div', { cls: 'empty-state-icon', html: sized(`<svg width="44" height="44" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M3.5 9 L 20.5 9" stroke="currentColor" stroke-width="1.4"/><path d="M8 3 L 8 6 M 16 3 L 16 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`) }),
      h('h2', {}, 'Nothing here yet'),
      h('p', {}, 'Add an exam or a piece of coursework to see a live countdown. Decks can be linked to exams.'),
      h('button', { cls: 'btn btn-primary btn-lg', onclick: newExam }, h('span', { html: I.plus }), 'Add an entry'),
    ));
    wrap.appendChild(main);
    return wrap;
  }

  const t = Date.now();
  const upcoming = state.exams.filter(e => examEnd(e) > t);
  const past     = state.exams.filter(e => examEnd(e) <= t).slice().reverse();

  const renderExamCard = exam => {
    const c = examCountdown(exam);
    const done = isCoursework(exam) && !!exam.doneAt;
    const cls = `exam-card${done ? ' done' : c.past ? ' past' : c.urgency ? ' ' + urgencyClass(c.urgency) : ''}`;
    const decks = state.decks.filter(d => d.examId === exam.id);
    const work = isCoursework(exam);
    const subject = subjectDeckOf(exam.subjectDeckId);
    const metaRows = [
      h('div', { cls: 'exam-card-meta-row' }, h('span', { html: I.clock }),
        h('span', {}, (work ? 'Due ' : '') + fmtExamWhen(exam.examAt) + (!work && exam.durationMin ? ` · ${exam.durationMin} min` : ''))),
    ];
    if (subject) metaRows.push(h('div', { cls: 'exam-card-meta-row' }, deckColorDot(subject), h('span', {}, subject.name)));
    if (exam.location) metaRows.push(h('div', { cls: 'exam-card-meta-row' }, h('span', { html: I.pin }), h('span', {}, exam.location)));
    if (decks.length) metaRows.push(h('div', { cls: 'exam-card-meta-row' }, h('span', { html: I.book }),
      ...decks.flatMap((d, i) => [i ? ', ' : null, h('a', { href: '#' + paths.deck(d.id) }, d.name)]).filter(Boolean)));
    // Pacing and prep cover sub-decks that inherit the exam too.
    const studying = state.decks.filter(d => d.effectiveExamId === exam.id);
    const paced = studying.filter(d => d.examPace?.examId === exam.id);
    const perDay = paced.reduce((n, d) => n + d.examPace.perDay, 0);

    // The tick: ringed in the subject's colour where it has one, filled with a white check when done.
    const tick = work ? h('button', { cls: `exam-tick${done ? ' done' : ''}`, type: 'button', 'aria-pressed': String(done),
      'aria-label': `Mark ${exam.name} as ${done ? 'not completed' : 'completed'}`, title: done ? 'Mark as not completed' : 'Mark as completed',
      'data-key': `tick-exam-${exam.id}`,
      style: subject && isDeckColor(subject.color) ? `--tick:${subject.color}` : '',
      onclick: e => { e.stopPropagation(); A.setExamDone(exam.id, !done); } },
      done ? h('span', { html: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12.5 L 10 17.5 L 19 7" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>` }) : null) : null;
    // Flags above the name, in words: "Next" on the soonest entry still to come, and how close it is.
    const urgent = done ? '' : urgencyLabel(c);
    const flags = h('div', { cls: 'exam-card-flags' },
      !done && !c.past && nextUpcomingExam()?.id === exam.id ? h('span', { cls: 'exam-flag next' }, 'Next') : null,
      done || c.past ? null : h('span', { cls: 'exam-flag urgency', hidden: !urgent }, urgent));
    const left = h('div', { cls: 'exam-card-left' },
      flags,
      h('div', { cls: 'exam-card-head' }, tick,
        h('h3', { cls: 'exam-card-name' }, h('span', { cls: 'exam-card-title' }, exam.name), work ? h('span', { cls: 'exam-kind' }, 'Coursework') : null)),
      h('div', { cls: 'exam-card-meta' }, ...metaRows),
      exam.notes ? h('div', { cls: 'exam-card-notes' }, exam.notes) : null,
      perDay ? h('div', { cls: 'exam-card-pace' }, paceText({ perDay, examAt: exam.examAt }) + (paced.length > 1 ? `, across ${plural(paced.length, 'deck')}` : '')) : null,
      c.past || done ? null : h('div', { cls: 'exam-card-buttons' },
        prepOpen(exam) && studying.some(d => d.cardCount > 0)
          ? h('button', { cls: 'btn btn-ghost btn-sm', title: 'The cards you’re least likely to remember on the day, weakest first. Doesn’t change your schedule.',
            onclick: () => A.examPrep(exam.id) }, h('span', { html: I.play }), 'Exam prep') : null,
        h('a', { cls: 'btn btn-ghost btn-sm', href: `/api/exams/${exam.id}/calendar.ics`, download: '', title: 'Download it for your calendar app, with an alert the day before' },
          h('span', { html: I.calendar }), 'Add to calendar')),
    );
    // A done card shows "Done" where the countdown was, and the live ticker leaves it alone.
    const countdownEl = done
      ? h('div', { cls: 'exam-countdown' }, h('div', { cls: 'countdown-main' }, 'Completed'))
      : h('div', { cls: 'exam-countdown', ...countdownAttrs(exam) },
        h('div', { cls: 'countdown-main' }, c.main),
        h('div', { cls: 'countdown-sub'  }, c.sub),
      );
    const actions = h('div', { cls: 'exam-card-actions' },
      h('button', { cls: 'btn btn-icon', 'aria-label': `Edit ${exam.name}`, title: 'Edit', 'data-key': `edit-exam-${exam.id}`,
        onclick: async () => {
          if (openingExamForm) return;   // a second click while the read is still out
          openingExamForm = true;
          // The form is filled from what the server holds now: saving stamps "now", so a stale
          // form would overwrite a newer edit made in Tidal.
          try { await refreshExams(); } finally { openingExamForm = false; }
          // The read can be slow: if something else was opened or the page changed meanwhile, drop this.
          if (state.modal || state.view !== 'exams') return;
          const fresh = state.exams.find(x => x.id === exam.id);
          if (!fresh) { toast('That entry was deleted elsewhere.'); render(); return; }
          const sub = subjectDeckOf(fresh.subjectDeckId);
          openModal({ type: 'exam', editId: fresh.id }, {
            kind: fresh.kind ?? 'exam', name: fresh.name, subject: sub?.id ?? '', when: dateToInput(fresh.examAt), dur: fresh.durationMin == null ? '' : String(fresh.durationMin),
            loc: fresh.location ?? '', notes: fresh.notes ?? '' });
        } }, h('span', { html: I.edit })),
      h('button', { cls: 'btn btn-icon', 'aria-label': `Delete ${exam.name}`, title: 'Delete', onclick: () => A.deleteExam(exam.id) }, h('span', { html: I.trash })),
    );
    return h('div', { cls }, left, countdownEl, actions);
  };

  if (upcoming.length > 0) {
    main.appendChild(h('h2', { cls: 'exams-section-label' }, 'Upcoming'));
    const list = h('div', { cls: 'exams-list' });
    upcoming.forEach(e => list.appendChild(renderExamCard(e)));
    main.appendChild(list);
  }
  if (past.length > 0) {
    main.appendChild(h('button', { cls: 'exams-past-toggle', 'aria-expanded': String(state.showPastExams),
      onclick: () => { state.showPastExams = !state.showPastExams; render(); } },
      `${state.showPastExams ? 'Hide' : 'Show'} ${plural(past.length, 'past entry', 'past entries')}`));
    if (state.showPastExams) {
      const list = h('div', { cls: 'exams-list' });
      past.forEach(e => list.appendChild(renderExamCard(e)));
      main.appendChild(list);
    }
  }
  wrap.appendChild(main);
  return wrap;
}

// ── Stats page ─────────────────────────────────────────────────────────────
// Charts are drawn after each render, at the width their box actually has (and again when
// the window is resized). Colours: one series per chart in the categorical slot-1 blue, and
// a four-step blue ramp for the activity heatmap, both checked against the dark surface.
// Every chart has a table view, so no value is only reachable by hovering.
const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, ...kids) => {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  for (const kid of kids) if (kid != null) e.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  return e;
};
const fmtMinutes = ms => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
const pct = (part, whole) => whole ? Math.round(100 * part / whole) : null;
const shortDay = ts => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

// One tooltip for every chart, outside #app so re-rendering never strands it. Rows are
// { value, label }: the value leads, the label follows.
const vizTip = {
  el: null,
  show(rows, x, y) {
    if (!this.el) { this.el = h('div', { cls: 'viz-tip', role: 'status' }); document.body.appendChild(this.el); }
    this.el.replaceChildren(...rows.map(r => h('div', { cls: 'viz-tip-row' }, h('strong', {}, r.value), r.label ? h('span', {}, r.label) : null)));
    const { width, height } = this.el.getBoundingClientRect();
    this.el.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, x + 12))}px`;
    this.el.style.top = `${Math.max(8, y - height - 12)}px`;
  },
  // It only exists while a chart is showing it: hiding takes it out of the page altogether.
  hide() { if (this.el) { this.el.remove(); this.el = null; } },
};
// Shows the tooltip for a mark on hover and on keyboard focus.
function withTip(mark, rows) {
  mark.addEventListener('pointermove', e => vizTip.show(rows(), e.clientX, e.clientY));
  mark.addEventListener('pointerleave', () => vizTip.hide());
  mark.addEventListener('focus', () => { const r = mark.getBoundingClientRect(); vizTip.show(rows(), r.left + r.width / 2, r.top); });
  mark.addEventListener('blur', () => vizTip.hide());
  return mark;
}
// A column or bar with a 4px rounded data end and a square base.
function roundedBar(x, y, w, h, { horizontal = false } = {}) {
  const r = Math.max(0, Math.min(4, horizontal ? h / 2 : w / 2, horizontal ? w : h));
  const d = horizontal
    ? `M${x},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + h - r} Q${x + w},${y + h} ${x + w - r},${y + h} H${x} Z`
    : `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + h} Z`;
  return svgEl('path', { d, class: 'viz-mark' });
}
// Clean axis maximum and ticks for counts: 0 / 5 / 10, 0 / 50 / 100, …
function niceTicks(max, count = 4) {
  if (max <= 0) return [0, 1];
  const raw = max / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw);
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}
const compact = n => n >= 1000 ? `${+(n / 1000).toFixed(1)}K` : String(n);

// Study days from `from` to today, as study-day start times.
function studyDaysBack(n) {
  const t = Date.now();
  return Array.from({ length: n }, (_, i) => Scheduler.addStudyDays(t, i - n + 1, TZ));
}

const charts = {
  // Answers per study day: weeks as columns, Monday to Sunday down each one.
  heatmap(el, width) {
    const st = state.statsDetail;
    const weeks = width < 560 ? 26 : 53;
    const byDay = new Map(st.activity.map(a => [a.day, a]));
    const weekday = ts => (new Date(Scheduler.dayKey(ts, TZ) + 'T12:00:00Z').getUTCDay() + 6) % 7;   // Monday = 0
    const days = studyDaysBack(weeks * 7);
    const offset = days.length - 1 - (weeks - 1) * 7 - weekday(days[days.length - 1]);
    const shown = days.slice(Math.max(0, offset));
    const values = shown.map(d => byDay.get(d)?.reviews ?? 0).filter(v => v > 0).sort((a, b) => a - b);
    const q = p => values.length ? values[Math.min(values.length - 1, Math.floor(p * values.length))] : 0;
    const cuts = [q(0.25), q(0.5), q(0.75)];
    const level = v => !v ? 0 : v <= cuts[0] ? 1 : v <= cuts[1] ? 2 : v <= cuts[2] ? 3 : 4;
    const left = 30, top = 18, gap = 2;
    const cell = Math.max(6, Math.min(24, Math.floor((width - left) / weeks) - gap));
    const svg = svgEl('svg', { width: left + weeks * (cell + gap), height: top + 7 * (cell + gap), class: 'viz-svg', role: 'img',
      'aria-label': `Answers per day over the last ${weeks} weeks. The table below has the numbers.` });
    ['Mon', 'Wed', 'Fri'].forEach((label, i) => svg.appendChild(svgEl('text', { x: 0, y: top + (i * 2) * (cell + gap) + cell - 2, class: 'viz-axis-label' }, label)));
    shown.forEach((d, i) => {
      const col = Math.floor(i / 7), row = weekday(d);
      // Each month is named above the week of its first Monday, so a part-month at the start isn't.
      if (row === 0 && new Date(d).getDate() <= 7 && col < weeks - 2) {
        svg.appendChild(svgEl('text', { x: left + col * (cell + gap), y: 11, class: 'viz-axis-label' }, new Date(d).toLocaleDateString(undefined, { month: 'short' })));
      }
      const a = byDay.get(d);
      const rect = svgEl('rect', { x: left + col * (cell + gap), y: top + row * (cell + gap), width: cell, height: cell, rx: 2, class: `heat heat-${level(a?.reviews ?? 0)}` });
      svg.appendChild(withTip(rect, () => [
        { value: a ? plural(a.reviews, 'answer') : 'No answers', label: fmtDay(d) },
        ...(a?.minutes ? [{ value: fmtMinutes(a.minutes * 60000), label: 'studying' }] : []),
      ]));
    });
    const legend = h('div', { cls: 'viz-legend' }, h('span', {}, 'Less'),
      ...[0, 1, 2, 3, 4].map(l => h('span', { cls: `heat-key heat-${l}`, 'aria-hidden': 'true' })), h('span', {}, 'More'));
    el.replaceChildren(svg, legend);
  },

  // Reviews falling due on each of the next 30 days.
  forecast(el, width) {
    const data = state.statsDetail.forecast;
    const left = 34, bottom = 22, top = 16, height = 170;
    const plotW = Math.max(120, width - left - 4), plotH = height - top - bottom;
    const ticks = niceTicks(Math.max(...data.map(d => d.due)));
    const max = ticks[ticks.length - 1];
    const y = v => top + plotH - (v / max) * plotH;
    const band = plotW / data.length;
    const barW = Math.max(2, Math.min(24, band - 2));
    const svg = svgEl('svg', { width, height, class: 'viz-svg', role: 'img', 'aria-label': 'Reviews due on each of the next 30 days. The table below has the numbers.' });
    for (const t of ticks) {
      svg.appendChild(svgEl('line', { x1: left, x2: left + plotW, y1: y(t), y2: y(t), class: t ? 'viz-grid' : 'viz-baseline' }));
      svg.appendChild(svgEl('text', { x: left - 6, y: y(t) + 4, class: 'viz-axis-label', 'text-anchor': 'end' }, compact(t)));
    }
    const peak = data.reduce((best, d, i) => d.due > data[best].due ? i : best, 0);
    data.forEach((d, i) => {
      const x = left + i * band + (band - barW) / 2;
      if (d.due) svg.appendChild(roundedBar(x, y(d.due), barW, y(0) - y(d.due)));
      if (i === peak && d.due) svg.appendChild(svgEl('text', { x: x + barW / 2, y: y(d.due) - 5, class: 'viz-value', 'text-anchor': 'middle' }, String(d.due)));
      if (i === 0 || i % 7 === 0) svg.appendChild(svgEl('text', { x: left + i * band + band / 2, y: height - 6, class: 'viz-axis-label', 'text-anchor': 'middle' }, i ? shortDay(d.day) : 'Today'));
      const hit = svgEl('rect', { x: left + i * band, y: top, width: band, height: plotH, class: 'viz-hit', tabindex: '0',
        'aria-label': `${i ? fmtDay(d.day) : 'Today'}: ${plural(d.due, 'review')}` });
      svg.appendChild(withTip(hit, () => [{ value: plural(d.due, 'review'), label: i ? fmtDay(d.day) : 'Today (with overdue ones)' }]));
    });
    el.replaceChildren(svg);
  },

  // Share of reviews remembered each week, against the target recall.
  retention(el, width) {
    const st = state.statsDetail;
    const weeks = st.retention.map(w => ({ ...w, rate: w.reviews ? w.recalled / w.reviews : null }));
    const rates = weeks.map(w => w.rate).filter(r => r != null);
    const left = 40, right = 64, top = 14, bottom = 22, height = 170;
    const plotW = Math.max(120, width - left - right), plotH = height - top - bottom;
    // From 50% (or lower, in quarters, if a week was worse) to 100%.
    const lo = Math.min(0.5, Math.floor(Math.min(st.desiredRetention, ...rates) * 4) / 4);
    const y = v => top + plotH - ((v - lo) / (1 - lo)) * plotH;
    const x = i => left + (weeks.length === 1 ? plotW / 2 : (i / (weeks.length - 1)) * plotW);
    const svg = svgEl('svg', { width, height, class: 'viz-svg', role: 'img', 'aria-label': 'Share of reviews remembered each week. The table below has the numbers.' });
    for (let k = 0; lo + k * 0.25 <= 1.0001; k++) {
      const t = lo + k * 0.25;
      svg.appendChild(svgEl('line', { x1: left, x2: left + plotW, y1: y(t), y2: y(t), class: t === lo ? 'viz-baseline' : 'viz-grid' }));
      svg.appendChild(svgEl('text', { x: left - 6, y: y(t) + 4, class: 'viz-axis-label', 'text-anchor': 'end' }, `${Math.round(t * 100)}%`));
    }
    svg.appendChild(svgEl('line', { x1: left, x2: left + plotW, y1: y(st.desiredRetention), y2: y(st.desiredRetention), class: 'viz-reference' }));
    svg.appendChild(svgEl('text', { x: left + plotW + 6, y: y(st.desiredRetention) + 4, class: 'viz-axis-label' }, `Target ${Math.round(st.desiredRetention * 100)}%`));
    // The line breaks over weeks without reviews.
    let d = '';
    weeks.forEach((w, i) => { if (w.rate != null) d += `${d && weeks[i - 1]?.rate != null ? 'L' : 'M'}${x(i)},${y(w.rate)} `; });
    if (d) svg.appendChild(svgEl('path', { d, class: 'viz-line' }));
    weeks.forEach((w, i) => { if (w.rate != null) svg.appendChild(svgEl('circle', { cx: x(i), cy: y(w.rate), r: 4, class: 'viz-dot' })); });
    const last = weeks.map((w, i) => [w, i]).filter(([w]) => w.rate != null).pop();
    if (last) svg.appendChild(svgEl('text', { x: x(last[1]) - 6, y: y(last[0].rate) - 9, class: 'viz-value', 'text-anchor': 'end' }, `${Math.round(last[0].rate * 100)}%`));
    for (const i of [0, Math.floor((weeks.length - 1) / 2), weeks.length - 1]) {
      svg.appendChild(svgEl('text', { x: x(i), y: height - 6, class: 'viz-axis-label', 'text-anchor': i === 0 ? 'start' : i === weeks.length - 1 ? 'end' : 'middle' }, shortDay(weeks[i].start)));
    }
    // The crosshair finds the nearest week.
    const cross = svgEl('line', { y1: top, y2: top + plotH, class: 'viz-crosshair', visibility: 'hidden' });
    svg.appendChild(cross);
    const overlay = svgEl('rect', { x: left, y: top, width: plotW, height: plotH, class: 'viz-hit' });
    const at = clientX => {
      const box = svg.getBoundingClientRect();
      return Math.max(0, Math.min(weeks.length - 1, Math.round(((clientX - box.left - left) / plotW) * (weeks.length - 1))));
    };
    overlay.addEventListener('pointermove', e => {
      const i = at(e.clientX), w = weeks[i];
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      vizTip.show([{ value: w.rate == null ? 'No reviews' : `${Math.round(w.rate * 100)}% remembered`, label: `Week from ${shortDay(w.start)}` },
        ...(w.reviews ? [{ value: plural(w.reviews, 'review'), label: `${w.reviews - w.recalled} forgotten` }] : [])], e.clientX, e.clientY);
    });
    overlay.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); vizTip.hide(); });
    svg.appendChild(overlay);
    el.replaceChildren(svg);
  },
};

// Draws every chart on the page at its box's current width.
function drawCharts() {
  if (!(state.view === 'stats' && state.statsDetail)) return;
  vizTip.hide();
  document.querySelectorAll('[data-chart]').forEach(el => charts[el.dataset.chart]?.(el, el.clientWidth));
}
let chartResize = null;
window.addEventListener('resize', () => { clearTimeout(chartResize); chartResize = setTimeout(drawCharts, 150); });
window.addEventListener('scroll', () => vizTip.hide(), { passive: true });   // it's placed at the pointer, so it would be left behind

// A table twin for a chart: rows of [label, ...values].
function vizTable(caption, head, rows) {
  return h('details', { cls: 'viz-table' },
    h('summary', {}, 'Show as a table'),
    h('table', { cls: 'data-table' },
      h('caption', { cls: 'visually-hidden' }, caption),
      h('thead', {}, h('tr', {}, ...head.map((label, i) => h('th', { scope: 'col', cls: i ? 'num' : null }, label)))),
      h('tbody', {}, ...rows.map(r => h('tr', {}, ...r.map((v, i) => h(i ? 'td' : 'th', i ? { cls: 'num' } : { scope: 'row' }, String(v)))))),
    ));
}

function viewStats() {
  const wrap = h('div', { cls: 'fade-in' });
  wrap.appendChild(buildHeader());
  const main = h('main', { cls: 'main stats-page', id: 'main' });
  if (state.demo) main.appendChild(h('div', { cls: 'eyebrow demo-eyebrow' }, 'Example · made-up data'));
  main.appendChild(h('div', { cls: 'page-title' }, h('h1', {}, 'Stats'), h('p', {}, 'How your studying is going')));
  const st = state.statsDetail;
  if (state.statsError) {
    main.appendChild(h('div', { cls: 'auth-error', role: 'alert' }, `Couldn’t load stats: ${state.statsError}`,
      h('button', { cls: 'btn btn-ghost', onclick: () => loadStats() }, 'Try again')));
  }
  if (!st) {
    if (!state.statsError) main.appendChild(h('div', { cls: 'cards-loading', role: 'status' }, 'Loading…'));
    wrap.appendChild(main);
    return wrap;
  }

  const month = st.activity.filter(a => a.day >= Scheduler.addStudyDays(Date.now(), -29, TZ));
  const answers30 = month.reduce((n, a) => n + a.reviews, 0);
  const { reviews: reviews30, recalled: recalled30 } = st.retention30;
  const tile = (label, value, sub) => h('div', { cls: 'stat-cell' },
    h('div', { cls: 'stat-cell-label' }, label), h('div', { cls: 'stat-cell-value' }, value), h('div', { cls: 'stat-cell-sub' }, sub));
  main.appendChild(h('section', { cls: 'stats-strip', 'aria-label': 'Summary' },
    tile('Streak', plural(st.streak.current, 'day'), `Longest: ${plural(st.streak.longest, 'day')}`),
    tile('Answers (30 days)', answers30.toLocaleString(), `on ${plural(st.time.studyDays30, 'day')} of 30`),
    tile('Time studied (30 days)', fmtMinutes(st.time.month),
      st.time.studyDays30 ? `${fmtMinutes(st.time.month / st.time.studyDays30)} a study day · ${fmtMinutes(st.time.today)} today` : `${fmtMinutes(st.time.total)} in all`),
    tile('Remembered (30 days)', reviews30 ? `${pct(recalled30, reviews30)}%` : 'None yet', `of ${plural(reviews30, 'review')} · target ${Math.round(st.desiredRetention * 100)}%`),
  ));

  const section = (title, sub, ...kids) => h('section', { cls: 'viz-card' },
    h('h2', { cls: 'viz-title' }, title), sub ? h('p', { cls: 'viz-sub' }, sub) : null, ...kids);

  // Activity heatmap, with a month-by-month table.
  const months = new Map();
  for (const a of st.activity) {
    const key = new Date(a.day).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const m = months.get(key) ?? { days: 0, answers: 0, minutes: 0 };
    m.days++; m.answers += a.reviews; m.minutes += a.minutes;
    months.set(key, m);
  }
  main.appendChild(section('Activity', 'Answers per day over the last year, darker for quieter days and brighter for busier ones.',
    h('div', { cls: 'viz', 'data-chart': 'heatmap' }),
    vizTable('Answers per month', ['Month', 'Days studied', 'Answers', 'Minutes'],
      [...months].reverse().map(([k, m]) => [k, m.days, m.answers, m.minutes])),
  ));

  const next7 = st.forecast.slice(0, 7).reduce((n, d) => n + d.due, 0);
  main.appendChild(h('div', { cls: 'viz-pair' },
    section('Coming up', `${plural(next7, 'review')} due in the next 7 days, ${st.forecast[0].due} of them today.`,
      h('div', { cls: 'viz', 'data-chart': 'forecast' }),
      vizTable('Reviews due per day', ['Day', 'Reviews due'], st.forecast.map((d, i) => [i ? fmtDay(d.day) : 'Today', d.due]))),
    section('Remembered each week', 'Share of reviews not marked Again, for the last 12 weeks.',
      h('div', { cls: 'viz', 'data-chart': 'retention' }),
      vizTable('Reviews remembered per week', ['Week from', 'Reviews', 'Remembered'],
        st.retention.map(w => [fmtDay(w.start), w.reviews, w.reviews ? `${pct(w.recalled, w.reviews)}%` : '·']))),
  ));

  // Answer buttons: one small chart for new and learning cards, one for reviews.
  const split = (title, counts) => {
    const total = counts.reduce((a, b) => a + b, 0);
    return h('div', { cls: 'button-split' },
      h('h3', {}, title, h('span', {}, ` · ${plural(total, 'answer')}`)),
      ...['Again', 'Hard', 'Good', 'Easy'].map((label, i) => h('div', { cls: 'split-row' },
        h('span', { cls: 'split-label' }, label),
        h('span', { cls: 'split-track' }, h('span', { cls: 'split-bar', style: `width:${total ? (100 * counts[i] / total).toFixed(1) : 0}%` })),
        h('span', { cls: 'split-value' }, total ? `${pct(counts[i], total)}%` : '·', h('span', {}, ` ${counts[i]}`)))));
  };
  main.appendChild(section('Answer buttons', 'How you graded cards in the last 30 days (practice not included).',
    h('div', { cls: 'split-pair' }, split('New and learning', st.buttons.learning), split('Reviews', st.buttons.review))));

  // Decks, in tree order.
  const byParent = new Map();
  for (const d of st.decks) byParent.set(d.parentId ?? null, [...(byParent.get(d.parentId ?? null) ?? []), d]);
  const ordered = [];
  const ids = new Set(st.decks.map(d => d.id));
  const walk = (parentId, depth) => (byParent.get(parentId) ?? []).sort(byName).forEach(d => { ordered.push([d, depth]); walk(d.id, depth + 1); });
  walk(null, 0);
  for (const d of st.decks) if (d.parentId && !ids.has(d.parentId)) ordered.push([d, 0]);
  main.appendChild(section('Decks', 'Each deck’s own cards. Young reviews come back within three weeks; mature ones after longer.',
    h('div', { cls: 'table-scroll' }, h('table', { cls: 'data-table' },
      h('thead', {}, h('tr', {}, ...['Deck', 'Cards', 'New', 'Young', 'Mature', 'Suspended', 'Due now', 'Remembered (30d)', 'Time (30d)']
        .map((label, i) => h('th', { scope: 'col', cls: i ? 'num' : null }, label)))),
      h('tbody', {}, ...ordered.map(([d, depth]) => h('tr', {},
        h('th', { scope: 'row', style: `padding-left:${0.625 + depth}rem` }, h('a', { href: '#' + paths.deck(d.id) }, d.name)),
        ...[d.cards, d.new, d.young, d.mature, d.suspended, d.dueToday,
          d.reviews30 ? `${pct(d.recalled30, d.reviews30)}% of ${d.reviews30}` : '·', d.minutes30 ? `${d.minutes30} min` : '·']
          .map(v => h('td', { cls: 'num' }, String(v)))))),
    )),
  ));

  main.appendChild(section('Most forgotten', 'The cards you’ve forgotten most often. Consider rewriting or splitting them.',
    st.forgotten.length ? h('div', { cls: 'table-scroll' }, h('table', { cls: 'data-table' },
      h('thead', {}, h('tr', {}, ...['Card', 'Deck', 'Forgotten', 'Last studied'].map((label, i) => h('th', { scope: 'col', cls: i > 1 ? 'num' : null }, label)))),
      h('tbody', {}, ...st.forgotten.map(c => h('tr', {},
        h('th', { scope: 'row' }, h('a', { href: '#' + paths.deck(c.deckId), onclick: () => { state.focusCardId = c.noteId; } },
          noteText(c.template === 'reverse' && c.ord === 1 ? c.back : c.front).slice(0, 120) || '(empty)')),
        h('td', {}, c.deckName),
        h('td', { cls: 'num' }, `${c.lapses}×`),
        h('td', { cls: 'num' }, fmtDate(c.lastReview))))),
    )) : h('p', { cls: 'viz-sub' }, 'Nothing forgotten yet.'),
  ));

  wrap.appendChild(main);
  return wrap;
}

async function loadStats() {
  const request = ++statsRequest, epoch = authEpoch;
  state.statsError = null;
  try {
    const detail = await api.get('/api/stats/detail');
    if (epoch !== authEpoch || request !== statsRequest) return;
    state.statsDetail = detail;
  } catch (e) {
    if (epoch !== authEpoch || request !== statsRequest) return;
    state.statsError = e.message;
  }
  if (state.view === 'stats') render();
}

// ── Modals ─────────────────────────────────────────────────────────────────
// Each modal keeps what's typed in modal.draft (bound with bindDraft), so it survives
// re-renders, and asks before discarding changes.
function openModal(modal, draft = {}) {
  if (state.demo && modal.type !== 'nothing-due') return signInNeeded();   // the demo has no use for any other dialog
  state.menuOpen = false;
  state.modal = { ...modal, draft: { ...draft }, initial: { ...draft },
    returnFocus: document.activeElement?.dataset?.key || null };
  render();
}
const modalDirty = m => !!m && (m.dirty || Object.keys(m.draft || {}).some(k => (m.draft[k] ?? '') !== (m.initial?.[k] ?? '')));
async function closeModal({ force = false } = {}) {
  const m = state.modal;
  if (!m) return;
  if (!force && modalDirty(m)) {
    const discard = await ui.confirm({ title: 'Discard changes?', message: 'What you’ve entered in this dialog will be lost.',
      confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true });
    if (!discard || state.modal !== m) return;
  }
  state.modal = null;
  render();
  if (m.returnFocus) document.querySelector(`[data-key="${CSS.escape(m.returnFocus)}"]`)?.focus();
}
function bindDraft(modal, el, key) {
  el.dataset.key = `modal-${key}`;
  el.value = modal.draft[key] ?? '';
  const sync = () => { modal.draft[key] = el.value; };
  el.addEventListener('input', sync);
  el.addEventListener('change', sync);
  return el;
}
// Top-level decks are the account's subjects in Tidal, so they carry the subject's colour.
const DECK_COLORS = ['#007aff', '#30b0c7', '#34c759', '#ffcc00', '#ff9500', '#ff3b30', '#ff2d55', '#af52de', '#5856d6', '#00c7be', '#a2845e', '#8e8e93'];
const isDeckColor = c => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const deckColorDot = deck => !deck.parentId && isDeckColor(deck.color)
  ? h('span', { cls: 'deck-color', style: `background:${deck.color}`, 'aria-hidden': 'true' }) : null;

// Edit `deck`, or create a new one (inside `parentId`, if given).
function openDeckModal(deck, parentId = null) {
  openModal({ type: 'deck', editId: deck?.id ?? null },
    { name: deck?.name ?? '', desc: deck?.description ?? '', examId: deck?.examId ?? '', parentId: deck?.parentId ?? parentId ?? '',
      speechFront: deck?.speechFront ?? '', speechBack: deck?.speechBack ?? '', color: deck?.color ?? '' });
}

function viewModal() {
  const modal = state.modal;
  if (!modal) return null;
  // An entry that went while its dialog was open (deleted in Tidal) can't be saved: that would
  // post it as a new entry and bring it back.
  if (modal.type === 'exam' && modal.editId && !state.exams.some(e => e.id === modal.editId)) {
    setTimeout(() => {
      if (state.modal !== modal) return;
      closeModal({ force: true });
      toast('That entry was deleted elsewhere.');
    }, 0);
    return null;
  }
  const close = () => closeModal();
  let downOnBackdrop = false;
  const overlay = h('div', { cls: 'modal-overlay fade-in-fast',
    // Only a click that starts and ends on the backdrop closes the dialog, so selecting
    // text and releasing the mouse outside doesn't.
    onpointerdown: e => { downOnBackdrop = e.target === overlay; },
    onclick: e => { if (e.target === overlay && downOnBackdrop) close(); },
    onkeydown: e => trapTab(e, box),
  });
  const titleId = `modal-title-${modal.type}`;
  const box = h('div', { cls: ['bulk', 'generate', 'settings', 'card', 'import'].includes(modal.type) ? 'modal modal-wide' : 'modal',
    role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId });
  const title = text => h('h2', { id: titleId }, text);
  const d = modal.draft;
  modal.submit = null;

  if (modal.type === 'deck') {
    const existing = modal.editId ? (state.decks.find(x => x.id === modal.editId) ?? state.activeDeck) : null;
    const nameIn = bindDraft(modal, h('input', { cls: 'form-input', type: 'text', placeholder: 'e.g. Biology Chapter 4', maxlength: '100' }), 'name');
    const descIn = bindDraft(modal, h('textarea', { cls: 'form-textarea', placeholder: 'Optional description', maxlength: '1000' }), 'desc');
    // Upcoming exams, plus whichever entry the deck is already linked to. Coursework can't be
    // picked, but one the deck already has stays, so the deck can still be saved.
    const linkable = state.exams
      .filter(ex => ex.id === existing?.examId || (!isCoursework(ex) && examEnd(ex) > Date.now()))
      .sort((a, b) => a.examAt - b.examAt);
    const examIn = h('select', { cls: 'form-input' },
      h('option', { value: '' }, 'No exam'),
      ...linkable.map(ex => h('option', { value: ex.id }, `${ex.name} · ${isCoursework(ex) ? 'due ' : ''}${fmtExamWhen(ex.examAt)}`)),
    );
    bindDraft(modal, examIn, 'examId');
    // Any deck except this one and those inside it, shown with its path.
    const blocked = new Set(existing ? subtreeOf(existing).map(x => x.id) : []);
    const parents = state.decks.filter(x => !blocked.has(x.id)).map(x => [x.id, deckPath(x)]).sort((a, b) => a[1].localeCompare(b[1]));
    const parentIn = h('select', { cls: 'form-input' },
      h('option', { value: '' }, 'Nothing (a top-level deck)'),
      ...parents.map(([id, label]) => h('option', { value: id }, label)));
    bindDraft(modal, parentIn, 'parentId');
    parentIn.addEventListener('change', () => render());   // the exam hint depends on it
    const inherited = !d.examId && d.parentId ? examOf(deckById(d.parentId)) : null;

    const submit = () => {
      const name = d.name.trim();
      if (!name) { nameIn.focus(); return; }
      const fields = { name, description: d.desc.trim(), examId: d.examId || null, parentId: d.parentId || null,
        speechFront: d.speechFront || '', speechBack: d.speechBack || '' };
      if (!d.parentId) fields.color = isDeckColor(d.color) ? d.color : null;
      if (existing) A.updateDeck(existing.id, fields);
      else          A.createDeck(fields);
    };
    modal.submit = submit;
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });

    box.appendChild(title(existing ? 'Edit deck' : d.parentId ? 'New sub-deck' : 'New deck'));
    box.appendChild(field('Name', nameIn));
    box.appendChild(field('Description', descIn));
    if (state.decks.length) {
      box.appendChild(field('Inside', parentIn, 'Studying a deck includes the decks inside it.'));
    }
    if (!d.parentId) {
      const swatches = h('div', { cls: 'deck-swatches', role: 'radiogroup', 'aria-label': 'Colour' },
        ...DECK_COLORS.map(c => h('button', {
          type: 'button', cls: `deck-swatch${d.color === c ? ' on' : ''}`, style: `background:${c}`,
          role: 'radio', 'aria-checked': String(d.color === c), 'aria-label': `Colour ${c}`,
          onclick: () => { d.color = c; render(); },
        })));
      box.appendChild(h('div', { cls: 'form-group' },
        h('div', { cls: 'form-label' }, 'Colour'), swatches,
        h('div', { cls: 'form-hint' }, 'Top-level decks are your subjects: the name and colour stay in step with Tidal and Notes.')));
    }
    // Read-aloud languages: the browser's voices (plus whatever the deck already has set).
    const langPicker = key => {
      const langs = [...new Set([...speechLanguages(), d[key]].filter(Boolean))].sort();
      return bindDraft(modal, h('select', { cls: 'form-input' }, h('option', { value: '' }, d.parentId ? 'Same as the deck it’s inside' : 'Browser’s default'),
        ...langs.map(l => h('option', { value: l }, languageName(l)))), key);
    };
    if (speech) {
      box.appendChild(h('div', { cls: 'form-group' },
        h('div', { cls: 'form-label' }, 'Read aloud in'),
        h('div', { cls: 'exam-form-row' }, field('Fronts', langPicker('speechFront')), field('Backs', langPicker('speechBack'))),
        h('div', { cls: 'form-hint' }, 'For Read aloud while studying. Pick the language each side is written in.')));
    }
    box.appendChild(field('Linked exam', examIn, inherited
      ? `Uses “${inherited.name}” from the deck it’s inside, unless you pick another here.`
      : linkable.length
        ? 'Pick the exam this deck is for. Its countdown shows on the deck, and decks inside it use it too.'
        : 'No exams yet. Add one on the Exams / Coursework page to link it here.'));
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost',   onclick: close  }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: submit }, existing ? 'Save' : 'Create deck'),
    ));

  } else if (modal.type === 'card') {
    const existing = modal.editId ? modal.editCard : null;
    const cloze = d.template === 'cloze';
    const typeRow = h('div', { cls: 'bulk-sep-select', role: 'radiogroup', 'aria-label': 'Card type' });
    for (const [k, label, hint] of [['basic', 'Basic', 'One card: front → back'], ['reverse', 'Basic + reverse', 'Two cards: front → back and back → front'],
      ['cloze', 'Cloze', 'Hide parts of a sentence: one card per {{c1::…}} number']]) {
      typeRow.appendChild(h('button', { cls: `bulk-sep-option${k === d.template ? ' active' : ''}`, role: 'radio', 'aria-checked': String(k === d.template),
        title: hint, onclick: () => { d.template = k; modal.error = null; render(); } }, label));
    }
    const frontIn = bindDraft(modal, h('textarea', { cls: 'form-textarea',
      placeholder: cloze ? 'The {{c1::mitochondria}} makes {{c2::ATP}}.' : 'Question, term, or concept…' }), 'front');
    const backIn  = bindDraft(modal, h('textarea', { cls: 'form-textarea',
      placeholder: cloze ? 'Optional: anything to show with the answer' : 'Answer or definition…' }), 'back');
    const tagsIn  = bindDraft(modal, h('input', { cls: 'form-input', type: 'text', placeholder: 'e.g. biology chapter-4', autocomplete: 'off' }), 'tags');
    // How many cards the note makes, updated as you type.
    const makes = h('span', { cls: 'form-hint', 'aria-live': 'polite' });
    const updateMakes = () => {
      const n = Notes.ordsFor(d.template, d.front).length;
      makes.textContent = d.template === 'cloze' ? (n ? `Makes ${plural(n, 'card')}, one per cloze number.` : 'Wrap answers in {{c1::…}} to make cards.')
        : d.template === 'reverse' ? 'Makes 2 cards, studied on different days.' : '';
    };
    frontIn.addEventListener('input', updateMakes);
    updateMakes();
    frontIn.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'c') { e.preventDefault(); wrapCloze(frontIn, modal, e.altKey); }
    });
    const clozeBtn = h('button', { cls: 'btn btn-ghost btn-sm', type: 'button', title: `Hide the selected text in a new cloze (${cmdKey}+Shift+C; add Alt for the same number)`,
      onclick: () => wrapCloze(frontIn, modal) }, '{{c…}} Cloze selection');
    acceptImages(frontIn, modal, 'front');
    acceptImages(backIn, modal, 'back');
    const imageIn = h('input', { type: 'file', hidden: true, multiple: true, accept: IMAGE_TYPES.join(',') });
    imageIn.addEventListener('change', () => { const files = [...imageIn.files]; imageIn.value = ''; addImages(files, modal, modal.imageField || 'front'); });
    const imageBtn = h('button', { cls: 'btn btn-ghost btn-sm', type: 'button', title: 'Add a picture to the side you were last typing in. You can also paste or drop one.',
      onclick: () => imageIn.click() }, 'Image…');

    const submit = async (keepOpen = false) => {
      const note = { template: d.template, front: d.front.trim(), back: d.back.trim(), tags: Notes.parseTags(d.tags) };
      const problem = Notes.problem(note.template, note.front, note.back);
      if (problem) {
        modal.error = problem;
        render();
        document.querySelector(`[data-key="modal-${/Back/.test(problem) ? 'back' : 'front'}"]`)?.focus();
        return;
      }
      if (existing) { await A.saveNote(existing.noteId, note); return; }
      try {
        await A.createNote(modal.deckId, note);
      } catch (e) { toast(e.message, { type: 'error' }); return; }
      state.lastNote = { template: d.template, tags: d.tags };
      if (keepOpen) {
        modal.draft = { front: '', back: '', template: d.template, tags: d.tags };
        modal.initial = { ...modal.draft };
        modal.error = null;
        render();
        document.querySelector('[data-key="modal-front"]')?.focus();
        toast('Card added.', { type: 'success', duration: 1800 });
        return;
      }
      state.modal = null; render();
    };
    modal.submit = () => submit(false);

    box.appendChild(title(existing ? 'Edit card' : 'New card'));
    if (modal.error) box.appendChild(h('div', { cls: 'auth-error', role: 'alert' }, modal.error));
    box.appendChild(h('div', { cls: 'form-group' }, h('div', { cls: 'form-label' }, 'Card type'), typeRow));
    box.appendChild(field(cloze ? 'Text' : 'Front', frontIn, [
      cloze ? 'Wrap each answer in {{c1::answer}}, or {{c1::answer::hint}}. ' : '',
      'Markdown & LaTeX supported: **bold**, *italic*, `code`, $x^2$, $$\\int_0^1$$. Paste or drop pictures.',
    ]));
    box.appendChild(h('div', { cls: 'note-editor-tools' }, clozeBtn, imageBtn, imageIn, makes));
    box.appendChild(field(cloze ? 'Extra (optional)' : 'Back', backIn));
    box.appendChild(field('Tags', tagsIn, 'Separate tags with spaces. Filter by them in the card list.'));
    const formActs = h('div', { cls: 'form-actions' },
      h('span', { cls: 'form-shortcut' }, h('kbd', {}, cmdKey), h('kbd', {}, 'Enter'), ' to save'),
      h('button', { cls: 'btn btn-ghost', onclick: close }, 'Cancel'));
    if (!existing) formActs.appendChild(h('button', { cls: 'btn btn-ghost', onclick: () => submit(true) }, 'Add & continue'));
    formActs.appendChild(h('button', { cls: 'btn btn-primary', onclick: () => submit(false) }, existing ? 'Save' : 'Add card'));
    box.appendChild(formActs);

  } else if (modal.type === 'exam') {
    const existing = modal.editId ? state.exams.find(e => e.id === modal.editId) : null;
    const work = d.kind === 'coursework';
    const nameIn  = bindDraft(modal, h('input', { cls: 'form-input', type: 'text', placeholder: work ? 'e.g. CS101 Essay' : 'e.g. CS101 Final Exam', maxlength: '200' }), 'name');
    const whenIn  = bindDraft(modal, h('input', { cls: 'form-input', type: 'datetime-local' }), 'when');
    const durIn   = bindDraft(modal, h('input', { cls: 'form-input', type: 'number', min: '0', max: '1440', placeholder: 'e.g. 120' }), 'dur');
    const locIn   = bindDraft(modal, h('input', { cls: 'form-input', type: 'text', placeholder: 'e.g. Hall B, Building 4', maxlength: '200' }), 'loc');
    const notesIn = bindDraft(modal, h('textarea', { cls: 'form-textarea', placeholder: 'Optional notes (topics to focus on, materials allowed…)', maxlength: '2000' }), 'notes');
    // Subjects are the top-level decks.
    const subjectIn = bindDraft(modal, h('select', { cls: 'form-input' },
      h('option', { value: '' }, 'No subject'),
      ...state.decks.filter(x => !x.parentId).sort(byName).map(x => h('option', { value: x.id }, x.name))), 'subject');
    const typeRow = h('div', { cls: 'bulk-sep-select', role: 'radiogroup', 'aria-label': 'Type' });
    for (const [k, label] of [['exam', 'Exam'], ['coursework', 'Coursework']]) {
      typeRow.appendChild(h('button', { type: 'button', cls: `bulk-sep-option${k === d.kind ? ' active' : ''}`, role: 'radio', 'aria-checked': String(k === d.kind),
        onclick: () => { d.kind = k; render(); } }, label));
    }

    const submit = () => {
      const name = d.name.trim();
      if (!name) { nameIn.focus(); return; }
      const ts = inputToTs(d.when);
      if (!Number.isFinite(ts)) { whenIn.focus(); return; }
      const data = {
        kind: work ? 'coursework' : 'exam',
        name,
        examAt: ts,
        location: work ? '' : d.loc.trim(),
        notes:    d.notes.trim(),
        durationMin: !work && d.dur ? parseInt(d.dur, 10) : null,
        // A subject deleted since is no subject: a dead id would be refused.
        subjectDeckId: subjectDeckOf(d.subject)?.id ?? null,
      };
      // One request at a time: a double-click on a slow link must not make two entries.
      if (modal.saving) return;
      modal.saving = true;
      (existing ? A.updateExam(existing.id, data) : A.createExam(data)).finally(() => { modal.saving = false; });
    };
    modal.submit = submit;
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); whenIn.focus(); } });

    box.appendChild(title(existing ? 'Edit entry' : 'New entry'));
    box.appendChild(h('div', { cls: 'form-group' }, h('div', { cls: 'form-label' }, 'Type'), typeRow));
    box.appendChild(field('Name', nameIn));
    box.appendChild(field('Subject', subjectIn, 'Shown on the entry and in Tidal. It doesn’t link a deck or change your schedule.'));
    box.appendChild(work
      ? field('Due', whenIn)
      : h('div', { cls: 'exam-form-row' }, field('Date & time', whenIn), field('Duration (minutes)', durIn)));
    if (!work) box.appendChild(field('Location', locIn));
    box.appendChild(field('Notes', notesIn));
    box.appendChild(h('div', { cls: 'form-actions' },
      existing ? h('button', { cls: 'btn btn-danger', onclick: () => { state.modal = null; A.deleteExam(existing.id); } }, 'Delete') : null,
      h('button', { cls: 'btn btn-ghost',   onclick: close  }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: submit }, existing ? 'Save' : 'Add entry'),
    ));

  } else if (modal.type === 'settings') {
    const s = state.settings || { newPerDay: 20 };
    box.appendChild(title('Settings'));

    // Studying
    const perDayIn = bindDraft(modal, h('input', { cls: 'form-input', type: 'number', min: '0', max: '9999', style: 'max-width: 6.875rem;' }), 'newPerDay');
    const savePerDay = async () => {
      const n = Number(d.newPerDay);
      if (!Number.isInteger(n) || n < 0 || n > 9999) { perDayIn.focus(); return; }
      if (await A.saveNewPerDay(n)) {
        modal.initial.newPerDay = d.newPerDay;
        toast(`New cards per day set to ${n}.`, { type: 'success' });
      }
    };
    perDayIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); savePerDay(); } });
    perDayIn.id = `f${++fieldSeq}`;
    perDayIn.setAttribute('aria-describedby', perDayIn.id + '-hint');
    box.appendChild(h('h3', { cls: 'settings-section-label' }, 'Studying'));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label', for: perDayIn.id }, 'New cards per day, per deck'),
      h('div', { cls: 'inline-field' }, perDayIn, h('button', { cls: 'btn btn-ghost', onclick: savePerDay }, 'Save')),
      h('div', { cls: 'form-hint', id: perDayIn.id + '-hint' }, 'How many unseen cards each deck introduces per day. Reviews are never limited.'),
    ));

    // Target recall and personal FSRS parameters
    const retentionIn = h('select', { cls: 'form-input', style: 'max-width: 16.25rem;', 'data-key': 'settings-retention' },
      ...[0.8, 0.85, 0.88, 0.9, 0.92, 0.95].map(r => h('option', { value: String(r) },
        `${Math.round(r * 100)}%${r === 0.9 ? ' (recommended)' : r < 0.9 ? ': fewer reviews' : ': more reviews'}`)));
    retentionIn.value = String(s.desiredRetention ?? 0.9);
    retentionIn.addEventListener('change', () => A.saveRetention(Number(retentionIn.value)));
    box.appendChild(field('Target recall', retentionIn,
      'How likely you should be to remember a card when it comes back. Higher means shorter gaps and more reviews.'));

    const enough = s.optimizableReviews >= s.minOptimizeReviews;
    const optimizing = modal.optimizing;
    box.appendChild(h('div', { cls: 'form-group' },
      h('div', { cls: 'form-label' }, 'Personal scheduling'),
      h('p', { cls: 'form-hint', style: 'margin: 0 0 8px;' }, s.fsrsParams
        ? `Fitted to your own answers ${fmtDate(s.fsrsOptimizedAt)}. Re-run it every month or two as your history grows.`
        : enough
          ? 'Using the standard FSRS settings. You have enough history to fit them to how you remember.'
          : `Using the standard FSRS settings. After ${s.minOptimizeReviews} reviews it can fit them to how you remember (${s.optimizableReviews} so far).`),
      h('div', { cls: 'inline-field' },
        h('button', { cls: 'btn btn-ghost', disabled: !enough || optimizing, onclick: () => A.optimize() },
          optimizing ? 'Optimising…' : 'Optimise for me'),
        s.fsrsParams ? h('button', { cls: 'btn btn-ghost', disabled: optimizing, onclick: () => A.resetOptimization() }, 'Back to standard') : null,
      ),
    ));

    // AI card generation: the key is kept in Tidal.
    box.appendChild(h('h3', { cls: 'settings-section-label' }, 'AI card generation'));
    box.appendChild(h('div', { cls: 'form-group' },
      h('p', { cls: 'form-hint', style: 'margin: 0 0 8px;' }, 'Uses the AI key in your Tidal account.'),
      state.tidalUrl ? h('div', { cls: 'settings-row-actions' },
        h('a', { cls: 'btn btn-ghost', href: tidalSettingsHref(), target: '_blank', rel: 'noopener noreferrer' }, 'Open Tidal settings')) : null,
    ));

    // Reminders. What's typed is kept on the dialog (not its draft), so it survives
    // re-renders without making the dialog ask before closing.
    const r = s.reminders || { hasUrl: false, service: 'ntfy', time: '', examReminders: true };
    modal.rem ??= { service: r.service, url: '', time: r.time || '08:00', exams: r.examReminders };
    const rem = modal.rem;
    const serviceRow = h('div', { cls: 'bulk-sep-select', role: 'radiogroup', 'aria-label': 'Send reminders with' });
    for (const [k, label] of [['ntfy', 'ntfy'], ['discord', 'Discord'], ['slack', 'Slack']]) {
      serviceRow.appendChild(h('button', { cls: `bulk-sep-option${rem.service === k ? ' active' : ''}`, role: 'radio', 'aria-checked': String(rem.service === k),
        onclick: () => { rem.service = k; render(); } }, label));
    }
    const placeholders = { ntfy: 'https://ntfy.sh/a-long-secret-topic-name', discord: 'https://discord.com/api/webhooks/…', slack: 'https://hooks.slack.com/services/…' };
    const urlIn = h('input', { cls: 'form-input', type: 'url', autocomplete: 'off', placeholder: placeholders[rem.service], value: rem.url, 'data-key': 'settings-rem-url' });
    urlIn.addEventListener('input', () => { rem.url = urlIn.value; });
    const timeIn = h('input', { cls: 'form-input', type: 'time', value: rem.time, style: 'max-width: 8.125rem;', 'data-key': 'settings-rem-time' });
    timeIn.addEventListener('input', () => { rem.time = timeIn.value; });
    const examsIn = h('input', { type: 'checkbox', cls: 'card-check', 'data-key': 'settings-rem-exams' });
    examsIn.checked = rem.exams;
    examsIn.addEventListener('change', () => { rem.exams = examsIn.checked; });
    const saveReminders = async () => {
      if (!r.hasUrl && !rem.url.trim()) { urlIn.focus(); return; }
      if (!rem.time) { timeIn.focus(); return; }
      const ok = await A.saveReminders({ service: rem.service, time: rem.time, examReminders: rem.exams, ...(rem.url.trim() ? { url: rem.url.trim() } : {}) });
      if (ok) rem.url = '';
    };
    const helpText = {
      ntfy: ['Install the ', h('a', { href: 'https://ntfy.sh', target: '_blank', rel: 'noopener noreferrer' }, 'ntfy'),
        ' app, subscribe to a topic with a long, hard-to-guess name, and paste its address here.',
        r.allowPrivate ? ' Your own ntfy server on this network works too.'
          : state.user?.role === 'admin' ? ' Your own ntfy server on this network needs the server’s setting for private reminder addresses (see the README).'
          : ' Reminders can’t go to addresses on a private network.'],
      discord: 'In a Discord channel: Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL.',
      slack: 'Create a Slack app with an Incoming Webhook for a channel, and paste its URL.',
    };
    box.appendChild(h('h3', { cls: 'settings-section-label' }, 'Reminders'));
    box.appendChild(h('p', { cls: 'form-hint', style: 'margin: -4px 0 12px;' },
      'A message each day with what’s due and any exams coming up, and one the day before each exam or piece of coursework.'));
    box.appendChild(h('div', { cls: 'form-group' }, h('div', { cls: 'form-label' }, 'Send with'), serviceRow));
    box.appendChild(field(r.hasUrl ? 'Replace the address' : 'Address', urlIn, helpText[rem.service]));
    box.appendChild(h('div', { cls: 'form-group inline-field' },
      h('label', { cls: 'form-label', for: timeIn.id = timeIn.id || `f${++fieldSeq}`, style: 'margin: 0;' }, 'Every day at'), timeIn,
      h('label', { cls: 'check-row' }, examsIn, h('span', {}, 'and the day before each exam or deadline'))));
    box.appendChild(h('div', { cls: `reminder-status${r.lastError ? ' failed' : ''}`, role: 'status' },
      r.hasUrl
        ? `Sending to ${r.where}${r.time ? ` every day at ${r.time}${r.timeZone && r.timeZone !== TZ ? ` (${r.timeZone} time)` : ''}` : ', but no daily time is set'}.`
        : 'Not set up yet.',
      r.lastError ? ` The last message failed: ${r.lastError}` : ''));
    box.appendChild(h('div', { cls: 'settings-row-actions' },
      r.hasUrl ? h('button', { cls: 'btn btn-danger', onclick: () => A.saveReminders({ url: '', time: '' }) }, 'Turn off') : null,
      r.hasUrl ? h('button', { cls: 'btn btn-ghost', onclick: () => A.testReminder() }, 'Send a test') : null,
      h('button', { cls: 'btn btn-primary', onclick: saveReminders }, 'Save reminders')));

    // Account
    box.appendChild(h('h3', { cls: 'settings-section-label' }, 'Account'));
    box.appendChild(h('div', { cls: 'form-group' },
      h('div', { cls: 'form-label' }, signedInAs()),
      h('p', { cls: 'form-hint', style: 'margin: 0 0 8px;' },
        'Your name, password and sign-in options are kept in Tidal, which GetFlashed and Notes both use.'),
      state.tidalUrl ? h('div', { cls: 'settings-row-actions' },
        h('a', { cls: 'btn btn-ghost', href: state.tidalUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Manage your account in Tidal')) : null,
    ));
    box.appendChild(h('div', { cls: 'form-group' },
      h('div', { cls: 'form-label' }, 'Your data'),
      h('p', { cls: 'form-hint', style: 'margin: 0 0 8px;' },
        'A full backup is one file with everything in your account: decks, cards and their schedules, your history, exams, pictures and these settings. Restoring one replaces what’s here.'),
      h('div', { cls: 'inline-field' },
        h('a', { cls: 'btn btn-ghost', href: '/api/account/export', download: '' }, h('span', { html: I.download }), 'Download a full backup'),
        h('button', { cls: 'btn btn-ghost', onclick: () => openImport() }, h('span', { html: I.upload }), 'Import or restore…')),
    ));
    box.appendChild(h('div', { cls: 'settings-row-actions spread' },
      h('button', { cls: 'btn btn-ghost', onclick: () => A.signOutOthers() }, 'Sign out other devices'),
      h('button', { cls: 'btn btn-danger', onclick: () => A.deleteMyData() }, 'Delete my GetFlashed data…'),
    ));
    box.appendChild(h('div', { cls: 'form-actions' }, h('button', { cls: 'btn btn-ghost', onclick: close }, 'Close')));

  } else if (modal.type === 'signin-needed') {
    box.appendChild(title(AccountPage.SIGN_IN_NEEDED));
    if (state.waiting) {
      box.appendChild(h('p', { cls: 'dialog-message' }, 'Your account is waiting for approval. This opens once it has been approved.'));
    } else {
      box.appendChild(h('p', { cls: 'dialog-message' }, 'This needs an account. The sample decks here are a preview, and nothing in them is saved.'));
      box.appendChild(h('div', { cls: 'signin-card dialog-signin' }, ...signInLinks()));
    }
    box.appendChild(h('div', { cls: 'form-actions' }, h('button', { cls: 'btn btn-ghost', onclick: close }, 'Close')));

  } else if (modal.type === 'nothing-due') {
    box.appendChild(title('Nothing to study right now'));
    box.appendChild(h('p', { cls: 'dialog-message' },
      modal.nextDue
        ? `You're all caught up. The next card is due ${fmtUntil(modal.nextDue)}.`
        : 'You’re all caught up, and today’s new cards are done.'));
    box.appendChild(h('p', { cls: 'dialog-message' },
      modal.deckId
        ? 'You can practise the whole deck anyway; practice doesn’t change when cards are due.'
        : 'Open a deck to practise it, or add more cards.'));
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost', onclick: close }, 'Close'),
      modal.deckId ? h('button', { cls: 'btn btn-primary', onclick: () => A.practice(modal.deckId) }, 'Practise anyway') : null,
    ));

  } else if (modal.type === 'import') {
    buildImportModal(modal, box, title, close);

  } else if (modal.type === 'generate') {
    buildGenerateModal(modal, box, title, close);

  } else if (modal.type === 'bulk') {
    const textarea = bindDraft(modal, h('textarea', { cls: 'form-textarea bulk-textarea', placeholder:
      'Paste one card per line. Common formats are detected automatically:\n\nphotosynthesis: process by which plants convert light into energy\nmitosis - cell division producing two identical daughter cells\nDNA\tdeoxyribonucleic acid\nThe {{c1::mitochondria}} makes {{c2::ATP}}   (a cloze card)\n\nUse a tab, " - ", ": ", " = " or " | " between term and definition.' }), 'text');
    const info    = h('div', { cls: 'bulk-info', 'aria-live': 'polite' });
    const preview = h('div', { cls: 'bulk-preview' });
    // Lines with a cloze are cloze notes; the rest take the chosen type.
    const parsed = () => parseBulk(d.text, d.sep).map(c => c.template ? c : { ...c, template: d.template || 'basic' });
    const refresh = () => {
      const cards = parsed();
      info.innerHTML = '';
      info.appendChild(h('span', {}, 'Detected ', h('strong', {}, String(cards.length)), ` card${cards.length !== 1 ? 's' : ''}`));
      preview.innerHTML = '';
      if (cards.length === 0) preview.appendChild(h('div', { cls: 'bulk-preview-empty' }, 'Preview will show here'));
      else {
        cards.slice(0, 30).forEach(c => preview.appendChild(h('div', { cls: 'bulk-preview-row' },
          h('span', {}, noteText(c.front)), h('span', {}, c.template === 'cloze' ? 'Cloze' : c.back))));
        if (cards.length > 30) preview.appendChild(h('div', { cls: 'bulk-preview-empty' }, `… and ${cards.length - 30} more`));
      }
    };
    textarea.addEventListener('input', refresh);

    const sepRow = h('div', { cls: 'bulk-sep-select', role: 'radiogroup', 'aria-label': 'Separator' });
    [['auto', 'Auto'], ['tab', 'Tab'], ['dash', '- dash'], ['colon', ': colon'], ['equals', '= equals'], ['pipe', '| pipe']].forEach(([k, label]) => {
      sepRow.appendChild(h('button', { cls: `bulk-sep-option${k === d.sep ? ' active' : ''}`, role: 'radio', 'aria-checked': String(k === d.sep),
        onclick: () => { d.sep = k; render(); } }, label));
    });
    const typeRow = h('div', { cls: 'bulk-sep-select', role: 'radiogroup', 'aria-label': 'Card type' });
    [['basic', 'Basic'], ['reverse', 'Basic + reverse']].forEach(([k, label]) => {
      typeRow.appendChild(h('button', { cls: `bulk-sep-option${k === (d.template || 'basic') ? ' active' : ''}`, role: 'radio',
        'aria-checked': String(k === (d.template || 'basic')), onclick: () => { d.template = k; render(); } }, label));
    });

    const submit = async () => {
      const cards = parsed();
      if (cards.length === 0) { toast('No cards detected. Check the separator.', { type: 'error' }); return; }
      try {
        const n = await A.bulkAddCards(modal.deckId, cards);
        state.modal = null;
        render();
        toast(n < cards.length ? `Added ${n} of ${cards.length} cards (some had empty fields).` : `Added ${plural(n, 'card')}.`, { type: 'success' });
      } catch (e) { toast(e.message, { type: 'error' }); }
    };
    modal.submit = submit;

    box.appendChild(title('Bulk add cards'));
    box.appendChild(h('div', { cls: 'form-group' }, h('div', { cls: 'form-label' }, 'Separator'), sepRow));
    box.appendChild(h('div', { cls: 'form-group' }, h('div', { cls: 'form-label' }, 'Card type'), typeRow));
    box.appendChild(field('Paste cards', textarea));
    box.appendChild(info);
    box.appendChild(preview);
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost', onclick: close }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: submit }, 'Add cards'),
    ));
    refresh();
  }

  overlay.appendChild(box);
  // Focus the first field once, when the dialog opens (not on every re-render).
  if (!modal.focused) {
    modal.focused = true;
    setTimeout(() => box.querySelector('input:not([type="checkbox"]), textarea, select, .btn-primary')?.focus(), 30);
  }
  return overlay;
}

function buildGenerateModal(modal, box, title, close) {
  const d = modal.draft;
  if (modal.step === 'input') {
    const modeRow = h('div', { cls: 'bulk-sep-select', role: 'radiogroup', 'aria-label': 'Source' });
    [['notes', 'From notes'], ['topic', 'From topic']].forEach(([k, label]) => {
      modeRow.appendChild(h('button', { cls: `bulk-sep-option${k === modal.mode ? ' active' : ''}`, role: 'radio', 'aria-checked': String(k === modal.mode),
        onclick: () => { modal.mode = k; render(); } }, label));
    });
    const input = bindDraft(modal, h('textarea', {
      cls: 'form-textarea bulk-textarea',
      placeholder: modal.mode === 'topic'
        ? 'e.g. The Krebs cycle, or French Revolution causes'
        : 'Paste your notes here, or drop a PDF / DOCX / TXT file below.',
    }), 'input');

    const fileStatus = h('div', { cls: 'file-status', role: 'status' }, modal.fileStatus?.text || '');
    if (modal.fileStatus) fileStatus.style.color = modal.fileStatus.color;
    const fileInput  = h('input', { type: 'file', hidden: true, accept: '.pdf,.docx,.txt,.md,.markdown,application/pdf,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    // Puts extracted text in the notes box (at most 120k characters) and says what was loaded.
    const useText = (text, what) => {
      if (!text.trim()) throw new Error('No text could be extracted from that file.');
      d.input = text.slice(0, 120000);
      modal.fileStatus = { text: `Loaded ${what} (${d.input.length.toLocaleString()} characters)${text.length > 120000 ? ' · cut to the first 120k' : ''}`, color: 'var(--accent)' };
    };
    const handleFile = async file => {
      if (!file) return;
      modal.fileStatus = { text: `Reading ${file.name}…`, color: 'var(--text-2)' };
      modal.pdf = null;
      render();
      try {
        if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
          const doc = await loadPdf(file);
          modal.pdf = { doc, name: file.name, pages: doc.numPages };
          Object.assign(d, { pdfFrom: '1', pdfTo: String(doc.numPages) });
          useText(await pdfText(doc, 1, doc.numPages), `${file.name}, all ${plural(doc.numPages, 'page')}`);
        } else {
          useText(await A.extractFileText(file), file.name);
        }
      } catch (e) {
        modal.fileStatus = { text: e.message || 'Failed to read file', color: 'var(--red)' };
      }
      render();
    };
    // Just some pages of a loaded PDF, e.g. one chapter.
    const usePages = async () => {
      const { doc, name, pages } = modal.pdf;
      const from = Math.max(1, Math.min(pages, parseInt(d.pdfFrom, 10) || 1));
      const to = Math.max(from, Math.min(pages, parseInt(d.pdfTo, 10) || pages));
      Object.assign(d, { pdfFrom: String(from), pdfTo: String(to) });
      modal.fileStatus = { text: `Reading pages ${from}–${to}…`, color: 'var(--text-2)' };
      render();
      try { useText(await pdfText(doc, from, to), `${name}, ${from === to ? `page ${from}` : `pages ${from}–${to}`}`); }
      catch (e) { modal.fileStatus = { text: e.message || 'Failed to read those pages', color: 'var(--red)' }; }
      render();
    };
    const pageRange = modal.pdf ? h('div', { cls: 'inline-field pdf-range' },
      h('span', { cls: 'form-hint', style: 'margin:0' }, 'Pages'),
      bindDraft(modal, h('input', { cls: 'form-input', type: 'number', min: '1', max: String(modal.pdf.pages), 'aria-label': 'First page' }), 'pdfFrom'),
      h('span', { cls: 'form-hint', style: 'margin:0' }, 'to'),
      bindDraft(modal, h('input', { cls: 'form-input', type: 'number', min: '1', max: String(modal.pdf.pages), 'aria-label': 'Last page' }), 'pdfTo'),
      h('span', { cls: 'form-hint', style: 'margin:0' }, `of ${modal.pdf.pages}`),
      h('button', { cls: 'btn btn-ghost btn-sm', type: 'button', onclick: usePages }, 'Use these pages')) : null;
    fileInput.addEventListener('change', e => handleFile(e.target.files[0]));
    const dropZone = h('button', { cls: 'drop-zone', type: 'button', onclick: () => fileInput.click() },
      h('span', { html: I.upload }), h('span', {}, 'Click or drop a file: PDF, DOCX, TXT or MD'));
    dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('dragging'); });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragging'));
    dropZone.addEventListener('drop', e => { e.preventDefault(); dropZone.classList.remove('dragging'); handleFile(e.dataTransfer.files[0]); });

    const countIn = bindDraft(modal, h('input', { cls: 'form-input', type: 'number', min: '1', max: '40', style: 'max-width: 5.625rem;' }), 'count');

    const submit = async () => {
      const text = d.input.trim();
      if (!text) { input.focus(); return; }
      const count = Math.max(1, Math.min(40, parseInt(d.count, 10) || 15));
      modal.step = 'loading';
      modal.error = null;
      modal.count = count;
      render();
      try {
        const [cards, existing] = await Promise.all([
          A.generateCards(modal.deckId, modal.mode, text, count),
          api.get(`/api/decks/${modal.deckId}/cards?subdecks=1`).catch(() => []),
        ]);
        if (state.modal !== modal) return;   // closed while waiting
        modal.cards = flagDuplicates(cards, existing);
        modal.step = 'preview';
        modal.dirty = true;
      } catch (e) {
        if (state.modal !== modal) return;
        modal.step = 'input';
        modal.error = e.message || 'Generation failed';
      }
      render();
    };
    modal.submit = submit;

    box.appendChild(title('Generate with AI'));
    if (modal.error) box.appendChild(h('div', { cls: 'auth-error', role: 'alert' }, modal.error, ...tidalKeyLink(modal.error)));
    box.appendChild(h('div', { cls: 'form-group' }, h('div', { cls: 'form-label' }, 'Source'), modeRow));
    box.appendChild(field(modal.mode === 'topic' ? 'Topic' : 'Notes', input));
    if (modal.mode === 'notes') box.appendChild(h('div', { cls: 'drop-wrap' }, dropZone, fileInput, fileStatus, pageRange));
    box.appendChild(h('div', { cls: 'form-group inline-field' },
      h('label', { cls: 'form-label', for: countIn.id = countIn.id || `f${++fieldSeq}`, style: 'margin: 0;' }, 'How many cards?'),
      countIn,
      h('span', { cls: 'form-hint', style: 'margin: 0;' }, '(1–40)'),
    ));
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost',   onclick: close }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: submit }, 'Generate'),
    ));

  } else if (modal.step === 'loading') {
    box.appendChild(title('Generating…'));
    box.appendChild(h('div', { cls: 'generate-wait', role: 'status' },
      `Asking the model for ${modal.count} cards. This usually takes 5–15 seconds.`));
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost', onclick: () => { modal.step = 'input'; modal.error = 'Cancelled.'; render(); } }, 'Cancel')));

  } else if (modal.step === 'preview') {
    const kept = () => modal.cards.filter(c => c.keep).length;
    const countEl = h('strong', {}, String(kept()));
    const list = h('div', { cls: 'generate-list' });
    modal.cards.forEach((c, idx) => {
      const frontEl = h('textarea', { cls: 'form-textarea', 'aria-label': `Card ${idx + 1} front`, 'data-key': `gen-front-${idx}` });
      frontEl.value = c.front;
      frontEl.addEventListener('input', () => { c.front = frontEl.value; });
      const backEl  = h('textarea', { cls: 'form-textarea', 'aria-label': `Card ${idx + 1} back`, 'data-key': `gen-back-${idx}` });
      backEl.value = c.back;
      backEl.addEventListener('input', () => { c.back = backEl.value; });
      const toggle = h('input', { type: 'checkbox', 'aria-label': `Keep card ${idx + 1}` });
      toggle.checked = c.keep;
      const row = h('div', { cls: `generate-row${c.keep ? '' : ' discarded'}` },
        h('div', { cls: 'generate-row-check' }, toggle, h('span', {}, String(idx + 1))),
        frontEl, backEl,
        c.duplicateOf ? h('div', { cls: 'generate-dup' }, `Looks like ${c.duplicateOf.inDeck ? 'a card already in this deck' : 'another card here'}: “${noteText(c.duplicateOf.text).slice(0, 90)}”`) : null);
      toggle.addEventListener('change', () => {
        c.keep = toggle.checked;
        row.classList.toggle('discarded', !c.keep);
        countEl.textContent = String(kept());
      });
      list.appendChild(row);
    });

    const addAll = async () => {
      const toSave = modal.cards.filter(c => c.keep && c.front.trim() && c.back.trim())
        .map(c => ({ front: c.front.trim(), back: c.back.trim() }));
      if (!toSave.length) { toast('Nothing to add. Tick at least one card.', { type: 'error' }); return; }
      try {
        const n = await A.bulkAddCards(modal.deckId, toSave);
        state.modal = null; render();
        toast(`Added ${plural(n, 'card')}.`, { type: 'success' });
      } catch (e) { toast(e.message, { type: 'error' }); }
    };
    modal.submit = addAll;

    box.appendChild(title('Review generated cards'));
    box.appendChild(h('p', { cls: 'dialog-message' }, 'Untick any you don’t want and edit the rest in place, then add them to the deck.'));
    const dups = modal.cards.filter(c => c.duplicateOf).length;
    box.appendChild(h('div', { cls: 'bulk-info' }, h('span', {}, countEl, ' of ', String(modal.cards.length), ' cards selected',
      dups ? ` · ${plural(dups, 'possible duplicate')} unticked` : '')));
    box.appendChild(list);
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost',   onclick: () => { modal.step = 'input'; modal.cards = []; modal.dirty = false; render(); } }, 'Start over'),
      h('button', { cls: 'btn btn-ghost',   onclick: () => closeModal() }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: addAll }, 'Add to deck'),
    ));
  }
}

// ── Overlays: Search & Shortcuts ───────────────────────────────────────────
function openSearch() {
  state.overlay = 'search';
  state.menuOpen = false;
  state.searchQuery = '';
  state.searchResults = { decks: [], cards: [] };
  state.searchIndex = 0;
  render();
  setTimeout(() => document.getElementById('search-input')?.focus(), 30);
}

function viewSearchOverlay() {
  if (state.overlay !== 'search') return null;
  const overlay = h('div', { cls: 'search-overlay fade-in-fast', onclick: e => { if (e.target === overlay) { state.overlay = null; render(); } } });
  const input = h('input', {
    id: 'search-input',
    cls: 'search-input',
    type: 'text',
    placeholder: 'Search decks and cards…',
    autocomplete: 'off',
    role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'search-results', 'aria-label': 'Search decks and cards',
    'data-key': 'search-input',
  });
  input.value = state.searchQuery;
  input.addEventListener('input', () => {
    const q = input.value;
    state.searchQuery = q;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => runSearch(q), 150);
  });
  input.addEventListener('keydown', e => {
    const items = searchItems();
    if (e.key === 'ArrowDown') { e.preventDefault(); if (items.length) { state.searchIndex = Math.min(items.length - 1, state.searchIndex + 1); renderSearchResults(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (items.length) { state.searchIndex = Math.max(0, state.searchIndex - 1); renderSearchResults(); } }
    else if (e.key === 'Enter') { e.preventDefault(); if (items.length) selectSearchResult(items[state.searchIndex]); }
  });

  const results = h('div', { cls: 'search-results', id: 'search-results', role: 'listbox', 'aria-label': 'Results' });
  const box = h('div', { cls: 'search-box', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Search' },
    h('div', { cls: 'search-input-wrap' }, h('span', { html: I.search }), input),
    results,
    h('div', { cls: 'search-hint' },
      h('span', {}, h('kbd', {}, '↑'), h('kbd', {}, '↓'), 'navigate'),
      h('span', {}, h('kbd', {}, '↵'), 'open'),
      h('span', {}, h('kbd', {}, 'esc'), 'close'),
    ),
  );
  overlay.appendChild(box);
  setTimeout(renderSearchResults, 0);
  return overlay;
}

function viewShortcutsOverlay() {
  if (state.overlay !== 'shortcuts') return null;
  const overlay = h('div', { cls: 'modal-overlay fade-in-fast', onclick: e => { if (e.target === overlay) { state.overlay = null; render(); } } });
  const kbd = label => h('kbd', {}, label);
  const row = (label, ...keys) => h('div', { cls: 'shortcut-row' },
    h('span', {}, label),
    h('div', { cls: 'shortcut-keys' }, ...keys),
  );
  const box = h('div', { cls: 'modal shortcuts-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'shortcuts-title' },
    h('h2', { id: 'shortcuts-title' }, 'Keyboard shortcuts'),
    h('div', { cls: 'shortcuts-grid' },
      h('div', { cls: 'shortcuts-section' },
        h('h3', {}, 'Anywhere'),
        h('div', { cls: 'shortcuts-list' },
          row('Open search',     kbd(cmdKey), kbd('K')),
          row('Show shortcuts',  kbd('?')),
          row('Close / cancel',  kbd('Esc')),
          row('Go home',         kbd('g'), kbd('h')),
          row('Go to exams',     kbd('g'), kbd('e')),
          row('Go to stats',     kbd('g'), kbd('s')),
          row('Save a dialog',   kbd(cmdKey), kbd('Enter')),
        ),
      ),
      h('div', { cls: 'shortcuts-section' },
        h('h3', {}, 'Studying'),
        h('div', { cls: 'shortcuts-list' },
          row('Flip card',       kbd('Space'), h('span', { cls: 'shortcut-or' }, 'or'), kbd('↵')),
          row('Again · Hard · Good · Easy', kbd('1'), kbd('2'), kbd('3'), kbd('4')),
          row('Undo last answer', kbd('Z')),
          row('Edit this card',  kbd('E')),
          row('Read aloud',      kbd('R')),
          row('Type answers on/off', kbd('T')),
          row('Explain the answer', kbd('X')),
          row('Quiz: choose',    kbd('1'), kbd('–'), kbd('4')),
        ),
      ),
      h('div', { cls: 'shortcuts-section' },
        h('h3', {}, 'Decks'),
        h('div', { cls: 'shortcuts-list' },
          row('New deck',        kbd('n')),
          row('Add card',        kbd('a')),
          row('Bulk add',        kbd('b')),
          row('Study deck',      kbd('s')),
          row('Filter cards',    kbd('/')),
        ),
      ),
      h('div', { cls: 'shortcuts-section' },
        h('h3', {}, 'Card formatting'),
        h('div', { cls: 'shortcuts-list' },
          row('Bold',            kbd('**text**')),
          row('Italic',          kbd('*text*')),
          row('Code',            kbd('`code`')),
          row('Inline math',     kbd('$x^2$')),
          row('Block math',      kbd('$$..$$')),
          row('Cloze',           kbd('{{c1::answer}}')),
          row('Cloze selection', kbd(cmdKey), kbd('Shift'), kbd('C')),
        ),
      ),
    ),
    h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost', onclick: () => { state.overlay = null; render(); } }, 'Close'),
    ),
  );
  overlay.appendChild(box);
  overlay.addEventListener('keydown', e => trapTab(e, box));
  setTimeout(() => box.querySelector('.btn')?.focus(), 30);
  return overlay;
}

// ── Render ─────────────────────────────────────────────────────────────────
// Rebuilds the page from state. Focus, caret position and dialog scroll survive,
// so a re-render while you type doesn't interrupt you.
function render() {
  const app = document.getElementById('app');
  const active = document.activeElement;
  const focusKey = active && app.contains(active) ? active.dataset?.key : null;
  let selection = null;
  try { if (focusKey && typeof active.selectionStart === 'number') selection = [active.selectionStart, active.selectionEnd]; } catch {}
  const modalScroll = app.querySelector('.modal')?.scrollTop ?? null;

  app.innerHTML = '';
  const views = { loading: viewLoading, error: viewError, home: viewHome, deck: viewDeck, study: viewStudy, results: viewResults, exams: viewExams, stats: viewStats };
  app.appendChild((views[state.view] || viewHome)());
  // The phone's tab bar: everywhere but the study screen and the screens before there is anything to go to.
  if (!['study', 'loading', 'error'].includes(state.view)) app.appendChild(buildTabs('bar'));
  const modal = viewModal();
  if (modal) app.appendChild(modal);
  const so = viewSearchOverlay();
  if (so) app.appendChild(so);
  const sh = viewShortcutsOverlay();
  if (sh) app.appendChild(sh);

  if (focusKey) {
    const el = app.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    if (el) {
      el.focus({ preventScroll: true });
      if (selection) try { el.setSelectionRange(...selection); } catch {}
    }
  }
  if (modalScroll != null) { const m = app.querySelector('.modal'); if (m) m.scrollTop = modalScroll; }

  const titles = { deck: state.activeDeck?.name, exams: 'Exams / Coursework', stats: 'Stats', study: 'Studying', results: 'Session complete' };
  document.title = titles[state.view] ? `${titles[state.view]} · GetFlashed` : 'GetFlashed, a study notebook';

  // Live countdown ticker: only when something on screen needs it
  if (state.view === 'stats') requestAnimationFrame(drawCharts);
  else vizTip.hide();

  if (document.querySelector('[data-countdown]')) startCountdownTicker();
  else stopCountdownTicker();
  renderTidal();
  if (state.view === 'home') fitHome();
}

// ── Tidal ────────────────────────────────────────────────────────────────────
// Tidal times study across the study apps, and its subjects are the top-level decks.
// Starting a study session starts Tidal on that deck's subject (or carries on if it's
// already running for it); the pill pauses, resumes and ends it, and shows today's total.
// Lives outside #app, so the page re-rendering doesn't touch it.
// `reachable` is whether the last ask got an answer: the pill keeps old data through a hiccup, the card must not.
const tidal = { data: null, syncedAt: 0, open: false, busy: false, requested: false, el: null, reachable: false };
const TIDAL_SOURCES = { notes: 'Notes', flashcards: 'GetFlashed', blank: 'Blank' };

function tidalClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000)), pad = n => String(n).padStart(2, '0');
  const hrs = Math.floor(s / 3600);
  return hrs ? `${hrs}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}
function tidalShort(secs) {
  const s = Math.max(0, Math.floor(secs)), hrs = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (hrs) return m ? `${hrs}h ${m}m` : `${hrs}h`;
  return m ? `${m}m` : s ? `${s}s` : '0m';
}
const tidalRunning = () => Boolean(tidal.data?.timer.active && !tidal.data.timer.paused);
const tidalElapsed = () => {
  const t = tidal.data?.timer;
  return t ? t.elapsedMs + (tidalRunning() ? Date.now() - tidal.syncedAt : 0) : 0;
};

// Answers can arrive out of order (a poll, then a Pause, then the poll's late answer). The latest
// request that has been answered wins: an older one that lands after it, success or failure, is dropped.
let tidalSent = 0, tidalAnswered = 0;
const tidalTicket = () => ++tidalSent;
const tidalIsLatest = n => n > tidalAnswered && (tidalAnswered = n, true);

// What a poll does with an answer; the activity reply does the same.
function tidalTake(data) {
  tidal.data = data; tidal.syncedAt = Date.now(); tidal.reachable = true;
  renderTidal();
  studyPromptCheck();
}

async function tidalLoad() {
  if (!state.user) return;
  const n = tidalTicket();
  try {
    const data = await api.get('/api/tidal');
    if (!tidalIsLatest(n)) return;
    return tidalTake(data);
  } catch (e) {
    if (!tidalIsLatest(n)) return;
    tidal.reachable = false; if (e.status === 404 || e.status === 401) tidal.data = null;
  }
  renderTidal();
  studyPromptCheck();
}

// True when Tidal took it.
async function tidalAct(action, extra = {}, { quiet = false } = {}) {
  tidal.busy = true; renderTidal();
  try {
    const data = await api.post('/api/tidal', { action, ...extra });
    // Ticketed when the reply arrives, not when it was sent: a poll sent after the action can be answered
    // before it with the state from before the action, and the reply is then the newest word on the timer.
    tidalAnswered = tidalTicket();
    tidal.data = data; tidal.syncedAt = Date.now(); tidal.reachable = true;
    return true;
  }
  catch (e) { if (!quiet && !e.stale) toast(e.message, { type: 'error' }); return false; }
  finally { tidal.busy = false; renderTidal(); }
}

function tidalAutoStart(deckId, detail) {
  if (deckId && tidal.data) tidalAct('start', { deckId, ...(detail ? { detail } : {}) }, { quiet: true });
}

// The top-level deck of whatever deck is open: that is the subject a start would time.
function tidalContextDeck() {
  const id = state.view === 'study' ? state.study?.deckId : state.view === 'deck' ? state.activeDeck?.id : null;
  let deck = id ? deckById(id) ?? (state.activeDeck?.id === id ? state.activeDeck : null) : null;
  for (let n = 0; deck?.parentId && deckById(deck.parentId) && n < 100; n++) deck = deckById(deck.parentId);
  return deck ? { id, root: deck } : null;
}

function renderTidal() {
  if (!state.user) {
    Object.assign(tidal, { data: null, requested: false, open: false });
  } else if (!tidal.requested) {
    tidal.requested = true;
    tidalLoad();
  }
  renderStudyPrompt();
  if (!tidal.el) tidal.el = document.body.appendChild(h('div', { cls: 'tidal' }));
  const el = tidal.el;
  el.innerHTML = '';
  const data = tidal.data;
  if (!data) return;
  const t = data.timer;
  const ctx = tidalContextDeck();
  const here = ctx ? data.subjects.find(s => s.itemId === ctx.root.id) : null;
  if (!t.active && !here) return;

  const btn = (label, icon, onclick, cls = 'tidal-icon') => h('button', { type: 'button', cls, title: label, 'aria-label': label, disabled: tidal.busy, onclick, html: icon });
  const ICON = {
    play:  sized('<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M7 4.8v14.4a1 1 0 0 0 1.5.86l11.5-7.2a1 1 0 0 0 0-1.72L8.5 3.94A1 1 0 0 0 7 4.8z"/></svg>'),
    pause: sized('<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/></svg>'),
    stop:  sized('<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>'),
    swap:  sized('<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>'),
    timer: sized('<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="13.5" r="7.8"/><path d="M12 13.5V9.5M10 2.5h4"/></svg>'),
  };
  const start = () => here && tidalAct('start', { deckId: ctx.id });
  const toggle = () => { tidal.open = !tidal.open; renderTidal(); };

  const today = data.sessions.filter(s => new Date(s.endTime).toDateString() === new Date().toDateString())
    .reduce((sum, s) => sum + s.duration, 0) + (t.active ? tidalElapsed() / 1000 : 0);

  if (tidal.open) {
    const recent = [...data.sessions].reverse().slice(0, 5);
    el.appendChild(h('div', { cls: 'tidal-panel', role: 'dialog', 'aria-label': 'Today in Tidal' },
      h('div', { cls: 'tidal-today' }, h('span', {}, 'Today'), h('strong', { cls: 'tidal-today-total' }, tidalShort(today)),
        h('span', { cls: 'tidal-muted' }, `of ${tidalShort(data.goalSecs)}`)),
      h('div', { cls: 'tidal-bar' }, h('i', { style: `width:${Math.min(100, (today / data.goalSecs) * 100)}%` })),
      recent.length ? h('ul', { cls: 'tidal-recent' }, ...recent.map(s => h('li', {},
        h('span', { cls: 'tidal-dot', style: `background:${s.color}` }),
        h('span', { cls: 'tidal-what' }, h('span', {}, s.name),
          h('small', {}, [TIDAL_SOURCES[s.source] ?? 'Tidal', s.detail].filter(Boolean).join(' · '))),
        h('span', { cls: 'tidal-muted' }, tidalShort(s.duration))))) : null,
      data.url ? h('a', { cls: 'tidal-open', href: data.url, target: '_blank', rel: 'noopener' }, 'Open Tidal ↗') : null,
    ));
  }

  const pill = h('div', { cls: `tidal-pill${tidalRunning() ? ' is-running' : ''}${t.paused ? ' is-paused' : ''}` });
  if (t.active) {
    pill.appendChild(h('button', { type: 'button', cls: 'tidal-main', 'aria-expanded': String(tidal.open), onclick: toggle,
        title: t.idle ? 'Paused because nothing happened for a while. It carries on when you’re back.' : 'Today’s study time' },
      h('span', { cls: 'tidal-dot', style: `background:${t.subject?.color ?? '#8e8e93'}` }),
      h('span', { cls: 'tidal-time' }, tidalClock(tidalElapsed())),
      h('span', { cls: 'tidal-name' }, `${t.subject?.name ?? ''}${t.idle ? ' · idle' : ''}`)));
    if (here && t.subject?.id !== here.id) pill.appendChild(btn(`Switch to ${here.name}`, ICON.swap, start));
    pill.appendChild(t.paused ? btn('Resume', ICON.play, () => tidalAct('resume')) : btn('Pause', ICON.pause, () => tidalAct('pause')));
    pill.appendChild(btn('End session', ICON.stop, () => tidalAct('stop')));
  } else {
    const startBtn = btn(`Time ${here.name} in Tidal`, ICON.timer, start, 'tidal-start');
    startBtn.appendChild(document.createTextNode('Start Tidal'));
    pill.appendChild(startBtn);
    pill.appendChild(h('button', { type: 'button', cls: 'tidal-main tidal-sub', title: 'Today’s study time', 'aria-expanded': String(tidal.open), onclick: toggle },
      `${tidalShort(today)} today`));
  }
  el.appendChild(pill);
}

// Keep the clock ticking, and pick up changes made in Tidal or Notes.
setInterval(() => {
  if (!tidalRunning() || !tidal.el) return;
  const time = tidal.el.querySelector('.tidal-time');
  if (time) time.textContent = tidalClock(tidalElapsed());
}, 1000);
setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  tidalLoad();
  if (state.view === 'exams') refreshExams(true);   // changes made in Tidal arrive by sync
}, 10_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  tidalLoad();
  if (state.view === 'exams') refreshExams(true);
});
document.addEventListener('pointerdown', e => {
  if (tidal.open && tidal.el && !tidal.el.contains(e.target)) { tidal.open = false; renderTidal(); }
});

// Studying here tells Tidal you're here (at most every 30 s), so the session doesn't pause
// for being idle, and one that did carries on.
let tidalActivitySentAt = 0;
function tidalActivity() {
  const t = tidal.data?.timer;
  if (!t?.active || (t.paused && !t.idle) || Date.now() - tidalActivitySentAt < 30_000) return;
  tidalActivitySentAt = Date.now();
  const n = tidalTicket();
  api.post('/api/tidal', { action: 'activity' })
    .then(data => { if (tidalIsLatest(n)) tidalTake(data); })
    .catch(() => {});
}
for (const type of ['keydown', 'pointerdown', 'pointermove', 'wheel', 'touchstart', 'scroll']) {
  document.addEventListener(type, tidalActivity, { capture: true, passive: true });
}

// ── "Studying?" card ─────────────────────────────────────────────────────────
// After steady work with the timer off (study-activity.js), asks whether to start Tidal.
// Its own element, redrawn only when what it says changes, so a button you tabbed to keeps
// focus; it never takes focus itself. Not shown in a single-deck session (which starts the
// timer itself). Study all decks and multi-deck exam prep show it once, at the start, as one
// row in the study view with a choice of subject; Not now covers the rest of that session on
// this device.
const STUDY_PROMPT_SNOOZE = 30 * 60 * 1000;
// A cached index.html from before this script was added would leave StudyActivity undefined: no card then, but the page works.
const studyPrompt = { el: null, key: '', shown: false, hiddenUntil: 0, wasRunning: false, wasMany: false, chosen: '',
  activity: globalThis.StudyActivity?.createStudyActivity() ?? { note() {}, due: () => false, reset() {} } };

// A session over several decks starts no timer, so it gets the card at the start instead.
const inManyDecksSession = () => state.view === 'study' && !!state.study && !state.study.deckId;

// What the card would offer now, or null when it must not show: no Tidal, or a Tidal older
// than this page (no `prompt`), the question off or snoozed, a timer that is running or
// paused for being idle (that carries on by itself), or a single-deck session. With
// `ignoreReach` a Tidal that didn't answer the last poll still counts: that only hides the
// card for now, it is not a reason to stop offering.
function studyPromptView(ignoreReach = false) {
  const data = tidal.data, p = data?.prompt;
  if (!data || !(tidal.reachable || ignoreReach) || !p || !p.enabled) return null;
  const now = Date.now();
  if (now < p.snoozedUntil || now < studyPrompt.hiddenUntil) return null;
  if (state.view === 'study' && state.study && (state.study.deckId || state.study.promptDone)) return null;
  const t = data.timer;
  const subjects = data.subjects.filter(s => s.itemId);
  const ctx = tidalContextDeck();
  const here = ctx ? subjects.find(s => s.itemId === ctx.root.id) : null;
  if (t.active) {
    if (!t.paused || t.idle) return null;
    // Resuming would time the old subject, so another deck starts its own.
    if (here && t.subject?.id !== here.id) return { kind: 'start', subject: here, subjects, ctx };
    return { kind: 'resume', subject: t.subject, subjects, ctx };
  }
  if (here) return { kind: 'start', subject: here, subjects, ctx };
  return subjects.length ? { kind: 'pick', subject: null, subjects, ctx } : null;
}

// Runs every 15 s and on each poll result.
function studyPromptCheck() {
  if (document.visibilityState !== 'visible') return;
  const view = studyPromptView(), p = tidal.data?.prompt;
  if (!view) studyPrompt.shown = false;
  // A many-decks session is asked once, at its start (renderStudyPrompt), never from activity.
  else if (!inManyDecksSession() && !studyPrompt.shown && studyPrompt.activity.due(Date.now(), p.afterMins)) studyPrompt.shown = true;
  renderStudyPrompt();
}

// How long a many-decks session waits for Tidal's first answer before deciding not to ask.
const STUDY_PROMPT_WAIT = 60 * 1000;

function renderStudyPrompt() {
  // When the timer stops or is paused, the count starts again from nothing.
  const running = tidalRunning();
  if (studyPrompt.wasRunning && !running) studyPrompt.activity.reset();
  studyPrompt.wasRunning = running;

  const many = inManyDecksSession();
  // Leaving a many-decks session (back link, results, another page) ends its offer: the card state
  // and the choice are cleared and the count starts again, so the normal rule applies from there.
  if (studyPrompt.wasMany && !many) {
    studyPrompt.shown = false;
    studyPrompt.chosen = '';
    studyPrompt.activity.reset();
  }
  studyPrompt.wasMany = many;
  const view = studyPromptView();
  if (many) {
    // Decided once, on Tidal's first answer in the first minute of the session. After that a failed
    // poll only hides the row (it comes back with the next answer); the offer ends when Tidal
    // answers and the question no longer applies (timer started elsewhere, snoozed there) or he
    // has answered it. A snooze ending or a Pause later doesn't revive it.
    const s = state.study;
    s.promptStartedAt ??= Date.now();
    const applies = studyPromptView(true);
    if (s.promptOffered === undefined) {
      if (tidal.reachable) s.promptOffered = Boolean(applies);
      else if (Date.now() - s.promptStartedAt > STUDY_PROMPT_WAIT) s.promptOffered = false;
    } else if (s.promptOffered && tidal.reachable && !applies) s.promptOffered = false;
    studyPrompt.shown = s.promptOffered === true && Boolean(view);
  } else if (!view) studyPrompt.shown = false;
  const show = studyPrompt.shown ? view : null;
  // A many-decks session shows it as one row in the study view's own slot, so it covers nothing.
  const mount = many ? document.querySelector('.study-prompt-slot') : document.body;
  const key = show ? JSON.stringify([show.kind, show.subject?.id, show.subject?.name, show.subjects.map(s => [s.id, s.name]), tidal.busy, many]) : '';
  if (key === studyPrompt.key) {
    // The study view is rebuilt on every answer; carry the row (and its choice) into the new slot.
    if (studyPrompt.el && mount && studyPrompt.el.parentNode !== mount) mount.appendChild(studyPrompt.el);
    return;
  }
  studyPrompt.key = key;
  studyPrompt.el?.remove();
  studyPrompt.el = null;
  if (!show) return;

  const btn = (label, onclick, cls = '', dot = null) => h('button', { type: 'button', cls: `study-prompt-btn ${cls}`.trim(), disabled: tidal.busy, onclick },
    dot ? h('span', { cls: 'tidal-dot', style: `background:${dot}` }) : null, label);
  const name = show.subject?.name;
  const text = show.kind === 'pick' ? (many ? 'Studying? Start the Tidal timer.' : 'Studying? Pick a subject to start the Tidal timer.')
    : `Studying${name ? ` ${name}` : ''}? ${show.kind === 'resume' ? 'Resume' : 'Start'} the Tidal timer.`;
  const notNow = btn('Not now', studyPromptNotNow);
  const kids = [h('p', { cls: 'study-prompt-text' }, text)];
  if (show.kind === 'pick' && many) {
    // One compact row: a choice of subject, then Start (waits for a choice) and Not now.
    const choose = h('select', { cls: 'study-prompt-select', 'aria-label': 'Subject' },
      h('option', { value: '' }, 'Choose a subject'),
      ...show.subjects.map(s => h('option', { value: s.id }, s.name)));
    if (show.subjects.some(s => s.id === studyPrompt.chosen)) choose.value = studyPrompt.chosen; else studyPrompt.chosen = '';
    const start = btn('Start', () => studyPromptAct(show, show.subjects.find(s => s.id === choose.value)), 'is-primary');
    start.disabled = tidal.busy || !choose.value;
    choose.addEventListener('change', () => { studyPrompt.chosen = choose.value; start.disabled = tidal.busy || !choose.value; });
    kids.push(choose, start, notNow);
  } else if (show.kind === 'pick') {
    // The subjects scroll in their own list; Not now stays below it, always in view.
    kids.push(h('div', { cls: 'study-prompt-list' }, ...show.subjects.map(s => btn(s.name, () => studyPromptAct(show, s), 'is-subject', s.color))),
      h('div', { cls: 'study-prompt-actions' }, notNow));
  } else {
    kids.push(h('div', { cls: 'study-prompt-actions' },
      show.kind === 'resume' ? btn('Resume', () => studyPromptAct(show), 'is-primary') : btn('Start', () => studyPromptAct(show, show.subject), 'is-primary'),
      notNow));
  }
  studyPrompt.el = h('div', { cls: `study-prompt${many ? ' in-session' : ''}`, role: 'status' }, ...kids);
  if (mount) mount.appendChild(studyPrompt.el);
}

// Start or Resume. A failed start leaves the card up (the error shows as a toast).
async function studyPromptAct(view, subject = null) {
  if (view.kind === 'pick' && !subject) return;
  const deckId = subject && view.ctx && subject.itemId === view.ctx.root.id ? view.ctx.id : subject?.itemId;
  const ok = await (subject ? tidalAct('start', { deckId }) : tidalAct('resume'));
  studyPrompt.activity.reset();
  if (ok && state.study) state.study.promptDone = true;
}

function studyPromptNotNow() {
  studyPrompt.hiddenUntil = Date.now() + STUDY_PROMPT_SNOOZE;   // covers a snooze that Tidal didn't take
  studyPrompt.shown = false;
  studyPrompt.activity.reset();
  if (state.study) state.study.promptDone = true;
  renderStudyPrompt();
  tidalAct('snooze', {}, { quiet: true });
}

// Not pointermove: a brush of the mouse is not studying. Hidden tabs don't count.
for (const type of ['keydown', 'pointerdown', 'wheel', 'touchstart', 'scroll']) {
  document.addEventListener(type, () => {
    // Work while the timer runs is already being timed, so it doesn't count towards asking.
    if (document.visibilityState === 'visible' && !tidalRunning()) studyPrompt.activity.note(Date.now());
  }, { capture: true, passive: true });
}
setInterval(studyPromptCheck, 15_000);

// ── Keyboard ───────────────────────────────────────────────────────────────
let gPending = false;
document.addEventListener('keydown', e => {
  if (ui.isOpen()) return;   // a confirmation dialog handles its own keys
  const inField = e.target.matches?.('input, textarea, select, [contenteditable="true"]');
  // Cmd/Ctrl+K works anywhere
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (state.overlay === 'search') { state.overlay = null; render(); }
    else openSearch();
    return;
  }
  if (e.key === 'Escape') {
    if (state.menuOpen) { closeMenu(); return; }
    if (state.overlay)  { state.overlay = null; render(); return; }
    if (state.modal)    { e.preventDefault(); closeModal(); return; }
  }
  // Cmd/Ctrl+Enter saves the open dialog
  if (state.modal && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && state.modal.submit) {
    e.preventDefault();
    state.modal.submit();
    return;
  }
  if (inField || state.modal || state.overlay === 'search') return;
  if (e.target.closest?.('.study-prompt')) return;   // the card's own buttons, not study shortcuts
  if (e.ctrlKey || e.metaKey || e.altKey) return;   // leave browser shortcuts (Ctrl+N, Cmd+A, …) alone

  if (state.overlay === 'shortcuts') {
    if (e.key === '?') { state.overlay = null; render(); }
    return;
  }
  if (e.key === '?') { state.overlay = 'shortcuts'; render(); return; }

  // "g h" → go home, "g e" → exams
  if (e.key === 'g' && !gPending) { gPending = true; setTimeout(() => { gPending = false; }, 700); return; }
  if (gPending && e.key === 'h') { gPending = false; go(paths.home); return; }
  if (gPending && e.key === 'e') { gPending = false; go(paths.exams); return; }
  if (gPending && e.key === 's') { gPending = false; go(paths.stats); return; }
  gPending = false;

  if (state.view === 'study' && state.study?.current) {
    const s = state.study;
    // Space/Enter on a focused button should press it, not flip the card.
    const onButton = e.target.matches?.('button, a');
    if (s.mode === 'choice') {
      if (s.chosen == null && ['1', '2', '3', '4'].includes(e.key)) { e.preventDefault(); A.choose(parseInt(e.key, 10) - 1); return; }
      if (s.chosen != null && (e.key === ' ' || e.key === 'Enter') && !onButton) { e.preventDefault(); A.nextQuestion(); return; }
    } else {
      if ((e.key === ' ' || e.key === 'Enter') && !onButton && !s.isFlipped) { e.preventDefault(); A.flipCard(); return; }
      if (s.isFlipped && ['1','2','3','4'].includes(e.key)) { e.preventDefault(); A.rateCard(parseInt(e.key, 10)); return; }
    }
    if (e.key === 'r' || e.key === 'R') { e.preventDefault(); readAloud(s, s.isFlipped ? 'answer' : 'question'); return; }
    if (e.key === 't' || e.key === 'T') { e.preventDefault(); A.toggleTyping(); return; }
    if ((e.key === 'x' || e.key === 'X') && s.isFlipped) { e.preventDefault(); A.explain(); return; }
    if (e.key === 'z' || e.key === 'Z') { e.preventDefault(); A.undoAnswer(); return; }
    if (e.key === 'e' || e.key === 'E') { e.preventDefault(); A.editCurrentCard(); return; }
    return;
  }
  if (state.view === 'results' && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); A.undoAnswer(); return; }

  if (state.view === 'exams' && e.key === 'n') { document.querySelector('[data-key="btn-new-exam"]')?.click(); return; }
  if (state.view === 'home' && e.key === 'n') { openDeckModal(null); return; }
  if (state.view === 'deck' && state.activeDeck) {
    const deck = state.activeDeck;
    if (e.key === 'n') openDeckModal(null);
    else if (e.key === 'a') openNoteEditor(deck.id);
    else if (e.key === 'b') openModal({ type: 'bulk', deckId: deck.id }, { text: '', sep: 'auto', template: 'basic' });
    else if (e.key === 's' && deck.cards?.length) A.startStudy(deck.id);
    else if (e.key === '/') { e.preventDefault(); document.querySelector('[data-key="card-filter"]')?.focus(); }
  }
});

// ── Boot ───────────────────────────────────────────────────────────────────
render();
boot();
