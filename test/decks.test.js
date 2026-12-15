// Sub-decks and images, against a real server.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const http = require('node:http');
const Database = require('better-sqlite3');
const S = require('../public/scheduler.js');
const { startServer, client, signIn, signedIn, startFakeTidal, tempDir } = require('./helpers');

const TZ = 'Europe/London';
let ipCounter = 0;
const visitor = () => ({ 'cf-connecting-ip': `198.51.100.${++ipCounter}`, 'x-timezone': TZ });
const answer = (c, cardId, rating) => c('POST', `/api/cards/${cardId}/review`, { rating, clientId: crypto.randomBytes(12).toString('hex') });

// A 1×1 PNG, and variations of it (same header, different bytes).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const png = n => Buffer.concat([PNG, Buffer.from(String(n))]);

// Uploads raw bytes as an image.
async function upload(c, bytes, type = 'image/png') {
  const r = await fetch(c.base + '/api/media', { method: 'POST', body: bytes,
    headers: { 'content-type': type, cookie: c.cookie(), 'cf-connecting-ip': '198.51.100.250' } });
  return { status: r.status, json: await r.json() };
}
const fetchImage = (c, url) => fetch(c.base + url, { headers: c.cookie() ? { cookie: c.cookie() } : {} });

describe('sub-decks', () => {
  let srv;
  before(async () => { srv = await startServer(); });
  after(() => srv.stop());

  async function tree(c) {
    const top = (await c('POST', '/api/decks', { name: 'Biology' })).json;
    const mid = (await c('POST', '/api/decks', { name: 'Cells', parentId: top.id })).json;
    const leaf = (await c('POST', '/api/decks', { name: 'Organelles', parentId: mid.id })).json;
    for (const [deck, n] of [[top, 1], [mid, 2], [leaf, 3]]) {
      await c('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: Array.from({ length: n }, (_, i) => ({ front: `${deck.name} ${i}`, back: 'x' })) });
    }
    return { top, mid, leaf };
  }

  test('studying a deck includes the decks inside it', async () => {
    const c = await signedIn(srv.base, visitor());
    const { top, mid, leaf } = await tree(c);
    assert.equal(mid.parentId, top.id);
    const decks = (await c('GET', '/api/decks')).json;
    assert.deepEqual(Object.fromEntries(decks.map(d => [d.name, [d.parentId, d.cardCount]])),
      { Biology: [null, 1], Cells: [top.id, 2], Organelles: [mid.id, 3] });
    assert.equal((await c('GET', `/api/decks/${top.id}/study`)).json.cards.length, 6);
    assert.equal((await c('GET', `/api/decks/${mid.id}/study`)).json.cards.length, 5);
    assert.equal((await c('GET', `/api/decks/${leaf.id}/study`)).json.cards.length, 3);
    assert.equal((await c('GET', `/api/decks/${top.id}/cards?subdecks=1`)).json.length, 6);
    assert.equal((await c('GET', `/api/decks/${top.id}/cards`)).json.length, 1);
  });

  test('decks can be moved, but never inside themselves or someone else\'s deck', async () => {
    const c = await signedIn(srv.base, visitor());
    const { top, mid, leaf } = await tree(c);
    const move = (deck, parentId) => c('PUT', `/api/decks/${deck.id}`, { name: deck.name, description: '', parentId });
    assert.equal((await move(top, leaf.id)).status, 400);
    assert.equal((await move(top, top.id)).status, 400);
    const other = await signedIn(srv.base, visitor());
    const theirs = (await other('POST', '/api/decks', { name: 'Theirs' })).json;
    assert.equal((await move(leaf, theirs.id)).status, 404);
    assert.equal((await c('POST', '/api/decks', { name: 'Sneaky', parentId: theirs.id })).status, 404);

    assert.equal((await move(leaf, null)).status, 200);   // to the top level
    assert.equal((await c('GET', '/api/decks')).json.find(d => d.id === leaf.id).parentId, null);
    // Leaving parentId out keeps the deck where it is.
    await c('PUT', `/api/decks/${mid.id}`, { name: 'Cells!', description: '' });
    assert.equal((await c('GET', '/api/decks')).json.find(d => d.id === mid.id).parentId, top.id);
  });

  test('each deck can set the languages its fronts and backs are read aloud in', async () => {
    const c = await signedIn(srv.base, visitor());
    const deck = (await c('POST', '/api/decks', { name: 'French', speechFront: 'fr-FR' })).json;
    assert.deepEqual([deck.speechFront, deck.speechBack], ['fr-FR', '']);
    assert.equal((await c('POST', '/api/decks', { name: 'Bad', speechFront: 'French please' })).status, 400);
    await c('PUT', `/api/decks/${deck.id}`, { name: 'French', description: '', speechBack: 'en-GB' });
    let d = (await c('GET', '/api/decks')).json.find(x => x.id === deck.id);
    assert.deepEqual([d.speechFront, d.speechBack], ['fr-FR', 'en-GB']);
    await c('PUT', `/api/decks/${deck.id}`, { name: 'French', description: '', speechFront: '' });
    d = (await c('GET', '/api/decks')).json.find(x => x.id === deck.id);
    assert.deepEqual([d.speechFront, d.speechBack], ['', 'en-GB']);
  });

  test('deleting a deck deletes the decks inside it', async () => {
    const c = await signedIn(srv.base, visitor());
    const { top, mid, leaf } = await tree(c);
    assert.equal((await c('DELETE', `/api/decks/${top.id}`)).status, 200);
    assert.deepEqual((await c('GET', '/api/decks')).json, []);
    const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cards WHERE deck_id IN (?, ?, ?)').get(top.id, mid.id, leaf.id).n, 0);
    db.close();
  });

  test('sub-decks study for their parent\'s exam unless they have their own', async () => {
    const c = await signedIn(srv.base, visitor());
    const { top, mid, leaf } = await tree(c);
    const exam = (await c('POST', '/api/exams', { name: 'Finals', examAt: S.addStudyDays(Date.now(), 3, TZ) + 6 * S.HOUR })).json;
    await c('PUT', `/api/decks/${top.id}`, { name: 'Biology', description: '', examId: exam.id });
    const decks = (await c('GET', '/api/decks')).json;
    const byId = Object.fromEntries(decks.map(d => [d.id, d]));
    assert.deepEqual([byId[leaf.id].examId, byId[leaf.id].effectiveExamId, byId[leaf.id].examPace.examId], [null, exam.id, exam.id]);

    // Reviews in the sub-deck are brought forward to the day before the exam.
    const card = (await c('GET', `/api/decks/${leaf.id}/cards`)).json[0];
    const after = (await answer(c, card.id, 4)).json.card;
    assert.equal(after.state, 'review');
    assert.ok(after.due <= S.addStudyDays(exam.examAt, -1, TZ), new Date(after.due).toISOString());
    assert.ok((await c('GET', `/api/exams/${exam.id}/prep`)).json.cards.some(x => x.id === card.id));

    // A sub-deck's own exam wins.
    const own = (await c('POST', '/api/exams', { name: 'Quiz', examAt: Date.now() + 20 * S.DAY })).json;
    await c('PUT', `/api/decks/${mid.id}`, { name: 'Cells', description: '', examId: own.id });
    const again = Object.fromEntries((await c('GET', '/api/decks')).json.map(d => [d.id, d.effectiveExamId]));
    assert.deepEqual([again[top.id], again[mid.id], again[leaf.id]], [exam.id, own.id, own.id]);
  });
});

describe('images', () => {
  let srv;
  before(async () => { srv = await startServer({ MEDIA_QUOTA_USER_MB: '0.002' }); });   // about 2 kB each for accounts that aren't the admin
  after(() => srv.stop());
  const account = async () => Object.assign(await signedIn(srv.base, visitor()), { base: srv.base });

  test('images are checked by their contents and served only to their owner', async () => {
    const c = await account();
    const up = await upload(c, PNG, 'application/octet-stream');   // the type comes from the bytes
    assert.equal(up.status, 200, JSON.stringify(up.json));
    assert.equal(up.json.mime, 'image/png');
    assert.match(up.json.url, /^\/media\/[0-9a-f]+$/);
    const got = await fetchImage(c, up.json.url);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.match(got.headers.get('cache-control'), /private/);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);

    // The same picture twice is stored once.
    assert.equal((await upload(c, PNG)).json.id, up.json.id);

    const other = await account();
    assert.equal((await fetchImage(other, up.json.url)).status, 404);
    assert.equal((await fetch(srv.base + up.json.url)).status, 401);

    for (const bytes of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), Buffer.from('just text')]) {
      const r = await upload(c, bytes, 'image/png');
      assert.equal(r.status, 415);
      assert.match(r.json.error, /PNG, JPEG, GIF and WebP/);
    }
    for (const bytes of [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), Buffer.from('GIF89a......'), Buffer.from('RIFF\0\0\0\0WEBPVP8 ')]) {
      assert.equal((await upload(c, bytes)).status, 200);
    }
  });

  test('size limits: 5 MB an image, and a quota for each account', async () => {
    const c = await account();
    const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
    assert.equal((await upload(c, big)).status, 413);
    // The test server allows about 2 kB per account.
    assert.equal((await upload(c, Buffer.concat([PNG, Buffer.alloc(1500)]))).status, 200);
    const over = await upload(c, Buffer.concat([PNG, Buffer.alloc(1000)]));
    assert.equal(over.status, 413);
    assert.match(over.json.error, /already use/);
  });

  test('the admin’s quota is MEDIA_QUOTA_MB', async () => {
    const own = await startServer({ MEDIA_QUOTA_MB: '0.004', MEDIA_QUOTA_USER_MB: '0.002' });   // about 4 kB for the admin, 2 kB for the rest
    try {
      const three = Buffer.concat([PNG, Buffer.alloc(3000)]);
      const user = Object.assign(await signedIn(own.base, visitor()), { base: own.base });
      const admin = Object.assign(await signedIn(own.base, visitor(), own.tidal.admin), { base: own.base });
      assert.equal((await upload(user, three)).status, 413);
      assert.equal((await upload(admin, three)).status, 200);
      assert.equal((await upload(admin, Buffer.concat([PNG, Buffer.alloc(2000)]))).status, 413);   // 3 kB and 2 kB together are over 4 kB
    } finally { await own.stop(); }
  });

  test('default quotas are 25 MB and 200 MB', async () => {
    const own = await startServer();
    try {
      const user = await signedIn(own.base, visitor());
      const admin = await signedIn(own.base, visitor(), own.tidal.admin);
      assert.equal((await user('GET', '/api/settings')).json.imageQuotaMb, 25);
      assert.equal((await admin('GET', '/api/settings')).json.imageQuotaMb, 200);
    } finally { await own.stop(); }
  });

  test('low disk stops new pictures for everyone but the admin', async () => {
    const own = await startServer({ MIN_FREE_DISK_MB: '1000000000' });   // more than any disk has free
    try {
      const user = Object.assign(await signedIn(own.base, visitor()), { base: own.base });
      const admin = Object.assign(await signedIn(own.base, visitor(), own.tidal.admin), { base: own.base });
      const refused = await upload(user, png(1));
      assert.equal(refused.status, 507);
      assert.match(refused.json.error, /short of space/);
      assert.equal((await upload(admin, png(1))).status, 200);
      assert.equal((await upload(admin, png(2))).status, 200);
      const db = new Database(path.join(own.dataDir, 'data.db'), { readonly: true });
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media WHERE user_id != ?').get(db.prepare('SELECT id FROM users WHERE tidal_account_id = ?').get(own.tidal.admin.id).id).n, 0);
      db.close();
    } finally { await own.stop(); }
  });

  test('a picture the account already has still answers when the disk is low', async () => {
    const tidal = await startFakeTidal();   // kept across the restart, so the same account signs in again
    const dir = tempDir();
    try {
      const first = await startServer({}, dir, { tidal });
      const account = tidal.addAccount();
      let id;
      try {
        const c = Object.assign(await signedIn(first.base, visitor(), account), { base: first.base });
        id = (await upload(c, png(7))).json.id;
      } finally { await first.stop(); }
      const low = await startServer({ MIN_FREE_DISK_MB: '1000000000' }, dir, { tidal });
      try {
        const c = Object.assign(await signedIn(low.base, visitor(), account), { base: low.base });
        const same = await upload(c, png(7));
        assert.equal(same.status, 200);
        assert.equal(same.json.id, id);
        assert.equal((await upload(c, png(8))).status, 507);
      } finally { await low.stop(); }
    } finally { await tidal.close(); }
  });

  test('a restore over the account’s quota is refused', async () => {
    const own = await startServer({ MEDIA_QUOTA_USER_MB: '0.002' });
    try {
      const c = await signedIn(own.base, visitor());
      await c('POST', '/api/decks', { name: 'Keep me' });
      const backup = (await c('GET', '/api/account/export')).json;
      backup.media = [{ id: 'aaaaaaaaaaaaaaaa', data: Buffer.concat([PNG, Buffer.alloc(3000)]).toString('base64'), createdAt: 1 }];
      const r = await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(r.status, 400);
      assert.match(r.json.error, /2 kB|0\.002 MB/);
      assert.equal((await c('GET', '/api/decks')).json.length, 1);
      // Under the quota it goes through.
      backup.media = [{ id: 'aaaaaaaaaaaaaaaa', data: png(1).toString('base64'), createdAt: 1 }];
      assert.equal((await c('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 200);
    } finally { await own.stop(); }
  });

  test('a restore that would add pictures on a nearly full disk is refused for an account that isn’t the admin', async () => {
    const own = await startServer({ MIN_FREE_DISK_MB: '1000000000' });
    try {
      const user = await signedIn(own.base, visitor());
      const admin = await signedIn(own.base, visitor(), own.tidal.admin);
      for (const c of [user, admin]) await c('POST', '/api/decks', { name: 'Keep me' });
      const backup = (await user('GET', '/api/account/export')).json;
      backup.media = [{ id: 'aaaaaaaaaaaaaaaa', data: png(1).toString('base64'), createdAt: 1 }];
      const refused = await user('POST', '/api/account/restore', { confirm: 'RESTORE', backup });
      assert.equal(refused.status, 507);
      assert.equal((await user('GET', '/api/decks')).json.length, 1);
      assert.equal((await admin('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 200);
      // Without pictures to add, a user can still restore.
      delete backup.media;
      assert.equal((await user('POST', '/api/account/restore', { confirm: 'RESTORE', backup })).status, 200);
    } finally { await own.stop(); }
  });

  test('the restore body limit follows the account: over it is a 413, refused before it is parsed', async () => {
    // A user's limit is their picture quota plus 100 MB (here 100 MB); the admin's is MEDIA_QUOTA_MB plus 100 MB (380 MB).
    const own = await startServer({ MEDIA_QUOTA_USER_MB: '0' });
    try {
      const user = await signedIn(own.base, visitor());
      const admin = await signedIn(own.base, visitor(), own.tidal.admin);
      const url = new URL(own.base);
      const head = '{"confirm":"RESTORE","backup":"', tail = '"}';
      const chunk = Buffer.alloc(1024 * 1024, 'a');
      // Streams a JSON body of `mb` megabytes (valid JSON, so only its size can make it fail early).
      const send = (c, mb) => new Promise((resolve, reject) => {
        const total = Buffer.byteLength(head) + mb * chunk.length + Buffer.byteLength(tail);
        const req = http.request({ host: url.hostname, port: url.port, method: 'POST', path: '/api/account/restore',
          headers: { 'content-type': 'application/json', 'content-length': total, cookie: c.cookie(), origin: own.base, 'cf-connecting-ip': '198.51.100.251' } });
        req.on('response', res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject);
        let i = 0;
        const pump = () => {
          if (i === 0) { i++; if (!req.write(head)) return req.once('drain', pump); }
          while (i <= mb) { i++; if (!req.write(chunk)) return req.once('drain', pump); }
          req.end(tail);
        };
        pump();
      });
      assert.equal(await send(user, 101), 413);   // a 400 here would mean it was read and parsed
      assert.equal(await send(admin, 101), 400);  // within the admin's limit: read, parsed, and refused as not a backup
    } finally { await own.stop(); }
  });

  test('the large restore limit is only for an approved account that signed in in the last 10 minutes', async () => {
    const own = await startServer({ MEDIA_QUOTA_USER_MB: '2' });
    try {
      const url = new URL(own.base);
      const send = (c, bytes) => new Promise((resolve, reject) => {
        const body = Buffer.from('{"confirm":"RESTORE","backup":"' + 'a'.repeat(bytes) + '"}');
        const req = http.request({ host: url.hostname, port: url.port, method: 'POST', path: '/api/account/restore',
          headers: { 'content-type': 'application/json', 'content-length': body.length, cookie: c.cookie(), origin: own.base, 'cf-connecting-ip': '198.51.100.250' } });
        req.on('response', res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject);
        req.end(body);
      });
      const w = client(own.base, visitor());
      await signIn(w, own.base, own.tidal.addAccount({ status: 'pending' }));
      assert.equal(await send(w, 200 * 1024), 413, 'a waiting account is held to 100 kB');

      const old = await signedIn(own.base, visitor());
      const sid = decodeURIComponent(old.cookies()['gf.sid']).slice(2).split('.')[0];
      const db = new Database(path.join(own.dataDir, 'data.db'));
      db.prepare("UPDATE auth_sessions SET data = json_set(data, '$.signedInAt', ?) WHERE sid = ?").run(Date.now() - 11 * 60 * 1000, sid);
      db.close();
      assert.equal(await send(old, 200 * 1024), 413, 'an old sign-in is held to 100 kB');

      const fresh = await signedIn(own.base, visitor());
      assert.equal(await send(fresh, 200 * 1024), 400, 'a fresh approved account is read (and refused as not a backup)');
    } finally { await own.stop(); }
  });

  test('images no card uses are deleted after a day', async () => {
    const dir = srv.dataDir;
    const c = await account();
    const deck = (await c('POST', '/api/decks', { name: 'Pictures' })).json;
    const used = (await upload(c, png(1))).json;
    const unused = (await upload(c, png(2))).json;
    const recent = (await upload(c, png(3))).json;
    await c('POST', `/api/decks/${deck.id}/cards`, { front: `What is this? ![](${used.url})`, back: 'A pixel' });
    const db = new Database(path.join(dir, 'data.db'));
    db.prepare('UPDATE media SET created_at = created_at - ? WHERE id IN (?, ?)').run(2 * S.DAY, used.id, unused.id);
    db.close();

    await srv.stop();   // the clean-up runs when the server starts, and then daily
    srv = await startServer({ MEDIA_QUOTA_USER_MB: '0.002' }, dir);
    const check = new Database(path.join(dir, 'data.db'), { readonly: true });
    const left = check.prepare('SELECT id FROM media WHERE id IN (?, ?, ?)').all(used.id, unused.id, recent.id).map(r => r.id).sort();
    check.close();
    assert.deepEqual(left, [used.id, recent.id].sort());
  });
});
