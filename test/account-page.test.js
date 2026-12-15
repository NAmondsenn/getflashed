// The sign-in pages' logic (public/account-page.js): the sign-in and waiting cards' words, the preview's numbers, which
// account may send answers saved offline, and how the waiting card checks for approval. Also what the page's source
// may no longer contain (passwords) and must now contain (the Tidal sign-in).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const AccountPage = require('../public/account-page.js');

const PUBLIC = path.join(__dirname, '..', 'public');
const appSource = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');

describe('sign-in messages', () => {
  test('only ?signin=failed says anything', () => {
    assert.equal(AccountPage.signinMessage('?signin=failed'), 'Signing in didn’t finish. Try again.');
    assert.equal(AccountPage.signinMessage('?x=1&signin=failed'), 'Signing in didn’t finish. Try again.');
    for (const search of ['?signin=cancelled', '', '?signin=<b>', '?signin=FAILED', undefined, null, 5]) {
      assert.equal(AccountPage.signinMessage(search), null, String(search));
    }
  });

  test('the sign-in card’s words and links', () => {
    assert.deepEqual(AccountPage.SIGN_IN, [
      { via: 'password', label: 'Sign in with Tidal' },
      { via: 'google', label: 'Continue with Google' },
      { via: 'signup', label: 'Create a Tidal account' },
    ]);
    assert.equal(AccountPage.SIGN_IN_LINE, 'GetFlashed uses your Tidal account.');
    assert.equal(AccountPage.PREVIEW_LABEL, 'Live preview · read only');
    assert.equal(AccountPage.WAIT_POLL_MS, 30000);
    // Google shows only when Tidal offers it.
    assert.deepEqual(AccountPage.signInChoices(false).map(s => s.via), ['password', 'signup']);
    assert.deepEqual(AccountPage.signInChoices(undefined).map(s => s.via), ['password', 'signup']);
    assert.deepEqual(AccountPage.signInChoices(true).map(s => s.via), ['password', 'google', 'signup']);
    assert.equal(AccountPage.signInHref('signup'), '/auth/start?via=signup');
  });

  test('the waiting card’s words', () => {
    assert.equal(AccountPage.waitingText('Sam'),
      'Thanks for signing up, Sam. New sign-ups require admin approval. You will be signed in automatically once your account has been approved. In the meantime, you can view the live preview.');
  });
});

describe('the preview’s numbers', () => {
  test('five tiles with the stated labels, a dot for what is missing', () => {
    const tiles = AccountPage.previewTiles({ streak: 4, totalCards: 1234, dueToday: 7, reviewsToday: 0, accuracy: 91 });
    assert.deepEqual(tiles.map(t => t.label), ['Study streak', 'Total cards', 'Due today', 'Reviews today', '7-day accuracy']);
    assert.deepEqual(tiles.map(t => t.value), ['4', '1,234', '7', '0', '91%']);
    const none = AccountPage.previewTiles({ streak: 0, totalCards: 0, dueToday: 0, reviewsToday: 0, accuracy: null });
    assert.equal(none[4].value, 'None yet', 'no answers in 7 days says so, with no stray dot');
    assert.equal(AccountPage.previewTiles({ streak: 1, accuracy: undefined })[4].value, '·');
    assert.deepEqual(AccountPage.previewTiles(null).map(t => t.value), ['·', '·', '·', '·', '·']);
  });

  test('thirty days, oldest first, named by how far back', () => {
    const days = AccountPage.previewDays({ reviewsPerDay: Array.from({ length: 30 }, (_, i) => i) });
    assert.equal(days.length, 30);
    assert.deepEqual([days[29].label, days[28].label, days[27].label, days[0].label], ['Today', 'Yesterday', '2 days ago', '29 days ago']);
    assert.equal(days[29].reviews, 29);
    assert.deepEqual(AccountPage.previewDays({}), []);
    // The chart's axis takes its words from these labels, so the oldest bar is never called "30 days ago".
    assert.equal(/30 days ago/.test(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'app.js'), 'utf8')), false);
  });
});

// A Map-backed storage with localStorage's shape.
function fakeStorage(entries = {}, { throws = false } = {}) {
  const map = new Map(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)]));
  const guard = () => { if (throws) throw new Error('storage is blocked'); };
  return {
    map,
    get length() { guard(); return map.size; },
    key(i) { guard(); return [...map.keys()][i] ?? null; },
    getItem(k) { guard(); return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { guard(); map.set(k, String(v)); },
    removeItem(k) { guard(); map.delete(k); },
  };
}
const answer = (clientId, cardId = 1) => ({ cardId, rating: 3, practice: false, clientId });
const ADMIN = { id: '3b241101-e2bb-4255-8caf-4136c566a962', username: 'nathaniel', displayName: 'Nathaniel', status: 'approved', role: 'admin' };
const SAM = { id: '9a1f5c52-5a58-4c58-9a1c-0a8d0f0f6a11', username: 'sam', displayName: 'Sam', status: 'approved', role: 'user' };

describe('answers saved offline before the switch', () => {
  const seed = () => ({
    'gf.pendingAnswers.1': [answer('a'), answer('b')],
    [`gf.pendingAnswers.${ADMIN.id}`]: [answer('b')],
    'gf.other': 'keep',
  });

  test('legacy answers go to the admin only (Review Focus 4)', () => {
    const storage = fakeStorage(seed());
    const before = new Map(storage.map);
    assert.equal(AccountPage.adoptLegacyAnswers(storage, SAM), 0);
    assert.deepEqual([...storage.map], [...before], 'another account touches nothing');
    assert.equal(AccountPage.adoptLegacyAnswers(storage, { ...SAM, role: 'user', id: 'x' }), 0);

    assert.equal(AccountPage.adoptLegacyAnswers(storage, ADMIN), 1, 'one answer moved: b is already there');
    const mine = JSON.parse(storage.getItem(`gf.pendingAnswers.${ADMIN.id}`));
    assert.deepEqual(mine.map(a => a.clientId).sort(), ['a', 'b']);
    assert.equal(storage.getItem('gf.pendingAnswers.1'), null, 'the old key is gone');
    assert.equal(storage.getItem('gf.other'), '"keep"');
    // A second call has nothing left to move.
    assert.equal(AccountPage.adoptLegacyAnswers(storage, ADMIN), 0);
  });

  test('every numbered queue is adopted, and an unreadable one is left alone', () => {
    const storage = fakeStorage({ 'gf.pendingAnswers.1': [answer('a')], 'gf.pendingAnswers.2': [answer('c')] });
    storage.map.set('gf.pendingAnswers.3', '{not json');
    assert.equal(AccountPage.adoptLegacyAnswers(storage, ADMIN), 2);
    assert.equal(JSON.parse(storage.getItem(`gf.pendingAnswers.${ADMIN.id}`)).length, 2);
    assert.equal(storage.getItem('gf.pendingAnswers.1'), null);
    assert.equal(storage.getItem('gf.pendingAnswers.2'), null);
    assert.equal(storage.getItem('gf.pendingAnswers.3'), '{not json');
  });

  test('storage that throws gives 0', () => {
    assert.equal(AccountPage.adoptLegacyAnswers(fakeStorage(seed(), { throws: true }), ADMIN), 0);
    const failing = fakeStorage(seed());
    failing.setItem = () => { throw new Error('full'); };
    assert.equal(AccountPage.adoptLegacyAnswers(failing, ADMIN), 0);
    assert.notEqual(failing.getItem('gf.pendingAnswers.1'), null, 'nothing is removed when the new queue could not be written');
  });
});

describe('which account may send saved answers', () => {
  test('only the account that queued them, and only while approved', () => {
    assert.equal(AccountPage.queueVerdict({ account: SAM }, SAM.id), 'send');
    assert.equal(AccountPage.queueVerdict({ account: ADMIN }, SAM.id), 'other-account');
    assert.equal(AccountPage.queueVerdict({ account: null }, SAM.id), 'signed-out');
    assert.equal(AccountPage.queueVerdict(null, SAM.id), 'signed-out');
    assert.equal(AccountPage.queueVerdict({ account: { ...SAM, status: 'pending' } }, SAM.id), 'not-approved');
    assert.equal(AccountPage.queueVerdict({ account: SAM }, null), 'other-account');
  });

  // load() and enqueue() start a run of their own: wait until it has finished.
  const settle = async sync => { for (let i = 0; i < 200 && (sync.busy || i < 3); i++) await new Promise(resolve => setImmediate(resolve)); };

  // The page's own queue (reviewSync in app.js), run with stand-ins for the browser.
  function queueUnderTest({ me, userId = SAM.id, queue = [answer('a'), answer('b')], post = null }) {
    const start = appSource.indexOf('const reviewSync = {');
    const end = appSource.indexOf("window.addEventListener('online'", start);
    assert.ok(start > 0 && end > start, 'reviewSync is found in app.js');
    const storage = fakeStorage({ [`gf.pendingAnswers.${userId}`]: queue });
    const log = { posts: [], toasts: [], meCalls: 0 };
    const sandbox = {
      AccountPage, localStorage: storage, log,
      api: {
        async get(url) {
          assert.equal(url, '/api/me');
          log.meCalls++;
          const reply = typeof me === 'function' ? me() : me;
          if (reply instanceof Error) throw reply;
          return reply;
        },
        async post(url, body) { log.posts.push({ url, clientId: body.clientId }); if (post) await post(url, body); return { ok: true }; },
      },
      toast: (message, options) => log.toasts.push({ message, options }),
      plural: (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`,
      updateSyncStatus() {},
      setTimeout: () => 0, clearTimeout() {},
    };
    vm.createContext(sandbox);
    const sync = vm.runInContext(`${appSource.slice(start, end)}; reviewSync`, sandbox);
    return { sync, storage, log, key: `gf.pendingAnswers.${userId}` };
  }

  test('another account is signed in: nothing is sent and the queue is kept', async () => {
    const t = queueUnderTest({ me: { account: ADMIN } });
    t.sync.load(SAM.id);
    await settle(t.sync);
    assert.equal(t.log.posts.length, 0, 'no answer was sent');
    assert.equal(t.sync.queue.length, 2);
    assert.equal(JSON.parse(t.storage.getItem(t.key)).length, 2, 'the queue is still saved for the account that made it');
    assert.ok(t.log.toasts.length >= 1);
    // A new answer joins the queue but is not sent either.
    t.sync.enqueue(answer('c'));
    await settle(t.sync);
    assert.equal(t.log.posts.length, 0);
    assert.equal(JSON.parse(t.storage.getItem(t.key)).length, 3);
  });

  test('signed out: nothing is sent and the queue is kept', async () => {
    const t = queueUnderTest({ me: { account: null } });
    t.sync.load(SAM.id);
    await settle(t.sync);
    assert.equal(t.log.posts.length, 0);
    assert.equal(JSON.parse(t.storage.getItem(t.key)).length, 2);
  });

  test('the same account: the queue is sent in order', async () => {
    const t = queueUnderTest({ me: { account: SAM } });
    t.sync.load(SAM.id);
    await settle(t.sync);
    assert.deepEqual(t.log.posts.map(p => p.clientId), ['a', 'b']);
    assert.equal(JSON.parse(t.storage.getItem(t.key)).length, 0);
    assert.ok(t.log.meCalls >= 1, 'the account was checked first');
  });

  test('a 404 while sending drops the answer only if the same account is still signed in', async () => {
    const notFound = Object.assign(new Error('Card not found'), { status: 404 });
    const missing = (url, body) => { if (body.clientId === 'a') throw notFound; };
    // Another account signed in since the check before sending: the card is merely not its own. Everything is kept.
    let calls = 0;
    const swapped = queueUnderTest({ me: () => (++calls === 1 ? { account: SAM } : { account: ADMIN }), post: missing });
    swapped.sync.load(SAM.id);
    await settle(swapped.sync);
    assert.deepEqual(swapped.log.posts.map(p => p.clientId), ['a'], 'only the first was tried');
    assert.equal(swapped.sync.queue.length, 2, 'nothing was dropped');
    assert.equal(JSON.parse(swapped.storage.getItem(swapped.key)).length, 2);
    assert.ok(swapped.log.toasts.length >= 1);

    // Signed out meanwhile: kept too.
    calls = 0;
    const out = queueUnderTest({ me: () => (++calls === 1 ? { account: SAM } : { account: null }), post: missing });
    out.sync.load(SAM.id);
    await settle(out.sync);
    assert.equal(out.sync.queue.length, 2);

    // /api/me not answering at that moment: kept, tried again later.
    calls = 0;
    const flaky = queueUnderTest({ me: () => { if (++calls === 1) return { account: SAM }; throw new Error('offline'); }, post: missing });
    flaky.sync.load(SAM.id);
    await settle(flaky.sync);
    assert.equal(flaky.sync.queue.length, 2);
    assert.ok(flaky.sync.failures > 0);

    // The same account: the answer for the missing card is dropped as before and the rest go on.
    const same = queueUnderTest({ me: { account: SAM }, post: missing });
    same.sync.load(SAM.id);
    await settle(same.sync);
    assert.deepEqual(same.log.posts.map(p => p.clientId), ['a', 'b']);
    assert.equal(same.sync.queue.length, 0);
  });

  test('/api/me not answering counts as offline: nothing is sent, the queue is kept', async () => {
    const t = queueUnderTest({ me: new Error('offline') });
    t.sync.load(SAM.id);
    await settle(t.sync);
    assert.equal(t.log.posts.length, 0);
    assert.equal(t.sync.queue.length, 2);
    assert.ok(t.sync.failures > 0, 'it will try again with the usual back-off');
  });
});

// Timers that only run when a test says so.
function fakeTimers() {
  const t = { intervals: [], timeouts: [], cleared: 0 };
  t.setInterval = (fn, ms) => { t.intervals.push({ fn, ms }); return t.intervals.length; };
  t.clearInterval = () => { t.cleared++; };
  t.setTimeout = (fn, ms) => { const item = { fn, ms, live: true }; t.timeouts.push(item); return item; };
  t.clearTimeout = item => { if (item) item.live = false; };
  return t;
}
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('the waiting card’s checks', () => {
  const pending = { account: { ...SAM, status: 'pending' }, tidalUrl: 'x' };

  test('checks every 30 seconds, and skips a tick while one is under way (no overlap)', async () => {
    const timers = fakeTimers();
    let calls = 0;
    const gates = [];
    const waiter = AccountPage.createWaiter({ accountId: SAM.id, timers, onChange() { assert.fail('still pending'); },
      check: () => { calls++; return new Promise(resolve => gates.push(resolve)); } });
    waiter.start();
    assert.equal(timers.intervals[0].ms, 30000);
    timers.intervals[0].fn();
    timers.intervals[0].fn();
    timers.intervals[0].fn();
    assert.equal(calls, 1, 'two more ticks while the first is in flight make no new check');
    gates[0](pending);
    await flush();
    timers.intervals[0].fn();
    assert.equal(calls, 2, 'the next tick checks again');
    waiter.stop();
  });

  test('a check that has not answered in 10 seconds is given up, aborted, and the next tick tries again', async () => {
    const timers = fakeTimers();
    const signals = [];
    let calls = 0;
    const waiter = AccountPage.createWaiter({ accountId: SAM.id, timers, onChange() { assert.fail('never answered'); },
      check: signal => { calls++; signals.push(signal); return new Promise(() => {}); } });
    waiter.start();
    timers.intervals[0].fn();
    assert.equal(timers.timeouts[0].ms, 10000);
    timers.intervals[0].fn();
    assert.equal(calls, 1);
    timers.timeouts[0].fn();   // 10 seconds pass
    assert.equal(signals[0].aborted, true, 'the request was aborted');
    timers.intervals[0].fn();
    assert.equal(calls, 2, 'the next tick is not blocked by the one that hung');
    waiter.stop();
  });

  test('any answer that is no longer pending is acted on: approved, declined, signed out, another account', async () => {
    for (const reply of [
      { account: { ...SAM, status: 'approved' } },
      { account: { ...SAM, status: 'declined' } },
      { account: null },
      { account: { ...ADMIN } },
    ]) {
      const timers = fakeTimers();
      const seen = [];
      const waiter = AccountPage.createWaiter({ accountId: SAM.id, timers, onChange: r => seen.push(r), check: async () => reply });
      waiter.start();
      timers.intervals[0].fn();
      await flush();
      assert.equal(seen.length, 1, JSON.stringify(reply.account?.status ?? null));
      assert.equal(waiter.running, false, 'it stops checking');
      timers.intervals[0].fn();
      await flush();
      assert.equal(seen.length, 1, 'and does not report twice');
    }
  });

  test('errors and odd answers change nothing', async () => {
    const timers = fakeTimers();
    const replies = [() => Promise.reject(new Error('503')), () => Promise.resolve(null), () => Promise.resolve({ error: 'x' }),
      () => Promise.resolve('<html>'), () => { throw new Error('sync failure'); }, () => Promise.resolve(pending)];
    let i = 0;
    const waiter = AccountPage.createWaiter({ accountId: SAM.id, timers, onChange() { assert.fail('nothing changed'); }, check: () => replies[i++]() });
    waiter.start();
    for (let n = 0; n < replies.length; n++) { timers.intervals[0].fn(); await flush(); }
    assert.equal(i, replies.length, 'every tick checked');
    assert.equal(waiter.running, true);
    waiter.stop();
  });
});

describe('the page’s start-up', () => {
  // enter() from app.js, with stand-ins for the browser.
  function enterUnderTest(search, account) {
    const start = appSource.indexOf('async function enter(me) {');
    const end = appSource.indexOf('// Reloads on any answer', start);
    assert.ok(start > 0 && end > start, 'enter is found in app.js');
    const log = { replaced: [], toasts: [], shown: 0 };
    const sandbox = {
      AccountPage, state: {}, log,
      localStorage: { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} },
      location: { search, pathname: '/', hash: '#/' },
      history: { replaceState: (a, b, url) => log.replaced.push(url) },
      loadHome: async () => {}, showPreview: () => { log.shown++; }, watchApproval() {},
      toast: (message, options) => log.toasts.push({ message, options }),
    };
    vm.createContext(sandbox);
    const enter = vm.runInContext(`${appSource.slice(start, end)}; enter`, sandbox);
    return { enter: () => enter({ account, tidalUrl: 'https://tidal.example' }), log, sandbox };
  }

  test('?signin= is removed from the address bar for everyone, and a failure is told to a signed-in person too', async () => {
    const signedIn = enterUnderTest('?signin=failed', SAM);
    await signedIn.enter();
    assert.deepEqual(signedIn.log.replaced, ['/#/'], 'the query string is gone');
    assert.deepEqual(signedIn.log.toasts.map(t => t.message), ['Signing in didn’t finish. Try again.']);

    const cancelled = enterUnderTest('?signin=cancelled', SAM);
    await cancelled.enter();
    assert.deepEqual(cancelled.log.replaced, ['/#/']);
    assert.equal(cancelled.log.toasts.length, 0, 'a person who stopped is told nothing');

    const visitor = enterUnderTest('?signin=failed', null);
    await visitor.enter();
    assert.deepEqual(visitor.log.replaced, ['/#/']);
    assert.equal(visitor.sandbox.state.signinMessage, 'Signing in didn’t finish. Try again.');
    assert.equal(visitor.log.toasts.length, 0, 'the sign-in card carries the message for a visitor');

    const plain = enterUnderTest('', SAM);
    await plain.enter();
    assert.deepEqual(plain.log.replaced, []);
  });

  test('Try again starts over when nobody is signed in, and the empty display name shows the username', () => {
    assert.ok(appSource.includes('onclick: () => (state.user ? loadHome() : boot())'));
    assert.doesNotMatch(appSource, /displayName \?\?/);
  });
});

describe('the page no longer handles passwords', () => {
  test('app.js has no password routes or fields, and has the Tidal ones', () => {
    for (const gone of ['/api/auth/', 'current-password', 'new-password', 'signupOpen', 'authMode', 'authError', 'viewAuth', 'changePassword', 'ALLOW_PRIVATE_WEBHOOKS']) {
      assert.ok(!appSource.includes(gone), `app.js still has ${gone}`);
    }
    for (const kept of ['/api/me', '/api/preview', '/api/logout', '/auth/start?via=', 'Delete my GetFlashed data', 'RESTORE', 'DELETE', 'Manage your account in Tidal']) {
      assert.ok(appSource.includes(kept), `app.js lost ${kept}`);
    }
    assert.doesNotMatch(appSource, /\/api\/account\/password/);
  });

  test('index.html loads account-page.js before app.js', () => {
    const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
    const a = html.indexOf('/account-page.js');
    const b = html.indexOf('/app.js');
    assert.ok(a > 0 && b > a, 'account-page.js comes first');
    assert.doesNotMatch(html, /<script>/);
  });

  test('.env.example lists exactly the settings the README’s table lists, each once', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    const table = readme.slice(readme.indexOf('| Variable |'), readme.indexOf('Keep `.env` private'));
    const documented = [...table.matchAll(/^\| ((?:`[A-Z0-9_]+`(?: \/ )?)+) \|/gm)].flatMap(m => [...m[1].matchAll(/`([A-Z0-9_]+)`/g)].map(x => x[1]));
    const example = fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8');
    const listed = [...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map(m => m[1]);
    assert.ok(documented.length > 15, 'the table was read');
    assert.deepEqual([...listed].sort(), [...documented].sort());
    assert.equal(new Set(listed).size, listed.length, 'no setting twice');
  });

  test('the README no longer documents the old settings', () => {
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
    // The switching-back bullet may name TIDAL_SYNC_USER: the old version reads it, and it must stay unset on the way back.
    const settings = readme.split('\n').filter(l => !l.startsWith('- **Switching back')).join('\n');
    for (const gone of ['TIDAL_SYNC_KEY', 'TIDAL_SYNC_USER', 'ALLOW_SIGNUP', 'reset-password']) assert.ok(!settings.includes(gone), `README still has ${gone}`);
    for (const kept of ['TIDAL_URL', 'TIDAL_PUBLIC_URL', 'TIDAL_APP_KEY', 'TIDAL_ADMIN_ACCOUNT_ID', 'SUMMARY_KEY', 'MEDIA_QUOTA_USER_MB', 'MIN_FREE_DISK_MB']) {
      assert.ok(readme.includes(kept), `README lost ${kept}`);
    }
  });
});
