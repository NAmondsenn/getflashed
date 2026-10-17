// Reads CSV and TSV text for importing cards: RFC 4180, so a quoted field may hold the
// separator, line breaks, and quotes written twice (""). Shared by the browser, which shows
// a preview before importing, and the tests.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Csv = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_CHARS   = 8 * 1024 * 1024;
  const MAX_ROWS    = 10000;
  const MAX_COLUMNS = 100;
  const MAX_FIELD   = 100000;
  const SEPARATORS  = [',', '\t', ';'];

  class CsvError extends Error {}
  const fail = message => { throw new CsvError(message); };

  // The separator used most on the first line (outside quotes). Ties go to a tab, which
  // text rarely contains, then a comma.
  function guessSeparator(text) {
    const counts = new Map(['\t', ',', ';'].map(s => [s, 0]));
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '"') { if (quoted && text[i + 1] === '"') i++; else quoted = !quoted; }
      else if (!quoted) {
        if (c === '\n' || c === '\r') break;
        if (counts.has(c)) counts.set(c, counts.get(c) + 1);
      }
    }
    const [best, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
    return n ? best : ',';
  }

  // { separator, rows: [{ line, cells }] }. Blank lines are skipped; `line` is the line each
  // row starts on, for error messages. Throws a CsvError naming the line for malformed input.
  function parse(text, separator = 'auto') {
    if (typeof text !== 'string') fail('There’s nothing to read');
    if (text.length > MAX_CHARS) fail('The file is too large (at most 8 MB)');
    text = text.replace(/^﻿/, '');
    if (separator === 'auto') separator = guessSeparator(text);
    if (!SEPARATORS.includes(separator)) fail('Choose a comma, tab or semicolon as the separator');

    const rows = [];
    let row = [], cell = '', quoted = false, closed = false, line = 1, rowLine = 1;
    const endCell = () => {
      row.push(cell);
      if (row.length > MAX_COLUMNS) fail(`Line ${rowLine}: more than ${MAX_COLUMNS} columns`);
      cell = '';
      closed = false;
    };
    const endRow = () => {
      endCell();
      if (row.some(v => v.trim())) rows.push({ line: rowLine, cells: row });
      if (rows.length > MAX_ROWS) fail(`At most ${MAX_ROWS.toLocaleString('en')} rows can be imported at once`);
      row = [];
      rowLine = line;
    };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c !== '"') { cell += c; if (c === '\n') line++; }
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (c === separator) endCell();
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        line++;
        endRow();
      } else if (c === '"') {
        if (cell.length || closed) fail(`Line ${line}: a quote in the middle of a field (put the whole field in quotes, and double the quote)`);
        quoted = true;
      } else if (closed) {
        if (c !== ' ' && c !== '\t') fail(`Line ${line}: text after a closing quote`);
      } else cell += c;
      if (cell.length > MAX_FIELD) fail(`Line ${rowLine}: a field is too long`);
    }
    if (quoted) fail(`Line ${rowLine}: a quote is never closed`);
    if (cell.length || row.length || closed) endRow();
    return { separator, rows };
  }

  return { parse, guessSeparator, CsvError, SEPARATORS, MAX_ROWS };
});
