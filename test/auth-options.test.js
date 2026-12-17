// What a visitor who isn't signed in may ask the server: whether Tidal offers Google (GET /api/auth-options) and nothing
// of the admin's. The numbers-only /api/preview is gone (the page shows a demo of its own instead). Each test has a server
// of its own, because the auth options are kept for 5 minutes.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, client, signedIn } = require('./helpers');

const TZ = 'Europe/London';
let ipCounter = 0;
const visitor = () => ({ 'cf-connecting-ip': `192.0.2.${++ipCounter}`, 'x-timezone': TZ });
const answer = (c, cardId, rating = 3) => c('POST', `/api/cards/${cardId}/review`, { rating, clientId: crypto.randomBytes(12).toString('hex') });

// Runs `body` with a fresh server; the server is always stopped.
async function withServer(env, body) {
  const srv = await startServer(env);
  try { return await body(srv); } finally { await srv.stop(); }
}
// The admin, signed in; and a stranger, signed in.
const adminOf = srv => signedIn(srv.base, visitor(), srv.tidal.admin);
const userOf = srv => signedIn(srv.base, visitor());
// Cards (all in one deck) made and the first `answered` of them answered.
async function study(c, { cards, answered = cards, deckName = 'Deck' }) {
  const deck = (await c('POST', '/api/decks', { name: deckName })).json;
  const made = [];
  for (let i = 0; i < cards; i++) made.push((await c('POST', `/api/decks/${deck.id}/cards`, { front: `Front ${i}`, back: `Back ${i}` })).json);
  for (const card of made.slice(0, answered)) assert.equal((await answer(c, card.id)).status, 200);
  return { deck, made };
}
describe('the old preview', () => {
  test('/api/preview is gone: 404 for a visitor, a waiting account and the admin', () => withServer({}, async srv => {
    const admin = await adminOf(srv);
    await study(admin, { cards: 2, answered: 1 });
    const pending = await signedIn(srv.base, visitor(), srv.tidal.addAccount({ status: 'pending' }));
    for (const [who, c] of [['a visitor', client(srv.base, visitor())], ['the admin', admin], ['a waiting account', pending]]) {
      for (const method of ['GET', 'HEAD']) {
        const r = await c(method, '/api/preview');
        assert.ok(r.status === 404 || (who === 'a waiting account' && r.status === 403), `${who} ${method}: ${r.status}`);
        assert.doesNotMatch(r.text, /reviewsPerDay|totalCards/, who);
      }
    }
    assert.equal((await client(srv.base, visitor())('GET', '/api/preview')).status, 404);
  }));

  test('/api/stats is unchanged', () => withServer({}, async srv => {
    const user = await userOf(srv);
    await study(user, { cards: 3, answered: 2 });
    const r = await user('GET', '/api/stats');
    assert.equal(r.status, 200);
    assert.equal(Object.keys(r.json).sort().join(),
      'accuracy,dueNow,learningNow,newCards,newToday,reviewsToday,sparkline,streak,totalCards,totalReviews');
    assert.equal(r.json.sparkline.length, 14);
    assert.equal(r.json.totalCards, 3);
    assert.equal(r.json.reviewsToday, 2);
    assert.equal(r.json.totalReviews, 2);
    assert.equal(r.json.sparkline[13], 2);
    assert.equal(r.json.streak, 1);
    assert.equal((await client(srv.base, visitor())('GET', '/api/stats')).status, 401);
  }));
});

describe('GET /api/auth-options', () => {
  test('passes on Tidal’s answer, asked without the app key', () => withServer({}, async srv => {
    srv.tidal.google = true;
    const c = client(srv.base, visitor());
    const r = await c('GET', '/api/auth-options');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { google: true });
    assert.equal(r.setCookie, null);
    assert.equal(srv.tidal.optionCalls.length, 1);
    const sent = srv.tidal.optionCalls[0];
    assert.equal(sent.method, 'GET');
    assert.equal(sent.headers.authorization, undefined, 'the public route is asked without the key');
    assert.equal(sent.headers['x-tidal-grant'], undefined);
  }));

  test('a good answer is kept 5 minutes, so a crowd is one call', () => withServer({}, async srv => {
    srv.tidal.google = true;
    const crowd = await Promise.all(Array.from({ length: 6 }, () => client(srv.base, visitor())('GET', '/api/auth-options')));
    assert.ok(crowd.every(r => r.json.google === true));
    assert.equal(srv.tidal.optionCalls.length, 1);
    srv.tidal.google = false;   // Tidal changed its mind; the page hears of it when the answer runs out
    assert.deepEqual((await client(srv.base, visitor())('GET', '/api/auth-options')).json, { google: true });
    assert.equal(srv.tidal.optionCalls.length, 1);
  }));

  test('Tidal down gives false, and that is kept only briefly', () => withServer({}, async srv => {
    srv.tidal.google = true;
    srv.tidal.down = true;
    const c = client(srv.base, visitor());
    assert.deepEqual((await c('GET', '/api/auth-options')).json, { google: false });
    assert.equal(srv.tidal.optionCalls.length, 1);
    srv.tidal.down = false;
    // Inside the 30 seconds nobody asks Tidal again.
    assert.deepEqual((await c('GET', '/api/auth-options')).json, { google: false });
    assert.equal(srv.tidal.optionCalls.length, 1);
  }));

  test('an address nobody answers at gives false', async () => {
    const srv = await startServer({ TIDAL_URL: 'http://127.0.0.1:9' });
    try {
      const r = await client(srv.base, visitor())('GET', '/api/auth-options');
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { google: false });
    } finally { await srv.stop(); }
  });

  test('an odd answer from Tidal gives false', () => withServer({}, async srv => {
    srv.tidal.google = 'yes';
    assert.deepEqual((await client(srv.base, visitor())('GET', '/api/auth-options')).json, { google: false });
  }));
});

describe('visitors and waiting accounts', () => {
  test('both reach the sign-in options, and a visitor needs no session', () => withServer({}, async srv => {
    srv.tidal.google = true;
    const pending = await signedIn(srv.base, visitor(), srv.tidal.addAccount({ status: 'pending' }));
    assert.equal((await pending('GET', '/api/decks')).status, 403, 'the account really is waiting');
    const nobody = client(srv.base, visitor());
    for (const [who, c] of [['a visitor', nobody], ['a waiting account', pending]]) {
      const options = await c('GET', '/api/auth-options');
      assert.equal(options.status, 200, who);
      assert.deepEqual(options.json, { google: true }, who);
    }
    // A visitor with a cookie from the password days is no worse off.
    const stale = client(srv.base, visitor());
    stale.set('gf.sid', 's%3Anot-a-real-session.x');
    assert.equal((await stale('GET', '/api/auth-options')).status, 200);
  }));
});
