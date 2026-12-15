// What a visitor who isn't signed in may see: the admin's study numbers (GET /api/preview) and whether Tidal offers
// Google (GET /api/auth-options). Numbers and dates only: nothing that names or contains a deck, card, subject, exam or
// picture may reach them. Each test has a server of its own, because the preview is kept for 60 seconds.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, client, signedIn } = require('./helpers');

const TZ = 'Europe/London';
let ipCounter = 0;
const visitor = () => ({ 'cf-connecting-ip': `192.0.2.${++ipCounter}`, 'x-timezone': TZ });
const answer = (c, cardId, rating = 3) => c('POST', `/api/cards/${cardId}/review`, { rating, clientId: crypto.randomBytes(12).toString('hex') });
const later = () => Date.now() + 30 * 24 * 3600 * 1000;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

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
// Every number or date a visitor is given: only numbers (or null) may be in the reply.
function onlyNumbers(json) {
  for (const [key, value] of Object.entries(json)) {
    const list = Array.isArray(value) ? value : [value];
    for (const v of list) assert.ok(v === null || (typeof v === 'number' && Number.isFinite(v)), `${key} holds something that is not a number`);
  }
}

describe('GET /api/preview', () => {
  test('visitors get the admin’s numbers and nothing else', () => withServer({}, async srv => {
    const admin = await adminOf(srv);
    // Everything that could hold a name, a word or a picture, each with a string no real number can contain.
    const parent = (await admin('POST', '/api/decks', { name: 'Zqxdeck', description: 'Zqxdescription' })).json;
    await admin('POST', '/api/decks', { name: 'Zqxsub', parentId: parent.id });
    const exam = (await admin('POST', '/api/exams', { name: 'Zqxexam', location: 'Zqxhall', notes: 'Zqxexamnotes', examAt: later() })).json;
    await admin('POST', '/api/exams', { name: 'Zqxwork', kind: 'coursework', examAt: later(), notes: 'Zqxworknotes' });
    const card = (await admin('POST', `/api/decks/${parent.id}/cards`, { front: 'Zqxfront', back: 'Zqxback', tags: ['zqxtag'] })).json;
    const picture = await fetch(srv.base + '/api/media', { method: 'POST', body: PNG,
      headers: { 'content-type': 'image/png', cookie: admin.cookie(), 'cf-connecting-ip': '192.0.2.250' } });
    assert.equal(picture.status, 200);
    const pictureUrl = (await picture.json()).url;
    assert.ok(pictureUrl, 'the picture was stored');
    assert.equal((await answer(admin, card.id)).status, 200);

    const c = client(srv.base, visitor());
    const r = await c('GET', '/api/preview');
    assert.equal(r.status, 200);
    assert.equal(Object.keys(r.json).sort().join(), 'accuracy,dueToday,reviewsPerDay,reviewsToday,streak,totalCards');
    assert.equal(r.json.totalCards, 1);
    assert.equal(r.json.reviewsToday, 1);
    assert.equal(r.json.reviewsPerDay.length, 30);
    assert.equal(r.json.reviewsPerDay[29], 1);
    assert.equal(r.json.reviewsPerDay.slice(0, 29).reduce((a, b) => a + b, 0), 0);
    assert.equal(r.json.streak, 1);
    assert.ok(r.json.accuracy === null || (r.json.accuracy >= 0 && r.json.accuracy <= 100));
    onlyNumbers(r.json);
    // Nothing planted, and no trace of where a picture lives, is in the reply (body or headers).
    const everything = r.text + JSON.stringify([...r.headers]);
    assert.doesNotMatch(everything, /zqx/i);
    for (const planted of ['Deck', 'exam', exam.id, parent.id, card.id, pictureUrl, '/api/media', 'Front', 'Back']) {
      assert.ok(!everything.includes(planted), `the reply holds something planted (${planted.length} characters)`);
    }
    assert.equal(r.headers.get('cache-control'), 'public, max-age=60');
    assert.equal(r.setCookie, null);
  }));

  test('another account’s study never shows', () => withServer({}, async srv => {
    const admin = await adminOf(srv);
    await study(admin, { cards: 1 });
    const user = await userOf(srv);
    await study(user, { cards: 3 });
    const r = await client(srv.base, visitor())('GET', '/api/preview');
    assert.equal(r.json.totalCards, 1);
    assert.equal(r.json.reviewsToday, 1, 'only the admin’s one answer');
    assert.equal(r.json.reviewsPerDay[29], 1);
    assert.equal(r.json.streak, 1);
    assert.equal(r.json.dueToday, 0);
  }));

  test('a stranger with no admin row yet changes nothing', () => withServer({}, async srv => {
    const user = await userOf(srv);
    await study(user, { cards: 3 });
    const r = await client(srv.base, visitor())('GET', '/api/preview');
    assert.equal(r.status, 200);
    assert.equal(r.json.totalCards, 0);
    assert.equal(r.json.reviewsToday, 0);
  }));

  test('kept for 60 seconds', () => withServer({}, async srv => {
    const admin = await adminOf(srv);
    const { made } = await study(admin, { cards: 2, answered: 1 });
    const c = client(srv.base, visitor());
    const first = await c('GET', '/api/preview');
    assert.equal(first.json.reviewsToday, 1);
    assert.equal((await answer(admin, made[1].id)).status, 200);
    await admin('POST', `/api/decks/${made[1].deckId}/cards`, { front: 'More', back: 'More' });
    const again = await c('GET', '/api/preview');
    assert.equal(again.json.reviewsToday, 1);
    assert.equal(again.json.totalCards, 2);
    // Signed in, the admin's own numbers are live.
    assert.equal((await admin('GET', '/api/stats')).json.reviewsToday, 2);
  }));

  test('zeros before the admin’s first sign-in', () => withServer({}, async srv => {
    const r = await client(srv.base, visitor())('GET', '/api/preview');
    assert.equal(r.status, 200);
    assert.equal(r.json.totalCards, 0);
    assert.equal(r.json.dueToday, 0);
    assert.equal(r.json.reviewsToday, 0);
    assert.equal(r.json.streak, 0);
    assert.equal(r.json.accuracy, null);
    assert.equal(r.json.reviewsPerDay.length, 30);
    assert.ok(r.json.reviewsPerDay.every(n => n === 0));
    assert.equal(r.headers.get('cache-control'), 'public, max-age=60');
  }));

  test('dueToday and the rest follow the admin\u2019s saved time zone, as the home page does', () => withServer({}, async srv => {
    const admin = await adminOf(srv);
    await study(admin, { cards: 3, answered: 2 });
    // Saving a reminder time saves the browser's time zone with it.
    const NZ = { 'x-timezone': 'Pacific/Auckland' };
    assert.equal((await admin('PUT', '/api/settings/reminders', { time: '08:00' }, NZ)).status, 200);
    const home = (await admin('GET', '/api/stats', undefined, NZ)).json;
    const r = await client(srv.base, visitor())('GET', '/api/preview');
    assert.equal(r.status, 200);
    assert.equal(r.json.totalCards, home.totalCards);
    assert.equal(r.json.dueToday, home.dueNow);
    assert.equal(r.json.reviewsToday, home.reviewsToday);
    assert.equal(r.json.streak, home.streak);
    assert.equal(r.json.accuracy, home.accuracy);
    // Whatever the stranger's browser says about its own time zone makes no difference to the numbers.
    assert.equal(r.json.reviewsPerDay[29], home.reviewsToday);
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
  test('both reach both routes, and a visitor needs no session', () => withServer({}, async srv => {
    srv.tidal.google = true;
    const pending = await signedIn(srv.base, visitor(), srv.tidal.addAccount({ status: 'pending' }));
    assert.equal((await pending('GET', '/api/decks')).status, 403, 'the account really is waiting');
    const nobody = client(srv.base, visitor());
    for (const [who, c] of [['a visitor', nobody], ['a waiting account', pending]]) {
      const preview = await c('GET', '/api/preview');
      assert.equal(preview.status, 200, who);
      assert.equal(Object.keys(preview.json).sort().join(), 'accuracy,dueToday,reviewsPerDay,reviewsToday,streak,totalCards', who);
      const options = await c('GET', '/api/auth-options');
      assert.equal(options.status, 200, who);
      assert.deepEqual(options.json, { google: true }, who);
    }
    // A visitor with a cookie from the password days is no worse off.
    const stale = client(srv.base, visitor());
    stale.set('gf.sid', 's%3Anot-a-real-session.x');
    assert.equal((await stale('GET', '/api/preview')).status, 200);
    assert.equal((await stale('GET', '/api/auth-options')).status, 200);
  }));
});
