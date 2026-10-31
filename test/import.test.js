// Importing and exporting: CSV/TSV parsing, Anki packages, and full account backups.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');
const S = require('../public/scheduler.js');
const Csv = require('../public/csv.js');
const { startServer, signedIn, tempDir } = require('./helpers');

const TZ = 'Europe/London';
const DAY = S.DAY;
let ipCounter = 0;
const visitor = () => ({ 'cf-connecting-ip': `192.0.2.${++ipCounter}`, 'x-timezone': TZ });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('CSV and TSV', () => {
  test('quoted fields keep separators, quotes and line breaks', () => {
    const { separator, rows } = Csv.parse('﻿front,back,tags\n"a, b","say ""hi""",x y\n\n"two\nlines",c,\r\n');
    assert.equal(separator, ',');
    assert.deepEqual(rows.map(r => r.cells), [['front', 'back', 'tags'], ['a, b', 'say "hi"', 'x y'], ['two\nlines', 'c', '']]);
    assert.deepEqual(rows.map(r => r.line), [1, 2, 4]);
  });

  test('the separator is guessed from the first line', () => {
    assert.equal(Csv.parse('a\tb, c\nd\te').separator, '\t');
    assert.equal(Csv.parse('a;b;c\n1,5;2;3').separator, ';');
    assert.equal(Csv.parse('just one column').separator, ',');
    assert.deepEqual(Csv.parse('a,b', '\t').rows[0].cells, ['a,b']);
  });

  test('malformed text says which line is wrong', () => {
    assert.throws(() => Csv.parse('ok,fine\n"never closed,x'), /Line 2: a quote is never closed/);
    assert.throws(() => Csv.parse('a,b"c'), /Line 1: a quote in the middle/);
    assert.throws(() => Csv.parse('"a"b,c'), /Line 1: text after a closing quote/);
    assert.throws(() => Csv.parse('a', '|'), /separator/);
  });
});

// ── Anki packages, built by hand ──────────────────────────────────────────────
// A zip archive of { name: Buffer }, deflating everything except media.
function zip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const deflate = !/^\d+$/.test(name);
    const body = deflate ? zlib.deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(deflate ? 8 : 0, 8); header.writeUInt32LE(zlib.crc32(data), 14);
    header.writeUInt32LE(body.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10); central.writeUInt32LE(zlib.crc32(data), 16);
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(header, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}
// Protocol Buffers, just enough to write Anki's messages.
const varint = n => { const out = []; do { out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0)); n = Math.floor(n / 128); } while (n); return Buffer.from(out); };
const pbBytes = (field, buf) => Buffer.concat([varint(field * 8 + 2), varint(buf.length), buf]);
const pbInt = (field, n) => Buffer.concat([varint(field * 8), varint(n)]);

const now = Date.now();
const crt = Math.floor((now - 100 * DAY) / 1000);   // the collection was created 100 days ago
const NOTE = id => now - 50 * DAY + id;             // note ids are creation times

// The same notes and cards in both formats: a basic note with a review history, a reversed
// note with a picture (one card new, one suspended in a filtered deck), a cloze note in
// learning, a note with a sound, and one with an empty back (not importable).
function fillCollection(db, deckIds) {
  const note = db.prepare('INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data) VALUES (?, ?, ?, 0, 0, ?, ?, 0, 0, 0, \'\')');
  note.run(NOTE(1), 'g1', 1001, ' verbs Spanish ', 'hablar\x1fto speak');
  note.run(NOTE(2), 'g2', 1002, '', 'perro\x1fdog <img src="dog&amp;cat.png">');
  note.run(NOTE(3), 'g3', 1003, '', '{{c1::Madrid}} is the capital of {{c2::Spain::country}}\x1fIn the middle');
  note.run(NOTE(4), 'g4', 1001, '', '[sound:comer.mp3]comer\x1fto eat');
  note.run(NOTE(5), 'g5', 1001, '', 'no back\x1f');
  const card = db.prepare(`INSERT INTO cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data)
    VALUES (@id, @nid, @did, @ord, 0, 0, @type, @queue, @due, @ivl, @factor, @reps, @lapses, 0, @odue, @odid, 0, @data)`);
  const base = { type: 0, queue: 0, due: 1, ivl: 0, factor: 0, reps: 0, lapses: 0, odue: 0, odid: 0, data: '' };
  card.run({ ...base, id: 11, nid: NOTE(1), did: deckIds.verbs, ord: 0, type: 2, queue: 2, due: 105, ivl: 10, factor: 2500, reps: 3, lapses: 1, data: '{"s":12.5,"d":5.5}' });
  card.run({ ...base, id: 21, nid: NOTE(2), did: deckIds.spanish, ord: 0 });
  card.run({ ...base, id: 22, nid: NOTE(2), did: deckIds.filtered, odid: deckIds.spanish, ord: 1, type: 2, queue: -1, due: -100000, odue: 102, ivl: 5, factor: 2300, reps: 2 });
  card.run({ ...base, id: 31, nid: NOTE(3), did: deckIds.spanish, ord: 0, type: 1, queue: 1, due: Math.floor(now / 1000) + 600, reps: 1 });
  card.run({ ...base, id: 32, nid: NOTE(3), did: deckIds.spanish, ord: 1 });
  card.run({ ...base, id: 41, nid: NOTE(4), did: deckIds.default, ord: 0 });
  card.run({ ...base, id: 51, nid: NOTE(5), did: deckIds.default, ord: 0 });
  const rev = db.prepare('INSERT INTO revlog (id, cid, usn, ease, ivl, lastIvl, factor, time, type) VALUES (?, ?, 0, ?, ?, ?, 2500, ?, ?)');
  rev.run(now - 30 * DAY, 11, 3, -600, 0, 8000, 0);    // first answer, learning
  rev.run(now - 20 * DAY, 11, 3, 4, -600, 6000, 1);
  rev.run(now - 10 * DAY, 11, 1, 10, 4, 120000, 1);    // forgotten; the time is capped at a minute
  rev.run(now - 9 * DAY, 11, 0, 10, 10, 0, 4);         // a manual reschedule: not an answer
}

const LEGACY_SCHEMA = `
  CREATE TABLE col (id integer primary key, crt integer not null, mod integer, scm integer, ver integer, dty integer, usn integer, ls integer,
    conf text, models text, decks text, dconf text, tags text);
  CREATE TABLE notes (id integer primary key, guid text, mid integer, mod integer, usn integer, tags text, flds text, sfld integer, csum integer, flags integer, data text);
  CREATE TABLE cards (id integer primary key, nid integer, did integer, ord integer, mod integer, usn integer, type integer, queue integer, due integer,
    ivl integer, factor integer, reps integer, lapses integer, left integer, odue integer, odid integer, flags integer, data text);
  CREATE TABLE revlog (id integer primary key, cid integer, usn integer, ease integer, ivl integer, lastIvl integer, factor integer, time integer, type integer);`;

// An .apkg as written by Anki before 2.1.50: collection.anki2 and a JSON media list.
function legacyPackage() {
  const file = path.join(tempDir(), 'collection.anki2');
  const db = new Database(file);
  db.exec(LEGACY_SCHEMA);
  const decks = { 1: { id: 1, name: 'Default', dyn: 0 }, 2001: { id: 2001, name: 'Spanish::Verbs', dyn: 0 },
    2002: { id: 2002, name: 'Spanish', dyn: 0 }, 3000: { id: 3000, name: 'Cram', dyn: 1 } };
  const models = { 1001: { id: 1001, type: 0, tmpls: [{}] }, 1002: { id: 1002, type: 0, tmpls: [{}, {}] }, 1003: { id: 1003, type: 1, tmpls: [{}] } };
  db.prepare("INSERT INTO col VALUES (1, ?, 0, 0, 11, 0, 0, 0, '{}', ?, ?, '{}', '{}')").run(crt, JSON.stringify(models), JSON.stringify(decks));
  fillCollection(db, { default: 1, verbs: 2001, spanish: 2002, filtered: 3000 });
  db.close();
  return zip({
    'collection.anki2': fs.readFileSync(file),
    media: Buffer.from(JSON.stringify({ 0: 'dog&cat.png', 1: 'comer.mp3' })),
    0: PNG, 1: Buffer.from('ID3 not a picture'),
  });
}

// An .apkg as written by current Anki: zstd-compressed collection.anki21b (schema 18, with
// decks and note types in tables), a protobuf media list, and zstd-compressed media files.
function modernPackage() {
  const file = path.join(tempDir(), 'collection.anki21b');
  const db = new Database(file);
  db.exec(LEGACY_SCHEMA);
  db.exec(`CREATE TABLE notetypes (id integer primary key, name text, mtime_secs integer, usn integer, config blob);
    CREATE TABLE templates (ntid integer, ord integer, name text, mtime_secs integer, usn integer, config blob, primary key (ntid, ord));
    CREATE TABLE decks (id integer primary key, name text, mtime_secs integer, usn integer, common blob, kind blob);`);
  db.prepare("INSERT INTO col VALUES (1, ?, 0, 0, 18, 0, 0, 0, '', '', '', '', '')").run(crt);
  const notetype = db.prepare('INSERT INTO notetypes VALUES (?, ?, 0, 0, ?)');
  notetype.run(1001, 'Basic', Buffer.alloc(0));
  notetype.run(1002, 'Basic (and reversed card)', Buffer.alloc(0));
  notetype.run(1003, 'Cloze', pbInt(1, 1));   // NotetypeConfig.kind = CLOZE
  const template = db.prepare('INSERT INTO templates VALUES (?, ?, ?, 0, 0, ?)');
  for (const [ntid, ord] of [[1001, 0], [1002, 0], [1002, 1], [1003, 0]]) template.run(ntid, ord, `Card ${ord + 1}`, Buffer.alloc(0));
  const deck = db.prepare('INSERT INTO decks VALUES (?, ?, 0, 0, ?, ?)');
  const normal = pbBytes(1, Buffer.alloc(0)), filtered = pbBytes(2, Buffer.alloc(0));
  deck.run(1, 'Default', Buffer.alloc(0), normal);
  deck.run(2001, 'Spanish\x1fVerbs', Buffer.alloc(0), normal);
  deck.run(2002, 'Spanish', Buffer.alloc(0), normal);
  deck.run(3000, 'Cram', Buffer.alloc(0), filtered);
  fillCollection(db, { default: 1, verbs: 2001, spanish: 2002, filtered: 3000 });
  db.close();
  const entry = name => pbBytes(1, Buffer.concat([pbBytes(1, Buffer.from(name)), pbInt(2, 10)]));
  return zip({
    'collection.anki2': Buffer.from('an old-format stub that says "please update Anki"'),
    'collection.anki21b': zlib.zstdCompressSync(fs.readFileSync(file)),
    media: zlib.zstdCompressSync(Buffer.concat([entry('dog&cat.png'), entry('comer.mp3')])),
    0: zlib.zstdCompressSync(PNG), 1: zlib.zstdCompressSync(Buffer.from('ID3 not a picture')),
  });
}

async function importAnki(c, base, bytes, query = '') {
  const r = await fetch(`${base}/api/import/anki${query}`, { method: 'POST', body: bytes,
    headers: { 'content-type': 'application/octet-stream', cookie: c.cookie(), 'x-timezone': TZ, 'cf-connecting-ip': '192.0.2.200' } });
  return { status: r.status, json: await r.json() };
}

describe('Anki import', () => {
  let srv;
  before(async () => { srv = await startServer({ ALLOW_SIGNUP: 'true' }); });
  after(() => srv.stop());

  for (const [format, build] of [['older .apkg (collection.anki2)', legacyPackage], ['current .apkg (zstd collection.anki21b)', modernPackage]]) {
    test(`${format}: decks, notes, pictures and Anki's scheduling`, async () => {
      const c = await signedIn(srv.base, visitor());
      const r = await importAnki(c, srv.base, build(), '?keepScheduling=1');
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual({ ...r.json, rootDeckIds: r.json.rootDeckIds.length },
        { decks: 3, notes: 4, cards: 6, reviews: 3, images: 1, skippedNotes: 1, skippedCards: 1, missingImages: 0, rootDeckIds: 2 });

      const decks = (await c('GET', '/api/decks')).json;
      const byName = Object.fromEntries(decks.map(d => [d.name, d]));
      assert.equal(byName.Verbs.parentId, byName.Spanish.id);
      assert.equal(byName.Default.parentId, null);
      assert.equal(byName.Cram, undefined);   // filtered decks aren't decks of their own

      const cards = [...(await c('GET', `/api/decks/${byName.Spanish.id}/cards?subdecks=1`)).json,
        ...(await c('GET', `/api/decks/${byName.Default.id}/cards`)).json];
      const find = (front, ord = 0) => cards.find(x => x.front.startsWith(front) && x.ord === ord);
      const hablar = find('hablar');
      assert.equal(hablar.deckId, byName.Verbs.id);
      assert.deepEqual([hablar.state, hablar.interval, hablar.reviews, hablar.lapses, hablar.stability, hablar.difficulty], ['review', 10, 3, 1, 12.5, 5.5]);
      assert.equal(hablar.due, S.studyDayStart(crt * 1000 + 105 * DAY, TZ));
      assert.equal(hablar.lastReview, now - 10 * DAY);
      assert.deepEqual(hablar.tags, ['verbs', 'Spanish']);

      const reverse = find('perro', 1);
      assert.deepEqual([reverse.template, reverse.deckId, reverse.suspended, reverse.state, reverse.interval], ['reverse', byName.Spanish.id, true, 'review', 5]);
      assert.equal(find('perro', 0).state, 'new');
      const src = reverse.back.match(/src="(\/media\/[0-9a-f]+)"/)[1];
      const image = await fetch(srv.base + src, { headers: { cookie: c.cookie() } });
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);

      const madrid = find('{{c1::Madrid}}');
      assert.deepEqual([madrid.template, madrid.state, madrid.due, madrid.back], ['cloze', 'learning', (Math.floor(now / 1000) + 600) * 1000, 'In the middle']);
      assert.equal(find('{{c1::Madrid}}', 1).state, 'new');
      assert.equal(find('comer').front, 'comer');   // the sound is dropped

      const stats = (await c('GET', '/api/stats/detail')).json;
      assert.equal(stats.activity.reduce((n, a) => n + a.reviews, 0), 3);
    });
  }

  test('without the scheduling every card starts new, and the import can go inside a deck', async () => {
    const c = await signedIn(srv.base, visitor());
    const home = (await c('POST', '/api/decks', { name: 'From Anki' })).json;
    const r = await importAnki(c, srv.base, modernPackage(), `?parentId=${home.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.reviews, 0);
    const cards = (await c('GET', `/api/decks/${home.id}/cards?subdecks=1`)).json;
    assert.equal(cards.length, 6);
    assert.ok(cards.every(x => x.state === 'new' && !x.suspended));
    const decks = (await c('GET', '/api/decks')).json;
    assert.deepEqual(decks.filter(d => d.parentId === home.id).map(d => d.name).sort(), ['Default', 'Spanish']);
  });

  test('anything else is refused, and nothing is left behind', async () => {
    const c = await signedIn(srv.base, visitor());
    for (const bytes of [Buffer.from('not a zip at all'), zip({ 'readme.txt': Buffer.from('hello') }), zip({ 'collection.anki2': Buffer.from('not sqlite') })]) {
      const r = await importAnki(c, srv.base, bytes);
      assert.equal(r.status, 400, JSON.stringify(r.json));
    }
    assert.deepEqual((await c('GET', '/api/decks')).json, []);
  });
});

describe('full account backups', () => {
  let srv;
  before(async () => { srv = await startServer({ ALLOW_SIGNUP: 'true' }); });
  after(() => srv.stop());

  test('a backup restores everything into another account, replacing what was there', async () => {
    const a = await signedIn(srv.base, visitor());
    const exam = (await a('POST', '/api/exams', { name: 'Finals', examAt: now + 20 * DAY })).json;
    const top = (await a('POST', '/api/decks', { name: 'Chemistry', examId: exam.id })).json;
    const sub = (await a('POST', '/api/decks', { name: 'Acids', parentId: top.id })).json;
    const upload = await fetch(srv.base + '/api/media', { method: 'POST', body: PNG, headers: { 'content-type': 'image/png', cookie: a.cookie() } });
    const image = await upload.json();
    await a('POST', `/api/decks/${sub.id}/notes`, { template: 'cloze', front: `{{c1::HCl}} is {{c2::hydrochloric}} acid ![](${image.url})`, tags: 'acids' });
    const rev = (await a('POST', `/api/decks/${top.id}/notes`, { template: 'reverse', front: 'pH 7', back: 'neutral' })).json;
    await a('POST', `/api/cards/${rev.cards[0].id}/review`, { rating: 4, clientId: crypto.randomBytes(12).toString('hex') });
    await a('POST', '/api/cards/suspend', { ids: [rev.cards[1].id], suspended: true });
    await a('PUT', '/api/settings', { newPerDay: 7, desiredRetention: 0.85 });

    const exported = await fetch(srv.base + '/api/account/export', { headers: { cookie: a.cookie() } });
    assert.match(exported.headers.get('content-disposition'), /attachment; filename="getflashed-backup-/);
    const backup = await exported.json();
    assert.deepEqual([backup.format, backup.decks.length, backup.cards.length, backup.reviews.length, backup.media.length, backup.exams.length],
      ['getflashed-backup', 2, 4, 1, 1, 1]);

    const b = await signedIn(srv.base, visitor());
    await b('POST', '/api/decks', { name: 'Old stuff' });
    assert.equal((await b('POST', '/api/account/restore', { password: 'wrong-password', backup })).status, 400);
    assert.equal((await b('GET', '/api/decks')).json[0].name, 'Old stuff');
    const restored = await b('POST', '/api/account/restore', { password: b.creds.password, backup });
    assert.equal(restored.status, 200, restored.text);
    assert.deepEqual(restored.json, { exams: 1, decks: 2, cards: 4, reviews: 1, images: 1 });

    const decks = (await b('GET', '/api/decks')).json;
    const byName = Object.fromEntries(decks.map(d => [d.name, d]));
    assert.deepEqual(Object.keys(byName).sort(), ['Acids', 'Chemistry']);
    assert.equal(byName.Acids.parentId, byName.Chemistry.id);
    assert.ok(byName.Chemistry.examId && byName.Chemistry.examId !== exam.id);   // new ids throughout
    const cards = (await b('GET', `/api/decks/${byName.Chemistry.id}/cards?subdecks=1`)).json;
    const pH = cards.filter(x => x.front === 'pH 7').sort((x, y) => x.ord - y.ord);
    assert.deepEqual(pH.map(x => [x.state, x.suspended]), [['review', false], ['new', true]]);
    assert.equal(pH[0].noteId, pH[1].noteId);
    const cloze = cards.find(x => x.template === 'cloze');
    assert.deepEqual(cloze.tags, ['acids']);
    const url = cloze.front.match(/\/media\/[0-9a-f]+/)[0];
    assert.notEqual(url, image.url);
    assert.equal((await fetch(srv.base + url, { headers: { cookie: b.cookie() } })).status, 200);
    const settings = (await b('GET', '/api/settings')).json;
    assert.deepEqual([settings.newPerDay, settings.desiredRetention], [7, 0.85]);
    assert.equal((await b('GET', '/api/stats')).json.totalReviews, 1);
    // The original account is untouched.
    assert.equal((await a('GET', '/api/decks')).json.length, 2);
    assert.ok(fs.readdirSync(path.join(srv.dataDir, 'backups')).some(f => f.startsWith('pre-restore-')));
  });

  test('a damaged backup is refused and changes nothing', async () => {
    const c = await signedIn(srv.base, visitor());
    await c('POST', '/api/decks', { name: 'Keep me' });
    const good = (await (await fetch(srv.base + '/api/account/export', { headers: { cookie: c.cookie() } })).json());
    const broken = [
      { ...good, format: 'something-else' },
      { ...good, cards: [{ id: 'x', deckId: 'missing', template: 'basic', front: 'a', back: 'b' }] },
      { ...good, decks: [{ id: 'p', parentId: 'q', name: 'P' }, { id: 'q', parentId: 'p', name: 'Q' }] },
      { ...good, media: [{ id: 'm', data: Buffer.from('<svg/>').toString('base64') }] },
      { ...good, reviews: [{ cardId: null, rating: 9, kind: 'review', ts: 1 }] },
      { ...good, cards: [null] },
    ];
    for (const backup of broken) {
      const r = await c('POST', '/api/account/restore', { password: c.creds.password, backup });
      assert.equal(r.status, 400, r.text);
      assert.match(r.json.error, /can’t be restored/);
    }
    assert.deepEqual((await c('GET', '/api/decks')).json.map(d => d.name), ['Keep me']);
  });
});
