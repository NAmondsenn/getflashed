// Reads Anki packages (.apkg, .colpkg) into plain objects for the server to import.
//
// A package is a zip holding the collection (an SQLite database) and its media files.
// Recent Anki versions write collection.anki21b, compressed with zstd, list the media in a
// protobuf message and compress each media file with zstd too; older ones write
// collection.anki21 or collection.anki2 with a JSON media list. Both are read. Newer
// collections (schema 18) keep decks and note types in tables of their own; older ones keep
// them as JSON in the col table.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');
const { readZip } = require('./zip.js');
const { fields, first } = require('./protobuf.js');

const LIMITS = { collectionBytes: 512 * 1024 * 1024, mediaBytes: 5 * 1024 * 1024, notes: 50000 };

class AnkiError extends Error {}
const fail = message => { throw new AnkiError(message); };

const isZstd = buf => buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd;
function unzstd(buf, maxBytes) {
  if (typeof zlib.zstdDecompressSync !== 'function') fail('This Anki file is compressed with zstd, which needs Node.js 22.15 or newer on the server.');
  try { return zlib.zstdDecompressSync(buf, { maxOutputLength: maxBytes }); }
  catch { fail('Part of the Anki file could not be unpacked (it may be damaged or too large).'); }
}
const maybeUnzstd = (buf, maxBytes) => isZstd(buf) ? unzstd(buf, maxBytes) : buf;

// Media file name → name of the zip entry holding it.
function mediaIndex(zip) {
  if (!zip.has('media')) return new Map();
  const raw = maybeUnzstd(zip.read('media', 64 * 1024 * 1024), 64 * 1024 * 1024);
  const text = raw.toString('utf8');
  if (/^\s*\{/.test(text)) {
    let list;
    try { list = JSON.parse(text); } catch { fail('The Anki file’s media list is damaged.'); }
    return new Map(Object.entries(list).map(([entry, name]) => [String(name), entry]));
  }
  // MediaEntries { repeated MediaEntry entries = 1 }; MediaEntry { string name = 1; ...;
  // uint32 legacy_zip_filename = 255 }. Each file is stored under its index.
  const out = new Map();
  fields(raw).filter(f => f.field === 1 && f.wire === 2).forEach((f, i) => {
    const entry = fields(f.value);
    const name = first(entry, 1);
    if (Buffer.isBuffer(name)) out.set(name.toString('utf8'), String(first(entry, 255) ?? i));
  });
  return out;
}

const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));

function readCollection(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    db.pragma('trusted_schema = OFF');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
    if (!['col', 'notes', 'cards'].every(t => tables.has(t))) fail('This isn’t an Anki collection.');
    const col = db.prepare('SELECT * FROM col LIMIT 1').get() ?? {};
    let decks, models;
    if (tables.has('notetypes') && tables.has('decks')) {
      // Schema 18: deck names separate their levels with \x1f; a filtered deck's kind has field 2.
      decks = db.prepare('SELECT id, name, kind FROM decks').all().map(d => ({
        id: d.id, path: String(d.name).split('\x1f'), filtered: Buffer.isBuffer(d.kind) && fields(d.kind).some(f => f.field === 2),
      }));
      const templateCounts = new Map(tables.has('templates')
        ? db.prepare('SELECT ntid, COUNT(*) AS n FROM templates GROUP BY ntid').all().map(r => [r.ntid, r.n]) : []);
      models = new Map(db.prepare('SELECT id, config FROM notetypes').all().map(m => [m.id, {
        cloze: Buffer.isBuffer(m.config) && first(fields(m.config), 1) === 1,   // NotetypeConfig.kind: 1 = cloze
        templates: templateCounts.get(m.id) ?? 1,
      }]));
    } else {
      let deckJson, modelJson;
      try { deckJson = JSON.parse(col.decks || '{}'); modelJson = JSON.parse(col.models || '{}'); }
      catch { fail('The Anki collection’s decks or note types are damaged.'); }
      decks = Object.values(deckJson).map(d => ({ id: Number(d.id), path: String(d.name ?? '').split('::'), filtered: !!d.dyn }));
      models = new Map(Object.values(modelJson).map(m => [Number(m.id), { cloze: m.type === 1, templates: Array.isArray(m.tmpls) ? m.tmpls.length : 1 }]));
    }
    const noteCount = db.prepare('SELECT COUNT(*) AS n FROM notes').get().n;
    if (noteCount > LIMITS.notes) fail(`This Anki file has ${noteCount.toLocaleString('en')} notes; at most ${LIMITS.notes.toLocaleString('en')} can be imported at once.`);
    const notes = db.prepare('SELECT id, mid, tags, flds FROM notes ORDER BY id').all()
      .map(n => ({ id: n.id, modelId: n.mid, tags: String(n.tags ?? ''), fields: String(n.flds ?? '').split('\x1f') }));
    const cardCols = columns(db, 'cards');
    const cards = db.prepare(`SELECT id, nid, did, ord, type, queue, due, ivl, factor, reps, lapses,
        ${cardCols.has('odid') ? 'odid' : '0 AS odid'}, ${cardCols.has('odue') ? 'odue' : '0 AS odue'}, ${cardCols.has('data') ? 'data' : "'' AS data"}
      FROM cards ORDER BY nid, ord`).all();
    const revlog = tables.has('revlog')
      ? db.prepare('SELECT id, cid, ease, ivl, lastIvl, time, type FROM revlog ORDER BY id').all() : [];
    return { createdAt: Number(col.crt ?? 0) * 1000, decks, models, notes, cards, revlog };
  } catch (e) {
    if (e instanceof AnkiError) throw e;
    fail('The Anki collection could not be read (it may be damaged).');
  } finally {
    db.close();
  }
}

// Everything in an Anki package. `media(name)` returns a referenced file's bytes, or null if
// it's missing or larger than images may be.
function readPackage(buf) {
  let zip;
  try { zip = readZip(buf, { maxTotalBytes: 2 * LIMITS.collectionBytes }); }
  catch { fail('That isn’t an Anki package (.apkg or .colpkg), or it’s damaged.'); }
  const name = ['collection.anki21b', 'collection.anki21', 'collection.anki2'].find(n => zip.has(n));
  if (!name) fail('That zip file doesn’t contain an Anki collection.');
  const db = maybeUnzstd(zip.read(name, LIMITS.collectionBytes), LIMITS.collectionBytes);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'getflashed-anki-'));
  let collection;
  try {
    const file = path.join(dir, 'collection.sqlite');
    fs.writeFileSync(file, db);
    collection = readCollection(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const index = mediaIndex(zip);
  const media = filename => {
    const entry = index.get(filename);
    if (!entry || !zip.has(entry) || zip.size(entry) > LIMITS.mediaBytes * 2) return null;
    try {
      const data = maybeUnzstd(zip.read(entry, LIMITS.mediaBytes * 2), LIMITS.mediaBytes + 1);
      return data.length <= LIMITS.mediaBytes ? data : null;
    } catch { return null; }
  };
  return { ...collection, media, mediaNames: [...index.keys()] };
}

module.exports = { readPackage, AnkiError, LIMITS };
