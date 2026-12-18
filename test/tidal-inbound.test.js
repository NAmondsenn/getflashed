// Tidal passes cards from other study apps to a deck: POST /internal/tidal/cards, against a real server.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { tidalGuard } = require('../lib/tidal-inbound.js');
const { startServer, signedIn } = require('./helpers');

const visitor = ip => ({ 'cf-connecting-ip': ip, 'x-timezone': 'Europe/London' });

describe('POST /internal/tidal/cards', () => {
  let srv, key, me, other, deck, otherDeck;
  const post = (body, { account = me.account.id, auth = `Bearer ${key}`, headers = {} } = {}) =>
    fetch(srv.base + '/internal/tidal/cards', {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}), ...(account ? { 'x-tidal-account': account } : {}), ...headers },
    }).then(async r => ({ status: r.status, json: await r.json().catch(() => undefined) }));
  const rows = id => {
    const db = new Database(path.join(srv.dataDir, 'data.db'), { readonly: true });
    try { return db.prepare('SELECT * FROM cards WHERE deck_id = ? ORDER BY created_at, rowid').all(id); } finally { db.close(); }
  };

  before(async () => {
    srv = await startServer();
    key = srv.tidal.key;
    me = await signedIn(srv.base, visitor('198.51.100.21'));
    other = await signedIn(srv.base, visitor('198.51.100.22'));
    deck = (await me('POST', '/api/decks', { name: 'Mine' })).json;
    otherDeck = (await other('POST', '/api/decks', { name: 'Theirs' })).json;
  });
  after(() => srv.stop());

  test('a request that came through the tunnel is refused, even with the right key', async () => {
    const r = await post({ deckId: deck.id, cards: [{ front: 'a', back: 'b' }] }, { headers: { 'cf-connecting-ip': '203.0.113.9' } });
    assert.equal(r.status, 403);
    assert.equal(rows(deck.id).length, 0);
  });

  test('a wrong or missing key is 401', async () => {
    const body = { deckId: deck.id, cards: [{ front: 'a', back: 'b' }] };
    assert.equal((await post(body, { auth: 'Bearer ' + 'z'.repeat(40) })).status, 401);
    assert.equal((await post(body, { auth: null })).status, 401);
    assert.equal((await post(body, { auth: key })).status, 401);
    assert.equal(rows(deck.id).length, 0);
  });

  test('no key configured is 503 (the guard on its own, since the server will not start without one)', () => {
    const reply = {}; let nexted = false;
    const res = { status(n) { reply.status = n; return this; }, json(b) { reply.body = b; } };
    const req = { get: h => ({ authorization: 'Bearer anything' })[h] };
    tidalGuard(() => '')(req, res, () => { nexted = true; });
    assert.equal(reply.status, 503);
    assert.equal(nexted, false);
  });

  test('an unknown or missing account is 404', async () => {
    const body = { deckId: deck.id, cards: [{ front: 'a', back: 'b' }] };
    assert.equal((await post(body, { account: '11111111-1111-4111-8111-111111111111' })).status, 404);
    assert.equal((await post(body, { account: null })).status, 404);
  });

  test('someone else\'s deck, a missing deck and a deleted deck are 404', async () => {
    const cards = [{ front: 'a', back: 'b' }];
    assert.equal((await post({ deckId: otherDeck.id, cards })).status, 404);
    assert.equal((await post({ deckId: 'nope', cards })).status, 404);
    const gone = (await me('POST', '/api/decks', { name: 'Gone' })).json;
    assert.equal((await me('DELETE', `/api/decks/${gone.id}`)).status, 200);
    assert.equal((await post({ deckId: gone.id, cards })).status, 404);
    assert.equal(rows(otherDeck.id).length, 0);
  });

  test('card counts and lengths are checked', async () => {
    const card = { front: 'a', back: 'b' };
    assert.equal((await post({ deckId: deck.id, cards: Array(51).fill(card) })).status, 400);
    assert.equal((await post({ deckId: deck.id, cards: [] })).status, 400);
    assert.equal((await post({ deckId: deck.id })).status, 400);
    assert.equal((await post({ deckId: deck.id, cards: [{ front: 'x'.repeat(1001), back: 'b' }] })).status, 400);
    assert.equal((await post({ deckId: deck.id, cards: [{ front: 'a', back: 'x'.repeat(4001) }] })).status, 400);
    assert.equal((await post({ deckId: deck.id, cards: [card, { front: '', back: 'b' }] })).status, 400);
    assert.equal(rows(deck.id).length, 0, 'a refused call adds nothing');
    assert.equal((await post({ deckId: deck.id, cards: [{ front: 'x'.repeat(1000), back: 'y'.repeat(4000) }] })).status, 201);
  });

  test('the happy path makes basic cards just as the page does', async () => {
    const before = rows(deck.id).length;
    const r = await post({ deckId: deck.id, cards: [{ front: '  What is ATP?  ', back: 'The cell\'s energy currency <b>x</b>' }, { front: 'Two', back: 'Second' }] });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json, { added: 2 });
    const page = (await me('POST', `/api/decks/${deck.id}/cards/bulk`, { cards: [{ front: 'What is ATP?', back: 'The cell\'s energy currency <b>x</b>' }] })).json;
    assert.equal(page.notes, 1);
    const all = rows(deck.id).slice(before);
    assert.equal(all.length, 3);
    const [a, b, pageMade] = all;
    assert.equal(a.front, 'What is ATP?');
    assert.equal(b.back, 'Second');
    const shape = c => { const { id, note_id, created_at, ...rest } = c; return rest; };
    assert.deepEqual(shape(a), shape(pageMade), 'same template, ord, tags and scheduling defaults as a page-made card');
    assert.equal(a.template, 'basic');
    assert.notEqual(a.note_id, b.note_id);
    const listed = (await me('GET', `/api/decks/${deck.id}/cards`)).json;
    assert.ok(JSON.stringify(listed).includes('What is ATP?'));
  });

  test('the route needs no cookies or same-origin headers, and the page API is unaffected', async () => {
    const r = await post({ deckId: deck.id, cards: [{ front: 'p', back: 'q' }] }, { headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
    assert.equal(r.status, 201);
    assert.equal((await fetch(srv.base + '/api/decks', { headers: { authorization: `Bearer ${key}`, 'x-tidal-account': me.account.id } })).status, 401);
  });
});
