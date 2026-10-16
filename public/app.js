// ── State ──────────────────────────────────────────────────────────────────
let state = {
  view: 'loading',
  user: null,
  decks: [],
  stats: null,
  exams: [],
  activeDeck: null,
  modal: null,
  study: null,
  authMode: 'login',
  authError: null,
  signupOpen: true,         // from /api/auth/config; the server enforces it either way
  overlay: null,            // 'search' | 'shortcuts' | null
  searchQuery: '',
  searchResults: { decks: [], cards: [] },
  searchIndex: 0,
  searchLoading: false,
};

let searchDebounce = null;
let countdownTicker = null;

// ── API ────────────────────────────────────────────────────────────────────
// The server uses the browser's time zone for "today", streaks and due dates.
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const api = {
  async req(method, url, body) {
    const opts = { method, credentials: 'same-origin', headers: { 'X-Timezone': TZ } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(url, opts);
    // Proxies (e.g. Cloudflare when the server is down) answer with HTML, not JSON.
    const data = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error(data?.error || `Request failed (${r.status})`), { status: r.status });
    if (data === null) throw new Error('Unexpected response from the server');
    return data;
  },
  get:   url      => api.req('GET',    url),
  post:  (url, b) => api.req('POST',   url, b),
  put:   (url, b) => api.req('PUT',    url, b),
  del:   (url, b) => api.req('DELETE', url, b),
};

// ── Utils ──────────────────────────────────────────────────────────────────
const now = () => Date.now();
const DAY = 86400000;
const shuffle = arr => { const a = [...arr]; for (let i = a.length-1; i>0; i--) { const j = Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; } return a; };
const plural = (n, word, many = word + 's') => `${n} ${n === 1 ? word : many}`;
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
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
function fmtCountdown(targetMs) {
  const diff = targetMs - Date.now();
  if (diff <= 0) {
    const past = -diff;
    if (past < 3600000) return { main: 'Now', sub: 'happening', past: true, urgency: 0 };
    return { main: 'Past', sub: fmtExamWhen(targetMs), past: true, urgency: 0 };
  }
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
// When an exam finishes (2 hours if no duration was given).
const examEnd = ex => ex.examAt + (ex.durationMin ?? 120) * 60000;
function urgencyClass(u) { return u === 1 ? 'urgent-1' : u === 2 ? 'urgent-2' : u === 3 ? 'urgent-3' : ''; }
function nextUpcomingExam() {
  const now = Date.now();
  return state.exams.find(e => e.examAt >= now) || null;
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
    const target = parseInt(el.dataset.countdown, 10);
    const c = fmtCountdown(target);
    const main = el.querySelector('.countdown-main');
    const sub  = el.querySelector('.countdown-sub');
    if (main) main.textContent = c.main;
    if (sub)  sub.textContent  = c.sub;
    const card = el.closest('.exam-card');
    if (card) {
      card.classList.remove('urgent-1','urgent-2','urgent-3','past');
      if (c.past) card.classList.add('past');
      else if (c.urgency) card.classList.add(urgencyClass(c.urgency));
    }
    const banner = el.closest('.exam-banner');
    if (banner) {
      banner.classList.toggle('urgent', c.urgency === 1 || c.past);
      const count = banner.querySelector('.exam-banner-count');
      if (count) count.textContent = c.past ? 'Now' : c.main;
    }
    if (el.classList.contains('deck-card-exam')) {
      el.classList.remove('u1','u2','u3','past');
      if (c.past) el.classList.add('past');
      else if (c.urgency) el.classList.add('u' + c.urgency);
      const countEl = el.querySelector('.deck-card-exam-count');
      if (countEl) countEl.textContent = c.main;
    }
  });
}

// ── Saving answers ─────────────────────────────────────────────────────────
// Answers are queued and sent in order, retrying with backoff while offline. The
// queue survives a reload (localStorage), and each answer carries a client id so a
// retry after a lost response is never counted twice.
const reviewSync = {
  queue: [], busy: false, failures: 0, timer: null, userId: null,
  key() { return `gf.pendingAnswers.${this.userId}`; },
  load(userId) {
    this.userId = userId;
    try { this.queue = JSON.parse(localStorage.getItem(this.key()) || '[]'); } catch { this.queue = []; }
    this.run();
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
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    clearTimeout(this.timer);
    while (this.queue.length) {
      const { cardId, rating, practice, clientId } = this.queue[0];
      try {
        await api.post(`/api/cards/${cardId}/review`, { rating, practice, clientId });
      } catch (e) {
        const permanent = e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
        if (!permanent) {
          this.failures++;
          this.timer = setTimeout(() => this.run(), Math.min(30000, 1000 * 2 ** this.failures));
          break;
        }
        notify(`An answer couldn't be saved: ${e.message}`);   // e.g. the card was deleted meanwhile
      }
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

// Errors and notices. (Phase 3 replaces this with toasts.)
function notify(message) { alert(message); }

// ── Markdown + LaTeX rendering ─────────────────────────────────────────────
function renderRich(target, text) {
  target.innerHTML = '';
  if (!text) return target;
  // Without the sanitizer, show plain text: never put unsanitized HTML in the page.
  if (typeof marked === 'undefined' || typeof DOMPurify === 'undefined') { target.textContent = text; return target; }
  let html;
  try { html = marked.parse(text, { breaks: true, gfm: true }); }
  catch { target.textContent = text; return target; }
  html = DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'rel'] });
  const inner = document.createElement('div');
  inner.className = 'rich-text';
  inner.innerHTML = html;
  target.appendChild(inner);
  if (typeof renderMathInElement === 'function') {
    try {
      renderMathInElement(inner, {
        delimiters: [
          { left: '$$', right: '$$', display: true },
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
const I = {
  plus:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  left:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>`,
  edit:     `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
  trash:    `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`,
  download: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  upload:   `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
  play:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>`,
  shuffle:  `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>`,
  repeat:   `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`,
  logout:   `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
  search:   `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.65" y2="16.65"/></svg>`,
  layers:   `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`,
  rows:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9"  x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/></svg>`,
  keyboard: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M7 16h10"/></svg>`,
  swap:     `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`,
  calendar: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8"  y1="2" x2="8"  y2="6"/><line x1="3"  y1="10" x2="21" y2="10"/></svg>`,
  clock:    `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
  pin:      `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>`,
  settings: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  sparkles: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 L 13.5 9.5 L 20 11 L 13.5 12.5 L 12 19 L 10.5 12.5 L 4 11 L 10.5 9.5 Z"/><path d="M19 3 L 19.7 5.3 L 22 6 L 19.7 6.7 L 19 9 L 18.3 6.7 L 16 6 L 18.3 5.3 Z"/></svg>`,
};

// ── h() ────────────────────────────────────────────────────────────────────
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'cls')        e.className = v;
    else if (k === 'html')  e.innerHTML = v;
    else if (k === 'value') e.value = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const kid of kids) {
    if (kid == null || kid === false) continue;
    e.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  }
  return e;
};

// ── Download / Import ──────────────────────────────────────────────────────
const downloadDeck = deck => {
  const blob = new Blob([JSON.stringify({
    name: deck.name,
    description: deck.description,
    cards: deck.cards.map(c => ({ front: c.front, back: c.back })),
  }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = deck.name.toLowerCase().replace(/\s+/g, '-') + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

const parseImportFile = file => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = e => {
    try {
      const d = JSON.parse(e.target.result);
      if (!d.name || !Array.isArray(d.cards)) throw new Error();
      res({ name: String(d.name), description: String(d.description || ''), cards: d.cards.map(c => ({ front: String(c?.front || ''), back: String(c?.back || '') })) });
    } catch { rej(new Error('Invalid file')); }
  };
  r.readAsText(file);
});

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
function parseBulk(text, sepKey) {
  if (!text || !text.trim()) return [];
  const lines = text.split('\n').map(l => l.replace(/\r$/, '').trim()).filter(Boolean);
  const sep = sepKey === 'auto' || !sepKey ? detectSep(lines).sep : SEP_MAP[sepKey];
  if (!sep) return [];
  return lines.map(l => {
    const i = l.indexOf(sep);
    if (i <= 0) return null;
    const front = l.slice(0, i).trim();
    const back  = l.slice(i + sep.length).trim();
    return front && back ? { front, back } : null;
  }).filter(Boolean);
}

// ── Actions ────────────────────────────────────────────────────────────────
const A = {
  async login(username, password) {
    state.authError = null;
    try {
      state.user  = await api.post('/api/auth/login', { username, password });
      await loadHome();
    } catch (e) { state.authError = e.message; render(); }
  },
  async register(username, password) {
    state.authError = null;
    try {
      state.user  = await api.post('/api/auth/register', { username, password });
      state.decks = [];
      state.stats = null;
      await loadHome();
    } catch (e) { state.authError = e.message; render(); }
  },
  async logout() {
    try { await api.post('/api/auth/logout'); } catch {}
    Object.assign(state, { user: null, decks: [], stats: null, exams: [], activeDeck: null, study: null, view: 'auth', authMode: 'login', overlay: null, settings: null });
    try { state.signupOpen = (await api.get('/api/auth/config')).signupOpen; } catch {}
    render();
  },
  async openSettings() {
    try {
      state.settings = await api.get('/api/settings');
    } catch { state.settings = { hasKey: false, provider: 'anthropic', newPerDay: 20 }; }
    state.modal = { type: 'settings' };
    render();
  },
  async saveApiKey(provider, apiKey) {
    try {
      const r = await api.put('/api/settings/api-key', { provider, apiKey });
      state.settings = { ...state.settings, ...r };
      state.modal = null;
      render();
      if (r.warning) notify(r.warning);
    } catch (e) { notify(e.message); }
  },
  async removeApiKey() {
    if (!confirm('Remove your stored API key?')) return;
    try {
      const r = await api.del('/api/settings/api-key');
      state.settings = { ...state.settings, ...r };
      render();
    } catch (e) { notify(e.message); }
  },
  async saveNewPerDay(n) {
    try {
      const r = await api.put('/api/settings', { newPerDay: n });
      state.settings = { ...state.settings, ...r };
      await Promise.all([refreshDecks(), refreshStats()]);
      return true;
    } catch (e) { notify(e.message); return false; }
  },
  async changePassword(currentPassword, newPassword) {
    await api.post('/api/account/password', { currentPassword, newPassword });
  },
  async signOutOthers() {
    try {
      const r = await api.post('/api/account/sign-out-others');
      notify(r.signedOut ? `Signed out ${plural(r.signedOut, 'other session')}.` : 'No other sessions were signed in.');
    } catch (e) { notify(e.message); }
  },
  async deleteAccount(password) {
    await api.del('/api/account', { password });
    Object.assign(state, { user: null, decks: [], stats: null, exams: [], activeDeck: null, study: null, view: 'auth', authMode: 'login', overlay: null, settings: null, modal: null });
    try { state.signupOpen = (await api.get('/api/auth/config')).signupOpen; } catch {}
    render();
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
      // Loaded on first use (it's large). isEvalSupported: false stops PDF.js from compiling
      // font code from the file, so a crafted PDF can't run script in the page.
      const pdfjsLib = await import('/vendor/pdfjs/pdf.min.mjs');
      pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
      const buf = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: buf, isEvalSupported: false }).promise;
      const out = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const tc = await page.getTextContent();
        out.push(tc.items.map(it => it.str).join(' '));
      }
      return out.join('\n\n').trim();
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
    } catch (err) { alert(err.message); }
  },
  async updateExam(id, data) {
    try {
      await api.put(`/api/exams/${id}`, data);
      const e = state.exams.find(x => x.id === id);
      if (e) Object.assign(e, { name: data.name, location: data.location, notes: data.notes, examAt: data.examAt, durationMin: data.durationMin });
      state.exams.sort((a, b) => a.examAt - b.examAt);
      state.modal = null;
      render();
    } catch (err) { alert(err.message); }
  },
  // Returns true if the exam was deleted.
  async deleteExam(id) {
    if (!confirm('Delete this exam?')) return false;
    try {
      await api.del(`/api/exams/${id}`);
      state.exams = state.exams.filter(e => e.id !== id);
      for (const d of state.decks) if (d.examId === id) d.examId = null;
      if (state.activeDeck?.examId === id) state.activeDeck.examId = null;
      render();
      return true;
    } catch (err) { notify(err.message); return false; }
  },
  openExams() {
    state.view = 'exams';
    render();
  },
  async createDeck(name, desc, examId) {
    try {
      const deck = await api.post('/api/decks', { name, description: desc, examId: examId || null });
      state.decks.unshift(deck);
      state.modal = null; render();
    } catch (e) { alert(e.message); }
  },
  async updateDeck(id, name, desc, examId) {
    try {
      await api.put(`/api/decks/${id}`, { name, description: desc, examId: examId || null });
      const d = state.decks.find(x => x.id === id);
      if (d) { d.name = name; d.description = desc; d.examId = examId || null; }
      if (state.activeDeck?.id === id) { state.activeDeck.name = name; state.activeDeck.description = desc; state.activeDeck.examId = examId || null; }
      state.modal = null; render();
    } catch (e) { alert(e.message); }
  },
  async deleteDeck(id) {
    if (!confirm('Delete this deck? This cannot be undone.')) return;
    try {
      await api.del(`/api/decks/${id}`);
      state.decks = state.decks.filter(d => d.id !== id);
      if (state.activeDeck?.id === id) { state.activeDeck = null; state.view = 'home'; }
      refreshStats();
      render();
    } catch (e) { alert(e.message); }
  },
  async openDeck(deckId) {
    const info = state.decks.find(d => d.id === deckId);
    if (!info) return;
    state.activeDeck = { ...info, cards: null };
    state.view = 'deck';
    render();
    try { state.activeDeck.cards = await api.get(`/api/decks/${deckId}/cards`); }
    catch { state.activeDeck.cards = []; }
    render();
  },
  async createCard(deckId, front, back) {
    const card = await api.post(`/api/decks/${deckId}/cards`, { front, back });
    if (state.activeDeck?.id === deckId) {
      state.activeDeck.cards = state.activeDeck.cards || [];
      state.activeDeck.cards.push(card);
    }
    refreshCounts();
  },
  async bulkAddCards(deckId, cards) {
    const created = await postCardsInBatches(deckId, cards);
    if (state.activeDeck?.id === deckId) {
      state.activeDeck.cards = (state.activeDeck.cards || []).concat(created);
    }
    refreshCounts();
    return created.length;
  },
  async updateCard(deckId, cardId, front, back) {
    try {
      await api.put(`/api/decks/${deckId}/cards/${cardId}`, { front, back });
      if (state.activeDeck?.id === deckId && state.activeDeck.cards) {
        const c = state.activeDeck.cards.find(x => x.id === cardId);
        if (c) { c.front = front; c.back = back; }
      }
      state.modal = null; render();
    } catch (e) { alert(e.message); }
  },
  async deleteCard(deckId, cardId) {
    try {
      await api.del(`/api/decks/${deckId}/cards/${cardId}`);
      if (state.activeDeck?.id === deckId && state.activeDeck.cards) {
        state.activeDeck.cards = state.activeDeck.cards.filter(c => c.id !== cardId);
      }
      refreshCounts();
      render();
    } catch (e) { notify(e.message); }
  },
  async importDeck(file) {
    try {
      const data = await parseImportFile(file);
      // One request, one transaction: a failed import never leaves an empty deck behind.
      const r = await api.post('/api/decks/import', data);
      state.decks.unshift(r.deck);
      refreshStats();
      render();
      if (r.created < data.cards.length) notify(`Imported ${r.created} of ${data.cards.length} cards (the rest had an empty side).`);
    } catch (e) {
      notify(e.message === 'Invalid file' ? 'Could not import. Check the file format.' : e.message);
    }
  },
  // Scheduled study for one deck (deckId) or all decks (null). If nothing is due, offer practice.
  async startStudy(deckId) {
    let q;
    try { q = await api.get(deckId ? `/api/decks/${deckId}/study` : '/api/study'); }
    catch (e) { notify(e.message); return; }
    if (!q.cards.length) {
      state.modal = { type: 'nothing-due', deckId, nextDue: q.nextDue };
      render();
      return;
    }
    // Learning cards in due order, then today's reviews shuffled, then new cards in the order they were added.
    const learning = q.cards.filter(Scheduler.isLearning).sort((a, b) => a.due - b.due);
    const reviews  = shuffle(q.cards.filter(c => c.state === 'review'));
    const fresh    = q.cards.filter(c => c.state === 'new');
    if (!deckId) state.activeDeck = null;
    beginSession({ deckId, cards: [...learning, ...reviews, ...fresh], practice: false, truncated: q.truncated });
  },
  // Practice (cram, reverse, retry missed): answers are logged but the schedule is left alone.
  async practice(deckId, { reverse = false, cards = null } = {}) {
    let pool = cards;
    if (!pool) {
      try { pool = state.activeDeck?.id === deckId && state.activeDeck.cards ? state.activeDeck.cards : await api.get(`/api/decks/${deckId}/cards`); }
      catch (e) { notify(e.message); return; }
    }
    if (!pool.length) return;
    state.modal = null;
    beginSession({ deckId, cards: shuffle(pool), practice: true, reverse });
  },
  flipCard() {
    if (!state.study?.current) return;
    state.study.isFlipped = !state.study.isFlipped;
    const inner = document.querySelector('.card-flip-inner');
    const acts  = document.querySelector('.rating-buttons');
    const hint  = document.querySelector('.card-hint');
    if (inner) inner.classList.toggle('flipped', state.study.isFlipped);
    if (acts)  acts.classList.toggle('hidden', !state.study.isFlipped);
    if (hint)  hint.style.opacity = state.study.isFlipped ? '0' : '1';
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
      const { kind, ...next } = Scheduler.schedule(card, rating, answeredAt, { tz: TZ });
      Object.assign(card, next, { lastReview: answeredAt });
      if (Scheduler.isLearning(card)) { s.queue.push(card); comesBack = true; }
    }
    if (!comesBack) s.done++;
    reviewSync.enqueue({ cardId: card.id, rating, practice: s.practice, clientId });

    s.current = pickNext(s, card);
    s.isFlipped = false;
    if (s.current) render();
    else finishSession();
  },
};

// The server accepts at most 2000 cards per request; send big imports in chunks.
async function postCardsInBatches(deckId, cards, batchSize = 500) {
  const created = [];
  for (let i = 0; i < cards.length; i += batchSize) {
    const r = await api.post(`/api/decks/${deckId}/cards/bulk`, { cards: cards.slice(i, i + batchSize) });
    created.push(...(r.created || []));
  }
  return created;
}

// ── Study sessions ─────────────────────────────────────────────────────────
const LEARN_AHEAD = Scheduler.CONFIG.learnAheadMinutes * 60000;

function beginSession({ deckId, cards, practice, reverse = false, truncated = false }) {
  state.study = {
    deckId, practice, reverse, truncated,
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
  state.view = 'study';
  render();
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
  s.saved = await reviewSync.flush();
  await Promise.all([refreshStats(), refreshDecks(), state.activeDeck ? reloadActiveDeckCards() : null]);
  if (state.view === 'results' && state.study === s) render();
}

async function loadHome() {
  state.view = 'loading';
  render();
  try {
    reviewSync.load(state.user.id);
    const [decks, stats, exams, settings] = await Promise.all([
      api.get('/api/decks'), api.get('/api/stats'), api.get('/api/exams'),
      api.get('/api/settings').catch(() => ({ hasKey: false, provider: 'anthropic', newPerDay: 20 })),
    ]);
    state.decks = decks;
    state.stats = stats;
    state.exams = exams;
    state.settings = settings;
    state.view = 'home';
  } catch { state.view = 'auth'; }
  render();
}
async function refreshStats() {
  try { state.stats = await api.get('/api/stats'); } catch {}
}
async function refreshDecks() {
  try {
    const decks = await api.get('/api/decks');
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
// Counts change after adding or deleting cards; fetch them quietly, shown on the next render.
function refreshCounts() { refreshDecks(); refreshStats(); }
async function reloadActiveDeckCards() {
  if (!state.activeDeck) return;
  try {
    state.activeDeck.cards = await api.get(`/api/decks/${state.activeDeck.id}/cards`);
  } catch {}
}

// ── Search ─────────────────────────────────────────────────────────────────
async function runSearch(q) {
  state.searchQuery = q;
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
    state.searchResults = r;
    state.searchIndex = 0;
    state.searchLoading = false;
    renderSearchResults();
  } catch { state.searchLoading = false; renderSearchResults(); }
}
function searchItems() {
  return [
    ...state.searchResults.decks.map(d => ({ type: 'deck', deck: d })),
    ...state.searchResults.cards.map(c => ({ type: 'card', card: c })),
  ];
}
function selectSearchResult(item) {
  state.overlay = null;
  if (item.type === 'deck') A.openDeck(item.deck.id);
  else if (item.type === 'card') A.openDeck(item.card.deckId);
}
function renderSearchResults() {
  const box = document.getElementById('search-results');
  if (!box) return;
  box.innerHTML = '';
  const items = searchItems();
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
  if (state.searchResults.decks.length > 0) {
    box.appendChild(h('div', { cls: 'search-section-label' }, 'Decks'));
    state.searchResults.decks.forEach((d, i) => {
      const idx = i;
      box.appendChild(h('div', {
        cls: `search-result${idx === state.searchIndex ? ' active' : ''}`,
        onclick: () => selectSearchResult({ type: 'deck', deck: d }),
      },
        h('div', { cls: 'search-result-title' }, d.name),
        h('div', { cls: 'search-result-sub' }, `${d.cardCount} card${d.cardCount !== 1 ? 's' : ''}${d.description ? ' · ' + d.description : ''}`),
      ));
    });
  }
  if (state.searchResults.cards.length > 0) {
    box.appendChild(h('div', { cls: 'search-section-label' }, 'Cards'));
    const off = state.searchResults.decks.length;
    state.searchResults.cards.forEach((c, i) => {
      const idx = off + i;
      box.appendChild(h('div', {
        cls: `search-result${idx === state.searchIndex ? ' active' : ''}`,
        onclick: () => selectSearchResult({ type: 'card', card: c }),
      },
        h('div', { cls: 'search-result-title' }, c.front),
        h('div', { cls: 'search-result-sub' }, `${c.deckName} · ${c.back}`),
      ));
    });
  }
}

// ── Views ──────────────────────────────────────────────────────────────────
function viewLoading() { return h('div', { cls: 'loading-view' }, 'Loading…'); }

function viewAuth() {
  if (!state.signupOpen) state.authMode = 'login';
  const isLogin = state.authMode === 'login';
  const usernameIn = h('input', { cls: 'form-input', type: 'text',     placeholder: 'Username', autocomplete: 'username' });
  const passwordIn = h('input', { cls: 'form-input', type: 'password', placeholder: 'Password', autocomplete: isLogin ? 'current-password' : 'new-password' });

  const submit = () => {
    const u = usernameIn.value.trim();
    const p = passwordIn.value;
    if (!u) { usernameIn.focus(); return; }
    if (!p) { passwordIn.focus(); return; }
    if (isLogin) A.login(u, p);
    else         A.register(u, p);
  };
  usernameIn.addEventListener('keydown', e => { if (e.key === 'Enter') passwordIn.focus(); });
  passwordIn.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });

  const box = h('div', { cls: 'auth-box' },
    h('div', { cls: 'auth-logo' }, 'Get', h('span', {}, 'Flashed')),
    h('div', { cls: 'auth-tagline' }, 'a study notebook'),
    state.signupOpen ? h('div', { cls: 'auth-tabs' },
      h('button', { cls: `auth-tab${isLogin  ? ' active' : ''}`, onclick: () => { state.authMode = 'login';    state.authError = null; render(); } }, 'Sign in'),
      h('button', { cls: `auth-tab${!isLogin ? ' active' : ''}`, onclick: () => { state.authMode = 'register'; state.authError = null; render(); } }, 'Create account'),
    ) : null,
    state.authError ? h('div', { cls: 'auth-error' }, state.authError) : null,
    h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Username'), usernameIn),
    h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Password'), passwordIn,
      isLogin ? null : h('div', { cls: 'form-hint' }, 'At least 10 characters.')),
    h('button', { cls: 'btn btn-primary auth-submit', onclick: submit }, isLogin ? 'Sign in' : 'Create account'),
  );
  setTimeout(() => usernameIn.focus(), 40);
  return h('div', { cls: 'auth-view' }, box);
}

function buildHeader() {
  const fileInput = h('input', { type: 'file', accept: '.json', style: 'display:none' });
  fileInput.addEventListener('change', async e => {
    const file = e.target.files?.[0]; if (!file) return;
    await A.importDeck(file);
    fileInput.value = '';
  });
  const importLbl = h('label', { cls: 'btn btn-ghost', style: 'cursor:pointer' },
    h('span', { html: I.upload }), 'Import', fileInput);

  return h('header', { cls: 'header' },
    h('div', { cls: 'logo', onclick: () => { if (state.view !== 'home') { state.view = 'home'; render(); } } },
      h('span', { cls: 'logo-mark', html: `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 6 Q 4 4, 6 4 L 18 4 Q 20 4, 20 6 L 20 18 Q 20 20, 18 20 L 6 20 Q 4 20, 4 18 Z" stroke="currentColor" stroke-width="1.4" fill="rgba(74,143,98,0.08)"/><path d="M8 9 L 15 9 M 8 12 L 16 12 M 8 15 L 13 15" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" opacity="0.75"/><circle cx="6.5" cy="6.5" r="0.9" fill="#c8533a"/></svg>` }),
      h('span', { cls: 'logo-text' }, 'Get', h('span', {}, 'Flashed'))),
    h('div', { cls: 'header-right' },
      h('button', {
        cls: 'header-search-trigger',
        onclick: () => openSearch(),
        title: 'Search',
      },
        h('span', { html: I.search }),
        h('span', { cls: 'search-label' }, 'Search decks and cards…'),
        h('span', { cls: 'kbd-hint' }, `${cmdKey}K`),
      ),
      h('button', {
        cls: `btn btn-ghost${state.view === 'exams' ? ' btn-disabled' : ''}`,
        onclick: () => A.openExams(),
        title: 'Exams',
      }, h('span', { html: I.calendar }), 'Exams'),
      importLbl,
      h('button', { cls: 'btn btn-primary', onclick: () => { state.modal = { type: 'deck', editId: null }; render(); } },
        h('span', { html: I.plus }), 'New Deck'),
      h('button', { cls: 'btn btn-ghost btn-icon', title: 'Settings', onclick: () => A.openSettings() },
        h('span', { html: I.settings })),
      h('button', { cls: 'btn btn-ghost btn-icon', title: 'Keyboard shortcuts (?)', onclick: () => { state.overlay = 'shortcuts'; render(); } },
        h('span', { html: I.keyboard })),
      h('button', { cls: 'btn btn-ghost btn-icon', title: 'Sign out', onclick: () => A.logout() },
        h('span', { html: I.logout })),
    ),
  );
}

function statsStrip() {
  const s = state.stats;
  if (!s) return null;
  const sparkline = buildSparkline(s.sparkline || []);
  return h('div', { cls: 'stats-strip' },
    h('div', { cls: 'stat-cell' },
      h('div', { cls: 'stat-cell-label' }, 'Streak'),
      h('div', { cls: 'stat-cell-value accent' }, String(s.streak)),
      h('div', { cls: 'stat-cell-sub' }, s.streak === 0 ? 'Start one today' : s.streak === 1 ? 'day' : 'days'),
    ),
    h('div', { cls: 'stat-cell' },
      h('div', { cls: 'stat-cell-label' }, 'Due Now'),
      h('div', { cls: `stat-cell-value${s.dueNow > 0 ? ' amber' : ''}` }, String(s.dueNow)),
      h('div', { cls: 'stat-cell-sub' }, s.newToday > 0 ? `+ ${s.newToday} new today` : s.dueNow === 0 ? 'All caught up' : 'reviews waiting'),
    ),
    h('div', { cls: 'stat-cell' },
      h('div', { cls: 'stat-cell-label' }, 'Reviews Today'),
      h('div', { cls: 'stat-cell-value' }, String(s.reviewsToday)),
      h('div', { cls: 'stat-cell-sub' }, `${s.totalReviews} all-time`),
      sparkline,
    ),
    h('div', { cls: 'stat-cell' },
      h('div', { cls: 'stat-cell-label', title: 'Share of answers in the last 7 days not marked Again' }, 'Accuracy (7d)'),
      h('div', { cls: 'stat-cell-value' }, s.accuracy == null ? '·' : `${s.accuracy}%`),
      h('div', { cls: 'stat-cell-sub' }, `${s.newCards} not yet studied`),
    ),
  );
}

// "12 new", "2 learning", "5 due" chips for a deck, skipping zeros.
function countChips(deck) {
  return [
    deck.newCount      ? h('span', { cls: 'count-chip chip-new',      title: 'New cards available today' }, `${deck.newCount} new`) : null,
    deck.learningCount ? h('span', { cls: 'count-chip chip-learning', title: 'Cards being learned, due now' }, `${deck.learningCount} learning`) : null,
    deck.reviewCount   ? h('span', { cls: 'count-chip chip-due',      title: 'Reviews due' }, `${deck.reviewCount} due`) : null,
  ].filter(Boolean);
}

function buildSparkline(values) {
  if (!values.length) return null;
  const W = 56, H = 22;
  const max = Math.max(1, ...values);
  const step = W / Math.max(1, values.length - 1);
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(H - (v / max) * (H - 2) - 1).toFixed(1)}`).join(' ');
  const svg = `<svg class="sparkline" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><polyline fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" points="${points}"/></svg>`;
  const wrap = document.createElement('span');
  wrap.innerHTML = svg;
  return wrap.firstChild;
}

function viewHome() {
  const wrap = h('div', { cls: 'fade-in' });
  wrap.appendChild(buildHeader());
  const main = h('div', { cls: 'main' });

  if (state.decks.length === 0) {
    main.appendChild(h('div', { cls: 'empty-state' },
      h('div', { cls: 'empty-state-icon', html: `<svg width="44" height="44" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3.5" y="3.5" width="17" height="17" rx="2" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M7.5 9 L 16 9 M 7.5 12 L 16.5 12 M 7.5 15 L 14 15" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" opacity="0.7"/></svg>` }),
      h('h2', {}, 'No decks yet'),
      h('p', {}, 'Create a deck to start studying'),
      h('button', { cls: 'btn btn-primary btn-lg', onclick: () => { state.modal = { type: 'deck', editId: null }; render(); } },
        h('span', { html: I.plus }), 'Create a deck'),
    ));
    wrap.appendChild(main);
    return wrap;
  }

  const strip = statsStrip();
  if (strip) main.appendChild(strip);

  const nextExam = nextUpcomingExam();
  if (nextExam) {
    const c = fmtCountdown(nextExam.examAt);
    const urgent = c.urgency === 1 || c.past;
    main.appendChild(h('div', {
      cls: `exam-banner${urgent ? ' urgent' : ''}`,
      onclick: () => A.openExams(),
      title: 'View all exams',
    },
      h('div', { cls: 'exam-banner-left' },
        h('div', { cls: 'exam-banner-icon', html: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3.5" y="5" width="17" height="15" rx="1.6" stroke="currentColor" stroke-width="1.5"/><path d="M3.5 9 L 20.5 9" stroke="currentColor" stroke-width="1.5"/><path d="M8 3 L 8 6 M 16 3 L 16 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>` }),
        h('div', { cls: 'exam-banner-text' },
          h('div', { cls: 'exam-banner-name' }, `Next: ${nextExam.name}`),
          h('div', { cls: 'exam-banner-sub' },
            fmtExamWhen(nextExam.examAt) + (nextExam.location ? ' · ' + nextExam.location : '')),
        ),
      ),
      h('div', { cls: 'exam-banner-count', 'data-countdown': String(nextExam.examAt) },
        h('span', { cls: 'countdown-main' }, c.main),
        h('span', { cls: 'countdown-sub', style: 'display:none' }, c.sub),
      ),
    ));
  }

  const ready = state.stats ? state.stats.dueNow + state.stats.newToday : 0;
  if (ready > 0) {
    const parts = [
      state.stats.dueNow   ? plural(state.stats.dueNow, 'review') : null,
      state.stats.newToday ? `${state.stats.newToday} new` : null,
    ].filter(Boolean).join(' and ');
    main.appendChild(h('div', { cls: 'review-banner' },
      h('div', { cls: 'review-banner-text' },
        h('div', { cls: 'review-banner-title' }, `Ready to study: ${parts}`),
        h('div', { cls: 'review-banner-sub' }, 'One session across all your decks'),
      ),
      h('button', { cls: 'btn btn-primary btn-lg', onclick: () => A.startStudy(null) },
        h('span', { html: I.play }), 'Study all decks'),
    ));
  }

  main.appendChild(h('div', { cls: 'page-title' },
    h('h1', {}, 'Your Decks'),
    h('p', {}, `${state.decks.length} deck${state.decks.length !== 1 ? 's' : ''}`),
  ));

  const grid = h('div', { cls: 'decks-grid' });
  for (const deck of state.decks) {
    const dueCls = deck.dueCount > 0 ? ' has-due' : '';
    const linkedExam = deck.examId ? (state.exams || []).find(e => e.id === deck.examId) : null;
    let examBadge = null;
    if (linkedExam) {
      const c = fmtCountdown(linkedExam.examAt);
      const cls = c.past ? 'past' : `u${c.urgency}`;
      examBadge = h('div', { cls: `deck-card-exam ${cls}`, 'data-countdown': String(linkedExam.examAt) },
        h('span', { html: I.calendar }),
        h('span', { cls: 'deck-card-exam-name' }, linkedExam.name),
        h('span', { cls: 'deck-card-exam-count' }, c.main),
      );
    }
    grid.appendChild(h('div', { cls: 'deck-card' + dueCls, onclick: () => A.openDeck(deck.id) },
      deck.dueCount > 0 ? h('span', { cls: 'deck-due-dot', title: 'Cards due' }) : null,
      h('div', { cls: 'deck-card-name' }, deck.name),
      deck.description ? h('div', { cls: 'deck-card-desc' }, deck.description) : null,
      h('div', { cls: 'deck-card-meta' },
        h('div', { cls: 'deck-card-counts' },
          h('span', { cls: 'deck-card-count' }, plural(deck.cardCount, 'card')),
          ...countChips(deck),
        ),
        h('span', {}, deck.lastStudied ? fmtDate(deck.lastStudied) : 'Not studied'),
      ),
      examBadge,
    ));
  }
  main.appendChild(grid);
  wrap.appendChild(main);
  return wrap;
}

function viewDeck() {
  const deck = state.activeDeck;
  if (!deck) { state.view = 'home'; return viewHome(); }

  const wrap = h('div', { cls: 'fade-in' });

  wrap.appendChild(h('header', { cls: 'header' },
    h('div', { cls: 'logo', onclick: () => { state.view = 'home'; render(); } },
      h('span', { cls: 'logo-mark', html: `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 6 Q 4 4, 6 4 L 18 4 Q 20 4, 20 6 L 20 18 Q 20 20, 18 20 L 6 20 Q 4 20, 4 18 Z" stroke="currentColor" stroke-width="1.4" fill="rgba(74,143,98,0.08)"/><path d="M8 9 L 15 9 M 8 12 L 16 12 M 8 15 L 13 15" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" opacity="0.75"/><circle cx="6.5" cy="6.5" r="0.9" fill="#c8533a"/></svg>` }),
      h('span', { cls: 'logo-text' }, 'Get', h('span', {}, 'Flashed'))),
    h('button', { cls: 'back-btn', onclick: () => { state.view = 'home'; render(); } },
      h('span', { html: I.left }), 'All Decks'),
  ));

  const main = h('div', { cls: 'main' });
  const cardCount = deck.cards?.length ?? deck.cardCount ?? 0;
  const readyCount = (deck.dueCount ?? 0) + (deck.newCount ?? 0);
  const hasCards = (deck.cards?.length ?? 0) > 0;

  const linkedExam = deck.examId ? (state.exams || []).find(e => e.id === deck.examId) : null;
  let headerExamBadge = null;
  if (linkedExam) {
    const c = fmtCountdown(linkedExam.examAt);
    const cls = c.past ? 'past' : `u${c.urgency}`;
    headerExamBadge = h('div', {
      cls: `deck-card-exam ${cls}`,
      'data-countdown': String(linkedExam.examAt),
      style: 'cursor: pointer; margin: 8px 0 0; max-width: 380px;',
      onclick: () => { state.view = 'exams'; render(); },
      title: 'Open Exams',
    },
      h('span', { html: I.calendar }),
      h('span', { cls: 'deck-card-exam-name' }, linkedExam.name),
      h('span', { cls: 'deck-card-exam-count' }, c.main),
    );
  }
  main.appendChild(h('div', { cls: 'deck-header' },
    h('div', { cls: 'deck-header-left' },
      h('h1', {}, deck.name),
      deck.description ? h('p', {}, deck.description) : null,
      headerExamBadge,
    ),
    h('div', { cls: 'deck-actions' },
      hasCards ? h('button', { cls: 'btn btn-primary', onclick: () => A.startStudy(deck.id) },
        h('span', { html: I.play }), `Study${readyCount > 0 ? ` (${readyCount})` : ''}`) : null,
      hasCards ? h('button', { cls: 'btn btn-ghost', title: 'Go through every card. Doesn’t change your schedule.', onclick: () => A.practice(deck.id) }, 'Practice all') : null,
      hasCards ? h('button', { cls: 'btn btn-ghost', title: 'Answer → question practice. Doesn’t change your schedule.', onclick: () => A.practice(deck.id, { reverse: true }) },
        h('span', { html: I.swap }), 'Reverse') : null,
      deck.cards ? h('button', { cls: 'btn btn-ghost', onclick: () => downloadDeck(deck) }, h('span', { html: I.download }), 'Export') : null,
      h('button', { cls: 'btn btn-ghost', onclick: () => { state.modal = { type: 'deck', editId: deck.id }; render(); } }, h('span', { html: I.edit }), 'Edit'),
      h('button', { cls: 'btn btn-danger', onclick: () => A.deleteDeck(deck.id) }, h('span', { html: I.trash }), 'Delete'),
    ),
  ));

  main.appendChild(h('div', { cls: 'stats-bar' },
    h('div', {},
      h('div', { cls: 'stat-value' }, String(cardCount)),
      h('div', { cls: 'stat-label' }, 'Cards'),
    ),
    h('div', {},
      h('div', { cls: `stat-value${deck.reviewCount > 0 ? ' accent' : ''}` }, String(deck.reviewCount ?? 0)),
      h('div', { cls: 'stat-label' }, 'Due'),
    ),
    h('div', {},
      h('div', { cls: 'stat-value' }, String(deck.learningCount ?? 0)),
      h('div', { cls: 'stat-label' }, 'Learning'),
    ),
    h('div', {},
      h('div', { cls: 'stat-value' }, String(deck.newCount ?? 0)),
      h('div', { cls: 'stat-label', title: `New cards you can start today (${deck.newTotal ?? 0} not yet studied in total)` }, 'New today'),
    ),
    h('div', {},
      h('div', { cls: 'stat-value' }, deck.lastStudied ? fmtDate(deck.lastStudied) : '·'),
      h('div', { cls: 'stat-label' }, 'Last Studied'),
    ),
  ));

  main.appendChild(h('div', { cls: 'add-bar' },
    h('button', { cls: 'btn btn-ghost', onclick: () => { state.modal = { type: 'card', deckId: deck.id, editId: null }; render(); } },
      h('span', { html: I.plus }), 'Add Card'),
    h('button', { cls: 'btn btn-ghost', onclick: () => { state.modal = { type: 'bulk', deckId: deck.id }; render(); } },
      h('span', { html: I.rows }), 'Bulk Add'),
    h('button', { cls: 'btn btn-ghost', onclick: () => { state.modal = { type: 'generate', deckId: deck.id, step: 'input', input: '', mode: 'notes', count: 15, cards: [], busy: false, error: null }; render(); } },
      h('span', { html: I.sparkles }), 'Generate with AI'),
  ));

  const list = h('div', { cls: 'cards-list' });
  if (deck.cards === null) {
    list.appendChild(h('div', { cls: 'cards-loading' }, 'Loading cards…'));
  } else if (deck.cards.length === 0) {
    list.appendChild(h('div', { style: 'text-align:center;padding:44px;color:var(--text-3);font-size:13.5px;border:1px dashed var(--border);border-radius:var(--r)' },
      'No cards yet. Add one above, or paste many at once with Bulk Add.'));
  } else {
    deck.cards.forEach((card, i) => {
      list.appendChild(h('div', { cls: 'card-item' },
        h('div', { cls: 'card-item-number' }, String(i + 1)),
        h('div', { cls: 'card-item-content' },
          h('div', {},
            h('div', { cls: 'card-item-label' }, 'Front'),
            h('div', { cls: 'card-item-text' }, card.front),
          ),
          h('div', {},
            h('div', { cls: 'card-item-label' }, 'Back'),
            h('div', { cls: 'card-item-text' }, card.back),
          ),
        ),
        h('div', { cls: 'card-item-actions' },
          h('button', { cls: 'btn btn-icon', title: 'Edit',   onclick: e => { e.stopPropagation(); state.modal = { type: 'card', deckId: deck.id, editId: card.id }; render(); } }, h('span', { html: I.edit })),
          h('button', { cls: 'btn btn-icon', title: 'Delete', onclick: e => { e.stopPropagation(); if (confirm('Delete this card?')) A.deleteCard(deck.id, card.id); } }, h('span', { html: I.trash })),
        ),
      ));
    });
  }
  main.appendChild(list);
  wrap.appendChild(main);
  return wrap;
}

function viewStudy() {
  const s = state.study;
  if (!s?.current) { state.view = 'home'; return viewHome(); }
  const card = s.current;
  const mixed = !s.deckId;
  const deckName = state.activeDeck?.name || card.deckName;
  const frontText = s.reverse ? card.back  : card.front;
  const backText  = s.reverse ? card.front : card.back;
  const remaining = new Set([card.id, ...s.queue.map(c => c.id)]).size;
  const pct = s.total ? (s.done / s.total) * 100 : 0;
  const answeredAt = Date.now();

  const wrap = h('div', { cls: 'study-view fade-in' });
  const leave = () => { state.view = state.activeDeck ? 'deck' : 'home'; state.study = null; refreshCounts(); render(); };

  wrap.appendChild(h('div', { cls: 'study-header' },
    h('button', { cls: 'back-btn', onclick: leave },
      h('span', { html: I.left }), mixed ? 'All decks' : (deckName || 'Back')),
    h('div', { cls: 'study-header-mid' },
      s.practice ? h('span', { cls: 'study-mode-badge', title: 'Answers don’t change your schedule' }, 'Practice') : null,
      s.reverse ? h('span', { cls: 'study-mode-badge' }, 'Reverse') : null,
      mixed ? h('span', { cls: 'study-mode-badge' }, 'All decks') : null,
      h('span', { cls: 'study-progress-label' }, `${remaining} left`),
    ),
    h('span', { id: 'sync-status', cls: 'sync-status', role: 'status' }),
  ));
  wrap.appendChild(h('div', { cls: 'progress-bar-container' },
    h('div', { cls: 'progress-bar-fill', style: `width:${pct}%` }),
  ));

  const frontFace = h('div', { cls: 'card-face' },
    mixed && deckName ? h('div', { cls: 'card-deck-chip' }, deckName) : null,
    h('div', { cls: 'card-face-label' }, s.reverse ? 'Back' : 'Front'),
  );
  const frontTextEl = h('div', { cls: 'card-face-text' });
  renderRich(frontTextEl, frontText);
  frontFace.appendChild(frontTextEl);

  const backFace = h('div', { cls: 'card-face card-face-back' },
    h('div', { cls: 'card-face-label' }, s.reverse ? 'Front' : 'Back'),
  );
  const backTextEl = h('div', { cls: 'card-face-text' });
  renderRich(backTextEl, backText);
  backFace.appendChild(backTextEl);

  const flipInner = h('div', { cls: `card-flip-inner${s.isFlipped ? ' flipped' : ''}` }, frontFace, backFace);
  const flipWrap  = h('div', { cls: 'card-flip-container', onclick: () => A.flipCard() }, flipInner);

  const hint = h('div', { cls: 'card-hint', style: s.isFlipped ? 'opacity:0' : '' },
    'Click card or press', h('kbd', {}, 'Space'), 'to reveal');

  // In practice mode nothing is rescheduled, so there's no interval to show.
  const nextLabel = n => s.practice
    ? (n === 1 ? 'see again soon' : 'practice')
    : Scheduler.formatInterval(Scheduler.preview(card, n, answeredAt, TZ), answeredAt);
  const ratingBtn = (n, label) => h('button', {
    cls: `rating-btn rating-${n}`,
    onclick: () => A.rateCard(n),
  },
    h('div', { cls: 'rating-label' }, label, h('span', { cls: 'rating-key' }, String(n))),
    h('div', { cls: 'rating-interval' }, nextLabel(n)),
  );

  const acts = h('div', { cls: `rating-buttons${s.isFlipped ? '' : ' hidden'}` },
    ratingBtn(1, 'Again'),
    ratingBtn(2, 'Hard'),
    ratingBtn(3, 'Good'),
    ratingBtn(4, 'Easy'),
  );

  wrap.appendChild(h('div', { cls: 'study-content' }, flipWrap, hint, acts));
  setTimeout(updateSyncStatus, 0);
  return wrap;
}

function viewResults() {
  const s = state.study;
  if (!s) { state.view = 'home'; return viewHome(); }
  // Same rule as "Accuracy (7d)" on the home page: answers not marked Again.
  const pct   = s.answers ? Math.round(100 * (s.answers - s.ratings[1]) / s.answers) : 0;
  const title = pct === 100 ? 'Perfect.' : pct >= 80 ? 'Great work.' : pct >= 50 ? 'Keep going.' : 'Keep practicing.';
  const elapsed = Math.round((Date.now() - s.startedAt) / 1000);
  const mins = Math.floor(elapsed / 60), secs = elapsed % 60;
  const elapsedStr = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
  const learningLater = s.queue.filter(Scheduler.isLearning);
  const backSoon = learningLater.length ? Math.min(...learningLater.map(c => c.due)) : null;

  const acts = h('div', { cls: 'results-actions' });
  if (s.missed.size > 0) {
    acts.appendChild(h('button', { cls: 'btn btn-primary btn-lg', title: 'Practice: doesn’t change your schedule',
      onclick: () => A.practice(s.deckId, { reverse: s.reverse, cards: [...s.missed.values()] }) },
      h('span', { html: I.shuffle }), `Retry ${s.missed.size} missed`));
  }
  if (state.activeDeck) {
    acts.appendChild(h('button', { cls: 'btn btn-ghost btn-lg', onclick: () => { state.view = 'deck'; state.study = null; render(); } },
      h('span', { html: I.left }), 'Back to deck'));
  } else {
    acts.appendChild(h('button', { cls: 'btn btn-ghost btn-lg', onclick: () => { state.view = 'home'; state.study = null; render(); } },
      h('span', { html: I.left }), 'Back to home'));
  }

  const notes = [];
  if (s.truncated) notes.push('There were more cards due than fit in one session; start another to continue.');
  if (backSoon) notes.push(`${plural(learningLater.length, 'card')} you're learning will be ready again ${fmtUntil(backSoon)}.`);
  if (s.saved === false) notes.push('Some answers are still waiting to be saved. They’ll be sent as soon as the connection is back.');

  return h('div', { cls: 'results-view fade-in' },
    h('div', { cls: 'results-circle', title: 'Answers not marked Again' }, h('div', { cls: 'results-percent' }, `${pct}%`)),
    h('h1',  { cls: 'results-h1' }, title),
    h('p',   { cls: 'results-sub' },
      `${plural(s.total, 'card')} · ${plural(s.answers, 'answer')} · ${elapsedStr}${s.practice ? ' · practice' : ''}`),
    h('div', { cls: 'results-breakdown' },
      h('div', { cls: 'results-breakdown-cell r1' },
        h('div', { cls: 'results-breakdown-value' }, String(s.ratings[1])),
        h('div', { cls: 'results-breakdown-label' }, 'Again'),
      ),
      h('div', { cls: 'results-breakdown-cell r2' },
        h('div', { cls: 'results-breakdown-value' }, String(s.ratings[2])),
        h('div', { cls: 'results-breakdown-label' }, 'Hard'),
      ),
      h('div', { cls: 'results-breakdown-cell r3' },
        h('div', { cls: 'results-breakdown-value' }, String(s.ratings[3])),
        h('div', { cls: 'results-breakdown-label' }, 'Good'),
      ),
      h('div', { cls: 'results-breakdown-cell r4' },
        h('div', { cls: 'results-breakdown-value' }, String(s.ratings[4])),
        h('div', { cls: 'results-breakdown-label' }, 'Easy'),
      ),
    ),
    notes.length ? h('div', { cls: 'results-notes' }, ...notes.map(n => h('p', {}, n))) : null,
    acts,
  );
}

function viewExams() {
  const wrap = h('div', { cls: 'fade-in' });
  wrap.appendChild(buildHeader());
  const main = h('div', { cls: 'main' });

  main.appendChild(h('div', { cls: 'page-title' },
    h('div', {},
      h('h1', {}, 'Exams'),
      h('p', {}, state.exams.length === 0
        ? 'Track exam dates and watch the countdowns'
        : `${state.exams.length} exam${state.exams.length !== 1 ? 's' : ''} tracked`),
    ),
    h('button', { cls: 'btn btn-primary', onclick: () => { state.modal = { type: 'exam', editId: null }; render(); } },
      h('span', { html: I.plus }), 'New Exam'),
  ));

  if (state.exams.length === 0) {
    main.appendChild(h('div', { cls: 'empty-state' },
      h('div', { cls: 'empty-state-icon', html: `<svg width="44" height="44" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3.5" y="5" width="17" height="15" rx="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M3.5 9 L 20.5 9" stroke="currentColor" stroke-width="1.4"/><path d="M8 3 L 8 6 M 16 3 L 16 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>` }),
      h('h2', {}, 'No exams yet'),
      h('p', {}, 'Add an exam to see a live countdown to the date'),
      h('button', { cls: 'btn btn-primary btn-lg', onclick: () => { state.modal = { type: 'exam', editId: null }; render(); } },
        h('span', { html: I.plus }), 'Add an exam'),
    ));
    wrap.appendChild(main);
    return wrap;
  }

  const now = Date.now();
  const upcoming = state.exams.filter(e => e.examAt >= now);
  const past     = state.exams.filter(e => e.examAt <  now).slice().reverse();

  const renderExamCard = exam => {
    const c = fmtCountdown(exam.examAt);
    const cls = `exam-card${c.past ? ' past' : c.urgency ? ' ' + urgencyClass(c.urgency) : ''}`;
    const metaRows = [
      h('div', { cls: 'exam-card-meta-row' }, h('span', { html: I.clock }),
        h('span', {}, fmtExamWhen(exam.examAt) + (exam.durationMin ? ` · ${exam.durationMin} min` : ''))),
    ];
    if (exam.location) metaRows.push(h('div', { cls: 'exam-card-meta-row' }, h('span', { html: I.pin }), h('span', {}, exam.location)));

    const left = h('div', { cls: 'exam-card-left' },
      h('div', { cls: 'exam-card-name' }, exam.name),
      h('div', { cls: 'exam-card-meta' }, ...metaRows),
      exam.notes ? h('div', { cls: 'exam-card-notes' }, exam.notes) : null,
    );
    const countdownEl = h('div', { cls: 'exam-countdown', 'data-countdown': String(exam.examAt) },
      h('div', { cls: 'countdown-main' }, c.main),
      h('div', { cls: 'countdown-sub'  }, c.sub),
    );
    const actions = h('div', { cls: 'exam-card-actions' },
      h('button', { cls: 'btn btn-icon', title: 'Edit',   onclick: () => { state.modal = { type: 'exam', editId: exam.id }; render(); } }, h('span', { html: I.edit })),
      h('button', { cls: 'btn btn-icon', title: 'Delete', onclick: () => A.deleteExam(exam.id) }, h('span', { html: I.trash })),
    );
    return h('div', { cls }, left, countdownEl, actions);
  };

  if (upcoming.length > 0) {
    main.appendChild(h('div', { cls: 'exams-section-label' }, 'Upcoming'));
    const list = h('div', { cls: 'exams-list' });
    upcoming.forEach(e => list.appendChild(renderExamCard(e)));
    main.appendChild(list);
  }
  if (past.length > 0) {
    main.appendChild(h('div', { cls: 'exams-section-label' }, 'Past'));
    const list = h('div', { cls: 'exams-list' });
    past.forEach(e => list.appendChild(renderExamCard(e)));
    main.appendChild(list);
  }
  wrap.appendChild(main);
  return wrap;
}

function viewModal() {
  const modal = state.modal;
  if (!modal) return null;
  const close = () => { state.modal = null; render(); };
  const overlay = h('div', { cls: 'modal-overlay fade-in-fast', onclick: e => { if (e.target === overlay) close(); } });
  const box = h('div', { cls: ['bulk', 'generate', 'settings'].includes(modal.type) ? 'modal modal-wide' : 'modal' });

  if (modal.type === 'deck') {
    const existing = modal.editId ? (state.decks.find(d => d.id === modal.editId) ?? state.activeDeck) : null;
    const nameIn = h('input', { cls: 'form-input', type: 'text', placeholder: 'e.g. Biology Chapter 4' });
    const descIn = h('textarea', { cls: 'form-textarea', placeholder: 'Optional description' });
    // Upcoming exams, plus whichever one the deck is already linked to.
    const linkable = (state.exams || [])
      .filter(ex => examEnd(ex) > Date.now() || ex.id === existing?.examId)
      .sort((a, b) => a.examAt - b.examAt);
    const examIn = h('select', { cls: 'form-input', style: 'cursor: pointer;' },
      h('option', { value: '' }, 'No exam'),
      ...linkable.map(ex => h('option', { value: ex.id }, `${ex.name} — ${fmtExamWhen(ex.examAt)}`)),
    );
    if (existing) {
      nameIn.value = existing.name;
      descIn.value = existing.description || '';
      examIn.value = existing.examId || '';
    }

    const submit = () => {
      const name = nameIn.value.trim();
      if (!name) { nameIn.focus(); return; }
      const examId = examIn.value || null;
      if (existing) A.updateDeck(existing.id, name, descIn.value.trim(), examId);
      else          A.createDeck(name, descIn.value.trim(), examId);
    };
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });

    box.appendChild(h('h2', {}, existing ? 'Edit Deck' : 'New Deck'));
    box.appendChild(h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Name'), nameIn));
    box.appendChild(h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Description'), descIn));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label' }, 'Linked exam'),
      examIn,
      h('div', { cls: 'form-hint' }, (state.exams || []).length
        ? 'Pick the exam this deck is studying for. Shows a countdown on the deck card.'
        : 'No exams yet. Add one in the Exams page to link it here.'),
    ));
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost',   onclick: close  }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: submit }, existing ? 'Save' : 'Create Deck'),
    ));
    setTimeout(() => nameIn.focus(), 40);

  } else if (modal.type === 'card') {
    const existing = modal.editId
      ? state.activeDeck?.cards?.find(c => c.id === modal.editId)
      : null;
    const frontIn = h('textarea', { cls: 'form-textarea', placeholder: 'Question, term, or concept… (Markdown + $LaTeX$ supported)' });
    const backIn  = h('textarea', { cls: 'form-textarea', placeholder: 'Answer or definition…' });
    if (existing) { frontIn.value = existing.front; backIn.value = existing.back; }

    const submit = async (keepOpen = false) => {
      const front = frontIn.value.trim(), back = backIn.value.trim();
      if (!front) { frontIn.focus(); return; }
      if (!back)  { backIn.focus();  return; }
      try {
        if (existing) { await A.updateCard(modal.deckId, existing.id, front, back); return; }
        await A.createCard(modal.deckId, front, back);
        if (keepOpen) { frontIn.value = ''; backIn.value = ''; render(); setTimeout(() => document.querySelectorAll('.modal textarea')[0]?.focus(), 40); return; }
        state.modal = null; render();
      } catch (e) { alert(e.message); }
    };

    box.appendChild(h('h2', {}, existing ? 'Edit Card' : 'New Card'));
    box.appendChild(h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Front'), frontIn,
      h('div', { cls: 'form-hint' }, 'Markdown & LaTeX supported: **bold**, *italic*, `code`, $x^2$, $$\\int_0^1$$')));
    box.appendChild(h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Back'), backIn));
    const formActs = h('div', { cls: 'form-actions' }, h('button', { cls: 'btn btn-ghost', onclick: close }, 'Cancel'));
    if (!existing) formActs.appendChild(h('button', { cls: 'btn btn-ghost', onclick: () => submit(true) }, 'Add & Continue'));
    formActs.appendChild(h('button', { cls: 'btn btn-primary', onclick: () => submit(false) }, existing ? 'Save' : 'Add Card'));
    box.appendChild(formActs);
    setTimeout(() => frontIn.focus(), 40);

  } else if (modal.type === 'exam') {
    const existing = modal.editId ? state.exams.find(e => e.id === modal.editId) : null;
    const nameIn = h('input', { cls: 'form-input', type: 'text', placeholder: 'e.g. CS101 Final Exam' });
    const whenIn = h('input', { cls: 'form-input', type: 'datetime-local' });
    const durIn  = h('input', { cls: 'form-input', type: 'number', min: '0', max: '1440', placeholder: 'e.g. 120' });
    const locIn  = h('input', { cls: 'form-input', type: 'text', placeholder: 'e.g. Hall B, Building 4' });
    const notesIn = h('textarea', { cls: 'form-textarea', placeholder: 'Optional notes (topics to focus on, materials allowed…)' });
    if (existing) {
      nameIn.value  = existing.name;
      whenIn.value  = dateToInput(existing.examAt);
      durIn.value   = existing.durationMin ?? '';
      locIn.value   = existing.location ?? '';
      notesIn.value = existing.notes ?? '';
    } else {
      whenIn.value = defaultExamInput();
    }

    const submit = () => {
      const name = nameIn.value.trim();
      if (!name) { nameIn.focus(); return; }
      const ts = inputToTs(whenIn.value);
      if (!Number.isFinite(ts)) { whenIn.focus(); return; }
      const data = {
        name,
        examAt: ts,
        location: locIn.value.trim(),
        notes:    notesIn.value.trim(),
        durationMin: durIn.value ? parseInt(durIn.value, 10) : null,
      };
      if (existing) A.updateExam(existing.id, data);
      else          A.createExam(data);
    };
    nameIn.addEventListener('keydown', e => { if (e.key === 'Enter') whenIn.focus(); });

    box.appendChild(h('h2', {}, existing ? 'Edit Exam' : 'New Exam'));
    box.appendChild(h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Name'), nameIn));
    box.appendChild(h('div', { cls: 'form-group' },
      h('div', { cls: 'exam-form-row' },
        h('div', {}, h('label', { cls: 'form-label' }, 'Date & time'), whenIn),
        h('div', {}, h('label', { cls: 'form-label' }, 'Duration (min)'), durIn),
      ),
    ));
    box.appendChild(h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Location'), locIn));
    box.appendChild(h('div', { cls: 'form-group' }, h('label', { cls: 'form-label' }, 'Notes'), notesIn));
    box.appendChild(h('div', { cls: 'form-actions' },
      existing ? h('button', { cls: 'btn btn-danger', onclick: async () => { if (await A.deleteExam(existing.id)) { state.modal = null; render(); } } }, 'Delete') : null,
      h('button', { cls: 'btn btn-ghost',   onclick: close  }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: submit }, existing ? 'Save' : 'Add Exam'),
    ));
    setTimeout(() => nameIn.focus(), 40);

  } else if (modal.type === 'settings') {
    const s = state.settings || { hasKey: false, provider: 'anthropic' };
    let chosenProv = s.provider || 'anthropic';

    const provRow = h('div', { cls: 'bulk-sep-select' });
    const provOpts = [['anthropic', 'Anthropic (Claude)'], ['openai', 'OpenAI (GPT)']];
    provOpts.forEach(([k, label]) => {
      const opt = h('button', {
        cls: `bulk-sep-option${k === chosenProv ? ' active' : ''}`,
        onclick: () => {
          chosenProv = k;
          provRow.querySelectorAll('.bulk-sep-option').forEach(o => o.classList.remove('active'));
          opt.classList.add('active');
          keyIn.placeholder = k === 'anthropic' ? 'sk-ant-...' : 'sk-...';
        },
      }, label);
      provRow.appendChild(opt);
    });

    const keyIn = h('input', {
      cls: 'form-input', type: 'password', autocomplete: 'off',
      placeholder: chosenProv === 'anthropic' ? 'sk-ant-...' : 'sk-...',
    });

    const submit = async () => {
      const k = keyIn.value.trim();
      if (!k) { keyIn.focus(); return; }
      await A.saveApiKey(chosenProv, k);
    };
    keyIn.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });

    box.appendChild(h('h2', {}, 'Settings'));

    // Studying
    const perDayIn = h('input', { cls: 'form-input', type: 'number', min: '0', max: '9999', value: String(s.newPerDay ?? 20), style: 'max-width: 110px;' });
    const perDayStatus = h('span', { cls: 'form-hint', style: 'margin: 0;' });
    const savePerDay = async () => {
      const n = Number(perDayIn.value);
      if (!Number.isInteger(n) || n < 0 || n > 9999) { perDayIn.focus(); return; }
      if (await A.saveNewPerDay(n)) perDayStatus.textContent = 'Saved';
    };
    box.appendChild(h('div', { cls: 'settings-section-label' }, 'Studying'));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label' }, 'New cards per day, per deck'),
      h('div', { style: 'display: flex; gap: 8px; align-items: center;' },
        perDayIn, h('button', { cls: 'btn btn-ghost', onclick: savePerDay }, 'Save'), perDayStatus),
      h('div', { cls: 'form-hint' }, 'How many unseen cards each deck introduces per day. Reviews are never limited.'),
    ));

    box.appendChild(h('div', { cls: 'settings-section-label' }, 'AI card generation'));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label' }, 'AI provider'),
      provRow,
      h('div', { cls: 'form-hint' },
        'Anthropic keys: ',
        h('a', { href: 'https://console.anthropic.com/settings/keys', target: '_blank', rel: 'noopener noreferrer', style: 'color: var(--accent); text-decoration: none;' }, 'console.anthropic.com'),
        ' · OpenAI keys: ',
        h('a', { href: 'https://platform.openai.com/api-keys', target: '_blank', rel: 'noopener noreferrer', style: 'color: var(--accent); text-decoration: none;' }, 'platform.openai.com'),
      ),
    ));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label' }, s.hasKey ? 'Replace API key' : 'API key'),
      keyIn,
      h('div', { cls: 'form-hint' },
        s.hasKey
          ? 'A key is currently saved (encrypted at rest). Enter a new one to replace it, or remove the existing one below.'
          : 'Your key is stored encrypted on the server and only used for generation requests you make.',
      ),
    ));
    const keyActs = h('div', { style: 'display: flex; gap: 7px; justify-content: flex-end;' });
    if (s.hasKey) keyActs.appendChild(h('button', { cls: 'btn btn-danger', onclick: () => A.removeApiKey() }, 'Remove key'));
    keyActs.appendChild(h('button', { cls: 'btn btn-primary', onclick: submit }, 'Save key'));
    box.appendChild(keyActs);

    // Account
    const currentIn = h('input', { cls: 'form-input', type: 'password', autocomplete: 'current-password', placeholder: 'Current password' });
    const newIn     = h('input', { cls: 'form-input', type: 'password', autocomplete: 'new-password', placeholder: 'New password (at least 10 characters)' });
    const pwStatus  = h('div', { cls: 'form-hint' });
    const changePw = async () => {
      if (!currentIn.value) { currentIn.focus(); return; }
      if (!newIn.value)     { newIn.focus();     return; }
      try {
        await A.changePassword(currentIn.value, newIn.value);
        currentIn.value = newIn.value = '';
        pwStatus.textContent = 'Password changed. Other devices have been signed out.';
        pwStatus.style.color = 'var(--accent)';
      } catch (e) { pwStatus.textContent = e.message; pwStatus.style.color = 'var(--red)'; }
    };
    const deleteAcct = async () => {
      const password = prompt('This permanently deletes your account, every deck, card and exam, and your study history.\n\nType your password to confirm:');
      if (!password) return;
      try { await A.deleteAccount(password); } catch (e) { notify(e.message); }
    };
    box.appendChild(h('div', { cls: 'settings-section-label' }, 'Account'));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label' }, 'Change password'),
      h('div', { style: 'display: grid; gap: 6px;' }, currentIn, newIn),
      pwStatus,
      h('div', { style: 'display: flex; gap: 7px; justify-content: flex-end; margin-top: 8px;' },
        h('button', { cls: 'btn btn-ghost', onclick: changePw }, 'Change password')),
    ));
    box.appendChild(h('div', { style: 'display: flex; gap: 7px; flex-wrap: wrap; justify-content: space-between; align-items: center;' },
      h('button', { cls: 'btn btn-ghost', onclick: () => A.signOutOthers() }, 'Sign out other devices'),
      h('button', { cls: 'btn btn-danger', onclick: deleteAcct }, 'Delete account…'),
    ));

    box.appendChild(h('div', { cls: 'form-actions' }, h('button', { cls: 'btn btn-ghost', onclick: close }, 'Close')));

  } else if (modal.type === 'nothing-due') {
    box.appendChild(h('h2', {}, 'Nothing to study right now'));
    box.appendChild(h('p', { style: 'color: var(--text-2); font-size: 13.5px; line-height: 1.55; margin-bottom: 6px;' },
      modal.nextDue
        ? `You're all caught up. The next card is due ${fmtUntil(modal.nextDue)}.`
        : 'You’re all caught up, and today’s new cards are done.'));
    box.appendChild(h('p', { style: 'color: var(--text-2); font-size: 13.5px; line-height: 1.55;' },
      modal.deckId
        ? 'You can practise the whole deck anyway; practice doesn’t change when cards are due.'
        : 'Open a deck to practise it, or add more cards.'));
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost', onclick: close }, 'Close'),
      modal.deckId ? h('button', { cls: 'btn btn-primary', onclick: () => A.practice(modal.deckId) }, 'Practise anyway') : null,
    ));

  } else if (modal.type === 'generate') {
    const hasKey = state.settings?.hasKey;

    if (!hasKey) {
      box.appendChild(h('h2', {}, 'Generate with AI'));
      box.appendChild(h('p', { style: 'color: var(--text-2); font-size: 13.5px; line-height: 1.5; margin-bottom: 18px;' },
        'You need to add an API key first. Open Settings, paste an Anthropic or OpenAI key, then come back here.'));
      box.appendChild(h('div', { cls: 'form-actions' },
        h('button', { cls: 'btn btn-ghost',   onclick: close }, 'Cancel'),
        h('button', { cls: 'btn btn-primary', onclick: () => A.openSettings() }, 'Open Settings'),
      ));
    } else if (modal.step === 'input') {
      const modeRow = h('div', { cls: 'bulk-sep-select' });
      const modes = [['notes', 'From notes'], ['topic', 'From topic']];
      modes.forEach(([k, label]) => {
        const opt = h('button', {
          cls: `bulk-sep-option${k === modal.mode ? ' active' : ''}`,
          onclick: () => {
            modal.mode = k;
            modeRow.querySelectorAll('.bulk-sep-option').forEach(o => o.classList.remove('active'));
            opt.classList.add('active');
            input.placeholder = k === 'topic'
              ? 'e.g. The Krebs cycle, or French Revolution causes'
              : 'Paste your notes here. Lectures, readings, summaries — anything you want flashcards from.';
          },
        }, label);
        modeRow.appendChild(opt);
      });

      const input = h('textarea', {
        cls: 'form-textarea bulk-textarea',
        placeholder: modal.mode === 'topic'
          ? 'e.g. The Krebs cycle, or French Revolution causes'
          : 'Paste your notes here, or drop a PDF / DOCX / TXT file below.',
      });
      input.value = modal.input || '';

      const fileStatus = h('div', { style: 'font-size: 11.5px; color: var(--text-3); min-height: 14px;' });
      const fileInput  = h('input', { type: 'file', accept: '.pdf,.docx,.txt,.md,.markdown,application/pdf,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document', style: 'display: none;' });

      const handleFile = async (file) => {
        if (!file) return;
        fileStatus.textContent = `Reading ${file.name}…`;
        fileStatus.style.color = 'var(--text-2)';
        try {
          const text = await A.extractFileText(file);
          if (!text.trim()) throw new Error('No text could be extracted from that file.');
          const trimmed = text.length > 120000 ? text.slice(0, 120000) : text;
          input.value = trimmed;
          modal.input = trimmed;
          const kb = (file.size / 1024).toFixed(0);
          const chars = trimmed.length.toLocaleString();
          fileStatus.textContent = `Loaded ${file.name} (${kb} KB, ${chars} chars)${text.length > 120000 ? ' · truncated to 120k chars' : ''}`;
          fileStatus.style.color = 'var(--accent)';
        } catch (e) {
          fileStatus.textContent = e.message || 'Failed to read file';
          fileStatus.style.color = 'var(--red)';
        }
      };
      fileInput.addEventListener('change', e => handleFile(e.target.files[0]));

      const dropZone = h('div', {
        style: 'border: 1px dashed var(--border); border-radius: var(--r-sm); padding: 14px; text-align: center; cursor: pointer; transition: all 0.15s; font-size: 12.5px; color: var(--text-2);',
        onclick: () => fileInput.click(),
      },
        h('div', { style: 'display: flex; align-items: center; justify-content: center; gap: 8px;' },
          h('span', { html: I.upload, style: 'opacity: 0.7;' }),
          h('span', {}, 'Click or drop a file — PDF, DOCX, TXT, or MD'),
        ),
        fileInput,
      );
      dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.style.borderColor = 'var(--accent)'; dropZone.style.background = 'var(--accent-dim)'; });
      dropZone.addEventListener('dragleave', () => { dropZone.style.borderColor = 'var(--border)'; dropZone.style.background = 'transparent'; });
      dropZone.addEventListener('drop', e => {
        e.preventDefault();
        dropZone.style.borderColor = 'var(--border)';
        dropZone.style.background = 'transparent';
        handleFile(e.dataTransfer.files[0]);
      });

      const countIn = h('input', { cls: 'form-input', type: 'number', min: '1', max: '40', value: String(modal.count || 15), style: 'max-width: 90px;' });

      const submit = async () => {
        const text = input.value.trim();
        if (!text) { input.focus(); return; }
        modal.input = text;
        modal.count = Math.max(1, Math.min(40, parseInt(countIn.value, 10) || 15));
        modal.step = 'loading';
        modal.error = null;
        render();
        try {
          const cards = await A.generateCards(modal.deckId, modal.mode, modal.input, modal.count);
          modal.cards = cards.map(c => ({ ...c, keep: true }));
          modal.step = 'preview';
        } catch (e) {
          modal.step = 'input';
          modal.error = e.message || 'Generation failed';
        }
        render();
      };

      box.appendChild(h('h2', {}, 'Generate with AI'));
      if (modal.error) box.appendChild(h('div', { cls: 'auth-error' }, modal.error));
      box.appendChild(h('div', { cls: 'form-group' },
        h('label', { cls: 'form-label' }, 'Source'),
        modeRow,
      ));
      box.appendChild(h('div', { cls: 'form-group' },
        h('label', { cls: 'form-label' }, modal.mode === 'topic' ? 'Topic' : 'Notes'),
        input,
        modal.mode === 'notes' ? h('div', { style: 'margin-top: 8px; display: flex; flex-direction: column; gap: 6px;' }, dropZone, fileStatus) : null,
      ));
      box.appendChild(h('div', { cls: 'form-group', style: 'display: flex; align-items: center; gap: 10px;' },
        h('label', { cls: 'form-label', style: 'margin: 0;' }, 'How many cards?'),
        countIn,
        h('span', { style: 'font-size: 11.5px; color: var(--text-3);' }, '(1–40)'),
      ));
      box.appendChild(h('div', { cls: 'form-actions' },
        h('button', { cls: 'btn btn-ghost',   onclick: close }, 'Cancel'),
        h('button', { cls: 'btn btn-primary', onclick: submit }, 'Generate'),
      ));
      setTimeout(() => input.focus(), 40);

    } else if (modal.step === 'loading') {
      box.appendChild(h('h2', {}, 'Generating…'));
      box.appendChild(h('div', { style: 'padding: 32px 12px; text-align: center; color: var(--text-2); font-size: 13.5px;' },
        'Asking the model for ', String(modal.count), ' cards. This usually takes 5–15 seconds.'));

    } else if (modal.step === 'preview') {
      const kept = () => modal.cards.filter(c => c.keep).length;
      const countEl = h('strong', { style: 'color: var(--accent);' }, String(kept()));
      const info = h('div', { cls: 'bulk-info' }, h('span', {}, countEl, ' of ', String(modal.cards.length), ' cards selected'));

      const list = h('div', { style: 'max-height: 360px; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--r-sm); padding: 4px;' });
      modal.cards.forEach((c, idx) => {
        const frontEl = h('textarea', { cls: 'form-textarea', style: 'min-height: 38px; font-size: 13px;' });
        frontEl.value = c.front;
        frontEl.addEventListener('input', () => { c.front = frontEl.value; });
        const backEl  = h('textarea', { cls: 'form-textarea', style: 'min-height: 38px; font-size: 13px;' });
        backEl.value = c.back;
        backEl.addEventListener('input', () => { c.back = backEl.value; });

        const toggle = h('input', { type: 'checkbox', style: 'cursor: pointer; accent-color: var(--accent);' });
        toggle.checked = c.keep;
        toggle.addEventListener('change', () => {
          c.keep = toggle.checked;
          row.style.opacity = c.keep ? '1' : '0.4';
          countEl.textContent = String(kept());
        });

        const row = h('div', {
          style: `display: grid; grid-template-columns: 28px 1fr 1fr; gap: 8px; padding: 8px; border-bottom: 1px solid var(--border); opacity: ${c.keep ? '1' : '0.4'};`,
        },
          h('div', { style: 'display: flex; flex-direction: column; align-items: center; gap: 6px; padding-top: 6px;' },
            toggle,
            h('span', { style: 'font-size: 10.5px; color: var(--text-3); font-family: var(--mono);' }, String(idx + 1)),
          ),
          frontEl,
          backEl,
        );
        list.appendChild(row);
      });

      const addAll = async () => {
        const toSave = modal.cards.filter(c => c.keep && c.front.trim() && c.back.trim())
                                  .map(c => ({ front: c.front.trim(), back: c.back.trim() }));
        if (!toSave.length) { alert('Nothing to add. Tick at least one card.'); return; }
        try {
          const n = await A.bulkAddCards(modal.deckId, toSave);
          state.modal = null; render();
          if (n < toSave.length) alert(`Added ${n} of ${toSave.length} cards.`);
        } catch (e) { alert(e.message); }
      };

      const regenerate = () => {
        modal.step = 'input';
        modal.cards = [];
        render();
      };

      box.appendChild(h('h2', {}, 'Review generated cards'));
      box.appendChild(h('p', { style: 'color: var(--text-2); font-size: 12.5px; margin-bottom: 12px;' },
        'Uncheck any you don\'t want. Edit fronts or backs in place. Then add them to the deck.'));
      box.appendChild(info);
      box.appendChild(list);
      box.appendChild(h('div', { cls: 'form-actions' },
        h('button', { cls: 'btn btn-ghost',   onclick: regenerate }, 'Start over'),
        h('button', { cls: 'btn btn-ghost',   onclick: close      }, 'Cancel'),
        h('button', { cls: 'btn btn-primary', onclick: addAll     }, 'Add to deck'),
      ));
    }

  } else if (modal.type === 'bulk') {
    let chosenSep = 'auto';
    const textarea = h('textarea', { cls: 'form-textarea bulk-textarea', placeholder:
      'Paste one card per line. Common formats auto-detected:\n\nphotosynthesis: process by which plants convert light into energy\nmitosis - cell division producing two identical daughter cells\nDNA\tdeoxyribonucleic acid\n\nUse a tab, " - ", ": ", " = " or " | " between term and definition.' });
    const info       = h('div', { cls: 'bulk-info' });
    const preview    = h('div', { cls: 'bulk-preview' });
    const refresh = () => {
      const cards = parseBulk(textarea.value, chosenSep);
      info.innerHTML = '';
      info.appendChild(h('span', {}, 'Detected ', h('strong', {}, String(cards.length)), ` card${cards.length !== 1 ? 's' : ''}`));
      preview.innerHTML = '';
      if (cards.length === 0) preview.appendChild(h('div', { cls: 'bulk-preview-empty' }, 'Preview will show here'));
      else {
        cards.slice(0, 30).forEach(c => preview.appendChild(h('div', { cls: 'bulk-preview-row' },
          h('span', {}, c.front), h('span', {}, c.back))));
        if (cards.length > 30) preview.appendChild(h('div', { cls: 'bulk-preview-empty' }, `… and ${cards.length - 30} more`));
      }
    };
    textarea.addEventListener('input', refresh);

    const sepRow = h('div', { cls: 'bulk-sep-select' });
    const sepOpts = [['auto', 'Auto'], ['tab', 'Tab'], ['dash', '- dash'], ['colon', ': colon'], ['equals', '= equals'], ['pipe', '| pipe']];
    sepOpts.forEach(([k, label]) => {
      const opt = h('button', {
        cls: `bulk-sep-option${k === 'auto' ? ' active' : ''}`,
        onclick: () => {
          chosenSep = k;
          sepRow.querySelectorAll('.bulk-sep-option').forEach(o => o.classList.remove('active'));
          opt.classList.add('active');
          refresh();
        },
      }, label);
      sepRow.appendChild(opt);
    });

    const submit = async () => {
      const cards = parseBulk(textarea.value, chosenSep);
      if (cards.length === 0) { alert('No cards detected. Check the separator.'); return; }
      try {
        const n = await A.bulkAddCards(modal.deckId, cards);
        state.modal = null;
        render();
        if (n < cards.length) alert(`Added ${n} of ${cards.length} cards (some had empty fields)`);
      } catch (e) { alert(e.message); }
    };

    box.appendChild(h('h2', {}, 'Bulk Add Cards'));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label' }, 'Separator'),
      sepRow,
    ));
    box.appendChild(h('div', { cls: 'form-group' },
      h('label', { cls: 'form-label' }, 'Paste cards'),
      textarea,
    ));
    box.appendChild(info);
    box.appendChild(preview);
    box.appendChild(h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost', onclick: close }, 'Cancel'),
      h('button', { cls: 'btn btn-primary', onclick: submit }, 'Add Cards'),
    ));
    setTimeout(() => { textarea.focus(); refresh(); }, 40);
  }

  overlay.appendChild(box);
  return overlay;
}

// ── Overlays: Search & Shortcuts ───────────────────────────────────────────
function openSearch() {
  state.overlay = 'search';
  state.searchQuery = '';
  state.searchResults = { decks: [], cards: [] };
  state.searchIndex = 0;
  render();
  setTimeout(() => document.getElementById('search-input')?.focus(), 40);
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

  const results = h('div', { cls: 'search-results', id: 'search-results' });

  const box = h('div', { cls: 'search-box' },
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
  const box = h('div', { cls: 'modal shortcuts-modal' },
    h('h2', {}, 'Keyboard Shortcuts'),
    h('div', { cls: 'shortcuts-grid' },
      h('div', { cls: 'shortcuts-section' },
        h('h3', {}, 'Anywhere'),
        h('div', { cls: 'shortcuts-list' },
          row('Open search',     kbd(cmdKey), kbd('K')),
          row('Show shortcuts',  kbd('?')),
          row('Close / cancel',  kbd('Esc')),
          row('Go home',         kbd('g'), kbd('h')),
          row('Go to exams',     kbd('g'), kbd('e')),
        ),
      ),
      h('div', { cls: 'shortcuts-section' },
        h('h3', {}, 'Studying'),
        h('div', { cls: 'shortcuts-list' },
          row('Flip card',       kbd('Space'), h('span', {style:'color:var(--text-3);font-size:11px'}, 'or'), kbd('↵')),
          row('Again',           kbd('1')),
          row('Hard',            kbd('2')),
          row('Good',            kbd('3')),
          row('Easy',            kbd('4')),
        ),
      ),
      h('div', { cls: 'shortcuts-section' },
        h('h3', {}, 'Decks'),
        h('div', { cls: 'shortcuts-list' },
          row('New deck',        kbd('n')),
          row('Add card',        kbd('a')),
          row('Bulk add',        kbd('b')),
          row('Study deck',      kbd('s')),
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
        ),
      ),
    ),
    h('div', { cls: 'form-actions' },
      h('button', { cls: 'btn btn-ghost', onclick: () => { state.overlay = null; render(); } }, 'Close'),
    ),
  );
  overlay.appendChild(box);
  return overlay;
}

// ── Render ─────────────────────────────────────────────────────────────────
function render() {
  const app = document.getElementById('app');
  app.innerHTML = '';
  const views = { loading: viewLoading, auth: viewAuth, home: viewHome, deck: viewDeck, study: viewStudy, results: viewResults, exams: viewExams };
  app.appendChild((views[state.view] || viewHome)());
  const modal = viewModal();
  if (modal) app.appendChild(modal);
  const so = viewSearchOverlay();
  if (so) app.appendChild(so);
  const sh = viewShortcutsOverlay();
  if (sh) app.appendChild(sh);

  // Live countdown ticker: only when something on screen needs it
  if (document.querySelector('[data-countdown]')) startCountdownTicker();
  else stopCountdownTicker();
}

// ── Keyboard ───────────────────────────────────────────────────────────────
let gPending = false;
document.addEventListener('keydown', e => {
  const inField = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);
  // Cmd/Ctrl+K works anywhere
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (state.overlay === 'search') { state.overlay = null; render(); }
    else openSearch();
    return;
  }
  if (e.key === 'Escape') {
    if (state.overlay)     { state.overlay = null; render(); return; }
    if (state.modal)       { state.modal = null;  render(); return; }
  }
  if (inField || state.modal) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;   // leave browser shortcuts (Ctrl+N, Cmd+A, …) alone
  if (state.overlay === 'search') return; // search handles its own keys

  if (state.overlay === 'shortcuts') {
    if (e.key === '?' || e.key === 'Escape') { state.overlay = null; render(); }
    return;
  }
  if (e.key === '?') { state.overlay = 'shortcuts'; render(); return; }

  // "g h" → go home
  if (e.key === 'g' && !gPending) { gPending = true; setTimeout(() => { gPending = false; }, 700); return; }
  if (gPending && e.key === 'h') { gPending = false; state.view = 'home'; state.activeDeck = null; render(); return; }
  if (gPending && e.key === 'e') { gPending = false; A.openExams(); return; }
  gPending = false;

  if (state.view === 'exams' && e.key === 'n') { state.modal = { type: 'exam', editId: null }; render(); return; }

  if (state.view === 'study' && state.study) {
    if ((e.key === ' ' || e.key === 'Enter') && !state.study.isFlipped) { e.preventDefault(); A.flipCard(); return; }
    if (state.study.isFlipped) {
      if (['1','2','3','4'].includes(e.key)) { e.preventDefault(); A.rateCard(parseInt(e.key, 10)); return; }
    }
    return;
  }

  if (state.view === 'home') {
    if (e.key === 'n') { state.modal = { type: 'deck', editId: null }; render(); }
  } else if (state.view === 'deck' && state.activeDeck) {
    if (e.key === 'a')      { state.modal = { type: 'card', deckId: state.activeDeck.id, editId: null }; render(); }
    else if (e.key === 'b') { state.modal = { type: 'bulk', deckId: state.activeDeck.id }; render(); }
    else if (e.key === 's' && state.activeDeck.cards?.length) {
      A.startStudy(state.activeDeck.id);
    }
  }
});

// ── Boot ───────────────────────────────────────────────────────────────────
render();
(async () => {
  try {
    state.user = await api.get('/api/auth/me');
    reviewSync.load(state.user.id);   // send any answers saved while offline last time
    const [decks, stats, exams, settings] = await Promise.all([
      api.get('/api/decks'), api.get('/api/stats'), api.get('/api/exams'),
      api.get('/api/settings').catch(() => ({ hasKey: false, provider: 'anthropic', newPerDay: 20 })),
    ]);
    state.decks = decks;
    state.stats = stats;
    state.exams = exams;
    state.settings = settings;
    state.view = 'home';
  } catch {
    state.view = 'auth';
    try { state.signupOpen = (await api.get('/api/auth/config')).signupOpen; } catch {}
  }
  render();
})();
