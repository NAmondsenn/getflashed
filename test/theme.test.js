const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.css'), 'utf8');

function rootTokens() {
  const m = css.match(/:root\s*\{([^}]*)\}/);
  assert.ok(m, ':root block exists');
  const map = {};
  for (const d of m[1].replace(/\/\*[\s\S]*?\*\//g, '').split(';')) {
    const i = d.indexOf(':');
    if (i > 0) map[d.slice(0, i).trim()] = d.slice(i + 1).trim();
  }
  return map;
}
const T = rootTokens();

const EXPECTED = {
  '--bg': '#0e1014', '--surface': '#161a21', '--surface-2': '#1d222a', '--surface-3': '#232933',
  '--border': '#232933', '--border-hover': '#2c333d', '--divider': '#1f242c',
  '--text': '#f2f4f7', '--text-2': '#cfd6de', '--text-3': '#8b95a1',
  '--accent': '#3ccf86', '--accent-hover': '#5fd49a', '--on-accent': '#06140d',
  '--accent-soft': '#16301f', '--accent-soft-text': '#7de3ae', '--panel': '#0f5c35', '--brand': '#16934f',
  '--again-bg': '#2a1515', '--again-text': '#ffb4b4', '--again-ring': '#5a2a2a',
  '--hard-bg': '#2a2112', '--hard-text': '#ffd28a', '--hard-ring': '#5a4520',
  '--easy-bg': '#122230', '--easy-text': '#9fd2ff', '--easy-ring': '#234a66',
  '--r-card': '1.375rem', '--r': '0.75rem', '--r-sm': '0.625rem',
};

function lum(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a, b) {
  const [x, y] = [lum(T[a]), lum(T[b])].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

test('every colour and radius token has the spec value', () => {
  for (const [k, v] of Object.entries(EXPECTED)) assert.strictEqual(T[k], v, k);
});

test('text pairs reach 4.5:1', () => {
  const pairs = [];
  for (const t of ['--text', '--text-2', '--text-3']) for (const b of ['--bg', '--surface', '--surface-2']) pairs.push([t, b]);
  pairs.push(['--on-accent', '--accent'], ['--accent-soft-text', '--accent-soft'], ['--accent', '--surface'],
    ['--again-text', '--again-bg'], ['--hard-text', '--hard-bg'], ['--easy-text', '--easy-bg']);
  for (const [f, b] of pairs) assert.ok(contrast(f, b) >= 4.5, `${f} on ${b} is ${contrast(f, b).toFixed(2)}`);
});

test('no paper grain, vignette or gradients', () => {
  assert.ok(!/body::(before|after)/.test(css), 'body pseudo-elements');
  assert.ok(!/radial-gradient/.test(css), 'radial-gradient');
  assert.ok(!/linear-gradient/.test(css), 'linear-gradient');
});

test('old colours and removed tokens are gone', () => {
  for (const s of ['#0a0a0a', 'rgba(10,10,10', '--accent-glow', '--accent-strong', '--accent-dim', '--rule', '--r-lg']) {
    assert.ok(!css.includes(s), s);
  }
  assert.ok(!/var\(--ink/.test(css) && !/--ink/.test(css), '--ink');
});

test('current and pressed ghost buttons are told apart by the soft green', () => {
  const m = css.match(/\.btn\.current, \.btn\[aria-pressed="true"\] \{([^}]*)\}/);
  assert.ok(m, 'rule covers .current and aria-pressed');
  assert.match(m[1], /background: var\(--accent-soft\)/);
  assert.match(m[1], /color: var\(--accent-soft-text\)/);
});

test('the suggested grade ring is visible on every grade, including Good', () => {
  assert.match(css, /\.rating-3\.suggested \{[^}]*var\(--accent\)/);
  assert.match(css, /\.rating-btn\.suggested \{[^}]*currentColor/);
});
