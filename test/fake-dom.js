// Just enough of a browser to run public/app.js whole in a vm: elements with classes, attributes, children, events and
// the few selectors the page uses; no layout, no real HTML parsing. For the page tests only.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '..', 'public');

// ── Selectors: tag, #id, .class, [attr], [attr="v"], :not(...), groups with commas and descendants with spaces ──
function splitTop(text, separator) {
  const parts = [];
  let depth = 0, quote = null, last = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (depth === 0 && (separator === ' ' ? /\s/.test(ch) : ch === separator)) { parts.push(text.slice(last, i)); last = i + 1; }
  }
  parts.push(text.slice(last));
  return parts.map(p => p.trim()).filter(Boolean);
}
function parseCompound(text) {
  const parts = { tag: null, tests: [] };
  const re = /^([a-zA-Z][\w-]*)|^#([\w-]+)|^\.([\w-]+)|^\[([\w-]+)(?:=("[^"]*"|'[^']*'|[^\]]*))?\]|^:not\(((?:[^()]|\([^()]*\))*)\)/;
  let rest = text;
  while (rest) {
    const m = re.exec(rest);
    if (!m) throw new Error(`fake-dom: unsupported selector ${text}`);
    if (m[1]) parts.tag = m[1].toUpperCase();
    else if (m[2]) parts.tests.push(el => el.id === m[2]);
    else if (m[3]) parts.tests.push(el => el.classList.contains(m[3]));
    else if (m[4]) {
      const want = m[5] === undefined ? null : m[5].replace(/^["']|["']$/g, '');
      parts.tests.push(el => (want === null ? el.hasAttribute(m[4]) : el.getAttribute(m[4]) === want));
    } else if (m[6] !== undefined) {
      const inner = parseCompound(m[6]);
      parts.tests.push(el => !matchCompound(el, inner));
    }
    rest = rest.slice(m[0].length);
  }
  return parts;
}
const matchCompound = (el, c) => (!c.tag || el.tagName === c.tag) && c.tests.every(t => t(el));
function parseSelector(sel) {
  return splitTop(sel, ',').map(group => splitTop(group, ' ').map(parseCompound));
}
function matches(el, sel) {
  return parseSelector(sel).some(chain => {
    if (!matchCompound(el, chain[chain.length - 1])) return false;
    let node = el.parentNode;
    for (let i = chain.length - 2; i >= 0; i--) {
      while (node && !(node.nodeType === 1 && matchCompound(node, chain[i]))) node = node.parentNode;
      if (!node) return false;
      node = node.parentNode;
    }
    return true;
  });
}

// ── Nodes ──
class Text {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); this.parentNode = null; }
}

class Element {
  constructor(tagName, doc) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.children = [];
    this.attrs = new Map();
    this.listeners = new Map();
    this.style = { cssText: '' };
    this.scrollTop = 0;
    this.value = '';
    this.checked = false;
    const el = this;
    this.classList = {
      contains: c => el.className.split(/\s+/).includes(c),
      add: (...cs) => { el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...cs])].join(' '); },
      remove: (...cs) => { el.className = el.className.split(/\s+/).filter(c => c && !cs.includes(c)).join(' '); },
      toggle: (c, force) => {
        const on = force === undefined ? !el.classList.contains(c) : force;
        el.classList[on ? 'add' : 'remove'](c);
        return on;
      },
    };
    this.dataset = new Proxy({}, {
      get: (_, key) => el.getAttribute(`data-${String(key).replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`) ?? undefined,
      set: (_, key, value) => { el.setAttribute(`data-${String(key).replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`, value); return true; },
    });
  }
  get className() { return this.attrs.get('class') ?? ''; }
  set className(v) { this.attrs.set('class', String(v)); }
  get id() { return this.attrs.get('id') ?? ''; }
  set id(v) { this.attrs.set('id', String(v)); }
  get hidden() { return this.attrs.has('hidden'); }
  get disabled() { return this.attrs.has('disabled'); }
  get firstChild() { return this.children[0] ?? null; }
  get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument; }
  get offsetParent() { return this.isConnected ? this.parentNode : null; }
  get textContent() { return this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.children = []; if (String(v)) this.appendChild(new Text(v)); }
  get innerHTML() { return this.html ?? ''; }
  set innerHTML(v) {
    this.children.forEach(c => { c.parentNode = null; });
    this.children = [];
    this.html = String(v);
    const tag = /^\s*<([a-zA-Z][\w-]*)/.exec(this.html);
    if (tag) this.appendChild(new Element(tag[1], this.ownerDocument));   // the first tag only: enough for icons
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  appendChild(node) { if (node.parentNode) node.parentNode.removeChild(node); node.parentNode = this; this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children.forEach(c => { c.parentNode = null; }); this.children = []; nodes.forEach(n => this.appendChild(n)); }
  get clientWidth() { return 800; }
  prepend(node) { if (node.parentNode) node.parentNode.removeChild(node); node.parentNode = this; this.children.unshift(node); }
  removeChild(node) { const i = this.children.indexOf(node); if (i >= 0) this.children.splice(i, 1); node.parentNode = null; return node; }
  remove() { this.parentNode?.removeChild(this); }
  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    const i = parent.children.indexOf(this);
    parent.children[i] = node;
    node.parentNode = parent;
    this.parentNode = null;
  }
  contains(node) { for (let n = node; n; n = n.parentNode) if (n === this) return true; return false; }
  matches(sel) { return matches(this, sel); }
  closest(sel) { for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (matches(n, sel)) return n; return null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = node => { for (const c of node.children || []) { if (c.nodeType === 1) { if (matches(c, sel)) out.push(c); walk(c); } } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener(type, fn) { const l = this.listeners.get(type); if (l) l.splice(l.indexOf(fn) >>> 0, 1); }
  // Bubbles up through the parents to the document, like the browser's.
  dispatchEvent(event) {
    event.target ??= this;
    event.preventDefault ??= () => { event.defaultPrevented = true; };
    event.stopPropagation ??= () => { event.stopped = true; };
    for (let n = this; n && !event.stopped; n = n.parentNode) for (const fn of n.listeners?.get(event.type) ?? []) fn(event);
    return !event.defaultPrevented;
  }
  // As in a browser, an element no longer on the page can't take focus (a late timer focusing a closed dialog's button).
  focus() { if (this.isConnected) this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  click() { this.dispatchEvent({ type: 'click', bubbles: true }); }
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  setSelectionRange() {}
}

// ── The page: window, document, location, storage, fetch, and the scripts of index.html in order ──
function createPage({ me = { account: null }, options = { google: false }, search = '', hash = '', origin = 'http://localhost', fetchOther = null } = {}) {
  const doc = new Element('#document', null);
  doc.nodeType = 9;
  doc.ownerDocument = doc;
  const body = new Element('body', doc);
  const app = new Element('div', doc);
  app.id = 'app';
  doc.appendChild(body);
  body.appendChild(app);
  doc.body = body;
  doc.activeElement = body;
  doc.visibilityState = 'visible';
  doc.title = '';
  doc.createElement = tag => new Element(tag, doc);
  doc.createElementNS = (ns, tag) => new Element(tag, doc);
  doc.createTextNode = text => new Text(text);
  doc.getElementById = id => (body.id === id ? body : body.querySelectorAll(`#${id}`)[0] ?? null);

  const fetches = [];
  const storage = new Map();
  const localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: k => { storage.delete(k); }, key: i => [...storage.keys()][i] ?? null, get length() { return storage.size; },
  };
  const windowListeners = new Map();
  const hashchange = () => Promise.resolve().then(() => { for (const fn of windowListeners.get('hashchange') ?? []) fn({ type: 'hashchange' }); });
  let hashValue = hash;
  // Setting the hash from the page is a navigation (a hashchange follows); replaceState changes it quietly.
  const location = {
    search, pathname: '/', reloads: 0, reload() { this.reloads++; },
    get hash() { return hashValue; },
    set hash(v) {
      const next = String(v).startsWith('#') ? String(v) : '#' + v;
      if (next !== hashValue) { hashValue = next; hashchange(); }
    },
  };
  const replaced = [];
  const history = {
    length: 1,
    replaceState: (state, title, url) => {
      replaced.push(url);
      const u = new URL(url, origin + '/');
      location.search = u.search; hashValue = u.hash; location.pathname = u.pathname;
    },
  };
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetchFn = async (url, opts = {}) => {
    const text = String(url);
    fetches.push({ url: text, method: opts.method || 'GET' });
    if (text === '/api/me') return json(200, typeof me === 'function' ? me() : me);
    if (text === '/api/auth-options') return json(200, options);
    if (text === '/api/health') return json(200, { ok: true });
    if (fetchOther) return fetchOther(text, opts, json);
    return json(500, { error: 'The test server answers nothing else' });
  };

  const context = {
    document: doc, localStorage, location, history, fetch: fetchFn, console, URL, URLSearchParams, Intl, Math, Date, JSON, Promise,
    AbortController, crypto: globalThis.crypto, CSS: { escape: s => String(s).replace(/["\\]/g, '\\$&') },
    navigator: { userAgent: 'test' }, clearTimeout, clearInterval, queueMicrotask,
    // The page's own timers (a clock every second, a poll every ten) must not keep the test process alive.
    setTimeout: (...a) => setTimeout(...a).unref(), setInterval: (...a) => setInterval(...a).unref(),
    requestAnimationFrame: fn => setTimeout(fn, 0).unref(), innerWidth: 1024, Blob: globalThis.Blob,
    addEventListener: (type, fn) => { if (!windowListeners.has(type)) windowListeners.set(type, []); windowListeners.get(type).push(fn); },
    scrollTo() {},
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  for (const file of ['scheduler.js', 'study-activity.js', 'notes.js', 'csv.js', 'account-page.js', 'demo.js', 'app.js']) {
    if (file === 'demo.js' && !fs.existsSync(path.join(PUBLIC, file))) continue;
    vm.runInContext(fs.readFileSync(path.join(PUBLIC, file), 'utf8'), context, { filename: file });
  }

  // What a person does: wait for the page to settle, press things, read what is on the page.
  const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };
  const page = {
    context, fetches, localStorage, replaced, location, document: doc,
    settle,
    eval: code => vm.runInContext(code, context),
    $: sel => app.querySelector(sel),
    $$: sel => app.querySelectorAll(sel),
    text: () => app.textContent,
    all: sel => doc.querySelectorAll(sel),
    // A click on a link whose address is "#/…" moves the page there, as the browser does.
    async click(target) {
      const el = typeof target === 'string' ? page.$(target) : target;
      if (!el) throw new Error(`nothing to click: ${target}`);
      const link = el.closest('a');
      el.dispatchEvent({ type: 'click', bubbles: true });
      const href = link?.getAttribute('href');
      if (href && href.startsWith('#')) location.hash = href;
      await settle();
    },
    async press(key) { doc.dispatchEvent({ type: 'keydown', key, target: doc.activeElement ?? body, bubbles: true }); await settle(); },
    button: label => page.$$('button, a').find(b => b.textContent.trim() === label || b.getAttribute('aria-label') === label) ?? null,
    hasText: s => page.text().includes(s),
    dataCalls: () => fetches.filter(f => f.url.startsWith('/api/') && !['/api/me', '/api/auth-options', '/api/health'].includes(f.url)),
  };
  return page;
}

module.exports = { createPage };
