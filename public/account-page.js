// The logic of the sign-in pages that needs no browser: what the sign-in card says, the waiting card's words, when
// answers saved offline may be sent, and how the waiting card checks for approval. app.js draws the pages. A plain
// script in the browser (global AccountPage) and a module in the tests, like csv.js.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AccountPage = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Every button is a full-page link to /auth/start?via=<via>; the page never fetches them.
  const SIGN_IN = [
    { via: 'password', label: 'Sign in with Tidal' },
    { via: 'google', label: 'Continue with Google' },
    { via: 'signup', label: 'Create a Tidal account' },
  ];
  const SIGN_IN_LINE = 'GetFlashed uses your Tidal account.';
  const PREVIEW_LABEL = 'Live preview · read only';
  const WAIT_POLL_MS = 30000;
  const WAIT_CHECK_TIMEOUT_MS = 10000;
  const SIGNIN_FAILED = 'Signing in didn’t finish. Try again.';
  const RESTORE_SIGN_IN_AGAIN = 'Sign in again to restore.';

  // The sign-in link for a button. Google is left out unless Tidal offers it (/api/auth-options).
  const signInChoices = googleOffered => SIGN_IN.filter(s => s.via !== 'google' || googleOffered === true);
  const signInHref = via => `/auth/start?via=${via}`;

  // /?signin=failed says so; /?signin=cancelled (the person chose to stop) and anything else say nothing.
  function signinMessage(search) {
    try {
      return new URLSearchParams(typeof search === 'string' ? search : '').get('signin') === 'failed' ? SIGNIN_FAILED : null;
    } catch { return null; }
  }

  // Tidal's own words for a new sign-up, with this app's name where it needs one (there is none to name here).
  const waitingText = name =>
    `Thanks for signing up, ${name}. New sign-ups require admin approval. You will be signed in automatically once your account has been approved. In the meantime, you can view the live preview.`;

  // The five numbers under the heading, in order. `p` is /api/preview's reply; a missing number shows a dot, except an
  // accuracy of null in a reply that arrived: no answers in the last 7 days, which says so.
  function previewTiles(p) {
    const n = v => (Number.isFinite(v) ? v : null);
    const show = v => (n(v) === null ? '·' : n(v).toLocaleString('en-GB'));
    const streak = n(p?.streak);
    const accuracy = n(p?.accuracy);
    return [
      { label: 'Study streak', value: show(p?.streak), sub: streak === null ? '' : streak === 1 ? 'day' : 'days', tone: 'accent' },
      { label: 'Total cards', value: show(p?.totalCards), sub: '', tone: '' },
      { label: 'Due today', value: show(p?.dueToday), sub: '', tone: n(p?.dueToday) > 0 ? 'amber' : '' },
      { label: 'Reviews today', value: show(p?.reviewsToday), sub: '', tone: '' },
      { label: '7-day accuracy', value: accuracy !== null ? `${accuracy}%` : p && p.accuracy === null ? 'None yet' : '·', sub: '', tone: '' },
    ];
  }
  // The last 30 days, oldest first. A server's idea of "today" may not be the visitor's, so the days are named by how
  // far back they are, never by date.
  function previewDays(p) {
    const list = Array.isArray(p?.reviewsPerDay) ? p.reviewsPerDay.map(v => (Number.isFinite(v) ? v : 0)) : [];
    return list.map((reviews, i) => {
      const back = list.length - 1 - i;
      return { reviews, label: back === 0 ? 'Today' : back === 1 ? 'Yesterday' : `${back} days ago` };
    });
  }

  // What to do with answers queued for `accountId`, given what /api/me says now. They are sent only to the account that
  // queued them: another account signed in on this device (in another tab, say) must never receive them. Anything else
  // keeps the queue.
  function queueVerdict(me, accountId) {
    const account = me && typeof me === 'object' ? me.account : null;
    if (!account || typeof account !== 'object') return 'signed-out';
    if (typeof accountId !== 'string' || account.id !== accountId) return 'other-account';
    return account.status === 'approved' ? 'send' : 'not-approved';
  }

  // Answers saved offline before the switch to Tidal accounts sit under gf.pendingAnswers.<number> (GetFlashed's own
  // user ids). They were the admin's, and only the admin's account takes them: appended to gf.pendingAnswers.<account id>
  // (an answer already there, by clientId, is not added twice) and the old keys removed. Anyone else gets 0 and nothing
  // is touched. Returns how many answers moved. Storage that throws gives 0.
  function adoptLegacyAnswers(storage, account) {
    try {
      if (!account || account.role !== 'admin' || typeof account.id !== 'string' || !account.id) return 0;
      const keys = [];
      if (typeof storage.key === 'function') {
        for (let i = 0; i < storage.length; i++) keys.push(storage.key(i));
      } else keys.push(...Object.keys(storage));
      const legacy = keys.filter(k => typeof k === 'string' && /^gf\.pendingAnswers\.\d+$/.test(k)).sort();
      if (!legacy.length) return 0;

      const target = `gf.pendingAnswers.${account.id}`;
      let queue = [];
      try { queue = JSON.parse(storage.getItem(target) || '[]'); } catch { queue = []; }
      if (!Array.isArray(queue)) queue = [];
      const seen = new Set(queue.map(a => a?.clientId));
      const adopted = [];
      const done = [];
      for (const key of legacy) {
        let list;
        try { list = JSON.parse(storage.getItem(key) || '[]'); } catch { continue; }   // unreadable: left where it is
        if (!Array.isArray(list)) continue;
        for (const answer of list) {
          if (answer && answer.clientId !== undefined && seen.has(answer.clientId)) continue;
          if (answer?.clientId !== undefined) seen.add(answer.clientId);
          adopted.push(answer);
        }
        done.push(key);
      }
      if (!done.length) return 0;
      // The new queue is written before the old ones go, so a failure part-way loses nothing.
      if (adopted.length) storage.setItem(target, JSON.stringify([...queue, ...adopted]));
      for (const key of done) storage.removeItem(key);
      return adopted.length;
    } catch { return 0; }
  }

  // Asks /api/me every `intervalMs` while the account waits, and calls onChange(reply) once the answer is no longer
  // "pending" for this account (approved, declined, signed out or another account). It never has two checks going: a tick
  // while one is in flight is skipped, and a check that has not answered in `timeoutMs` is given up (and aborted). A check
  // that fails or answers oddly changes nothing. `timers` is only for the tests.
  function createWaiter({ check, onChange, accountId = null, intervalMs = WAIT_POLL_MS, timeoutMs = WAIT_CHECK_TIMEOUT_MS, timers = globalThis }) {
    let handle = null;
    let inFlight = false;
    let running = false;

    const stillWaiting = reply => reply.account && reply.account.status === 'pending' && (accountId === null || reply.account.id === accountId);

    function tick() {
      if (!running || inFlight) return;
      inFlight = true;
      let settled = false;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = timers.setTimeout(() => {
        if (settled) return;
        settled = true; inFlight = false;
        try { controller?.abort(); } catch { /* nothing to abort */ }
      }, timeoutMs);
      const end = reply => {
        if (settled) return;
        settled = true; inFlight = false;
        timers.clearTimeout(timer);
        // An answer that is not a /api/me reply at all (a proxy's page, null) is treated like an error.
        if (!running || !reply || typeof reply !== 'object' || !('account' in reply)) return;
        if (stillWaiting(reply)) return;
        stop();
        onChange(reply);
      };
      let pending;
      try { pending = Promise.resolve(check(controller?.signal)); } catch { pending = Promise.reject(new Error('check failed')); }
      pending.then(end, () => end(null));
    }

    function start() {
      if (running) return;
      running = true;
      handle = timers.setInterval(tick, intervalMs);
    }
    function stop() {
      running = false;
      if (handle !== null) timers.clearInterval(handle);
      handle = null;
    }
    return { start, stop, tick, get running() { return running; }, get inFlight() { return inFlight; } };
  }

  return {
    SIGN_IN, SIGN_IN_LINE, PREVIEW_LABEL, WAIT_POLL_MS, WAIT_CHECK_TIMEOUT_MS, RESTORE_SIGN_IN_AGAIN,
    signInChoices, signInHref, signinMessage, waitingText, previewTiles, previewDays,
    queueVerdict, adoptLegacyAnswers, createWaiter,
  };
});
