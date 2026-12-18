'use strict';
// GetFlashed's side of the server-to-server contract with Tidal (section 13.3 of the accounts design). Every request
// carries the app's key; per-account ones carry the account's grant as well. Nothing here is ever logged with a body,
// a code, a verifier or a grant in it: errors say what went wrong, not what was sent.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUSES = ['pending', 'approved', 'declined'];
const ROLES = ['admin', 'user'];
const ENDED = ['revoked', 'declined', 'deleted'];

/** Whether `a` is an account as Tidal's contract describes it. Anything else is refused, never stored or used. */
function isAccount(a) {
  return Boolean(a) && typeof a === 'object' && !Array.isArray(a)
    && typeof a.id === 'string' && UUID.test(a.id)
    && typeof a.username === 'string' && a.username.length >= 1 && a.username.length <= 64
    && typeof a.displayName === 'string' && a.displayName.length <= 100
    && STATUSES.includes(a.status) && ROLES.includes(a.role);
}

/**
 * The one rule for ending an account's sessions: Tidal's explicit 403 `grant_ended` with a reason of revoked, declined or
 * deleted. A 401 unknown_grant, a 5xx, `pending` or anything else is not an ending, and returns null.
 */
function endedReason(status, body) {
  if (status !== 403 || !body || typeof body !== 'object') return null;
  return body.error === 'grant_ended' && ENDED.includes(body.reason) ? body.reason : null;
}

/**
 * @param {{ url: string, key: string, timeoutMs?: number, aiTimeoutMs?: number }} options  `url` is Tidal over the server link.
 */
function createTidalClient({ url, key, timeoutMs = 8000, aiTimeoutMs = 95000 }) {
  const base = String(url).replace(/\/+$/, '');

  // One request: { status, body } (body is null when the reply isn't JSON). Throws when Tidal can't be reached or doesn't answer in time.
  // `key: false` is for Tidal's public routes: the app's key is not sent where it isn't needed.
  async function request(method, path, { grant, body, key: sendKey = true, timeoutMs: limit = timeoutMs } = {}) {
    const headers = sendKey ? { Authorization: `Bearer ${key}` } : {};
    if (grant !== undefined) headers['X-Tidal-Grant'] = grant;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res, text;
    try {
      res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(limit), redirect: 'error' });
      text = await res.text();
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError';
      throw Object.assign(new Error(timedOut ? 'Tidal did not answer in time' : 'Tidal could not be reached'), { code: timedOut ? 'tidal_timeout' : 'tidal_unreachable' });
    }
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: parsed };
  }

  return {
    /** Swaps a one-time code for { account, grant }. null only when Tidal says invalid_code; anything else unexpected throws. */
    async token(code, codeVerifier) {
      const r = await request('POST', '/internal/connect/token', { body: { code, codeVerifier } });
      if (r.status === 400 && r.body?.error === 'invalid_code') return null;
      if (r.status !== 200) throw new Error(`Tidal answered ${r.status}`);
      if (!r.body || typeof r.body !== 'object' || !r.body.account || typeof r.body.account !== 'object' || typeof r.body.grant !== 'string') {
        throw new Error('Tidal sent a reply that is not usable');
      }
      return { account: r.body.account, grant: r.body.grant };
    },

    /** The account as Tidal sees it now: { account }, { ended: reason } for an explicit ending, or { error } for anything else (nothing changes then). */
    async account(grant) {
      let r;
      try {
        r = await request('GET', '/internal/account', { grant });
      } catch (err) {
        return { error: err.message };
      }
      if (r.status === 200) return isAccount(r.body?.account) ? { account: r.body.account } : { error: 'Tidal sent an account that is not usable' };
      const ended = endedReason(r.status, r.body);
      return ended ? { ended } : { error: `Tidal answered ${r.status}` };
    },

    /** Any other per-account call: `path` is the whole path after the address (such as /internal/timer). Throws when Tidal can't be reached. */
    call(grant, method, path, body) {
      return request(method, path, { grant, body });
    },

    /**
     * Tidal's AI call for an account: { status, body }. Tidal gives the provider up to 90 seconds, so this waits 95 (under the 100 a
     * Cloudflare tunnel allows). Throws when Tidal can't be reached or doesn't answer in time. Only a reply's status and body are
     * kept; the account's AI key never comes this way.
     */
    ai(grant, body) {
      return request('POST', '/internal/ai', { grant, body, timeoutMs: aiTimeoutMs });
    },

    /** Whether Tidal offers Google: { status, body }. Public (no key), and asked for a visitor's page, so it gives up sooner. Throws when Tidal can't be reached. */
    authOptions() {
      return request('GET', '/api/auth-options', { key: false, timeoutMs: Math.min(timeoutMs, 3000) });
    },

    /** The accounts Tidal has deleted lately. Throws unless the reply is exactly { accounts: [{ id, deletedAt }] }. */
    async deletedAccounts() {
      const r = await request('GET', '/internal/deleted-accounts');
      if (r.status !== 200) throw new Error(`Tidal answered ${r.status}`);
      const list = r.body?.accounts;
      const ok = r.body && typeof r.body === 'object' && Object.keys(r.body).length === 1 && Array.isArray(list)
        && list.every(a => a && typeof a === 'object' && Object.keys(a).length === 2 && typeof a.id === 'string' && UUID.test(a.id)
          && Number.isFinite(a.deletedAt) && a.deletedAt > 0);
      if (!ok) throw new Error('Tidal sent a reply that is not usable');
      return list.map(a => ({ id: a.id, deletedAt: a.deletedAt }));
    },
  };
}

module.exports = { createTidalClient, endedReason, isAccount };
