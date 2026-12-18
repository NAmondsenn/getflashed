'use strict';
// The guard for calls Tidal makes to this app (Tidal passes cards from other study apps on). They arrive on the
// local network, never through the public tunnel, and carry this app's own key as a bearer token.

const crypto = require('node:crypto');

// Equal-length digests so the comparison takes the same time whatever is given.
const sameSecret = (given, secret) =>
  crypto.timingSafeEqual(crypto.createHash('sha256').update(String(given)).digest(), crypto.createHash('sha256').update(String(secret)).digest());

/**
 * Express middleware. `getKey` returns the app's Tidal key ('' when none is set).
 * Order: a request that came through the tunnel (any cf-connecting-ip) 403; no key set 503; a missing or wrong bearer 401.
 */
function tidalGuard(getKey) {
  return (req, res, next) => {
    if (req.get('cf-connecting-ip') !== undefined) return res.status(403).json({ error: 'Not available here.' });
    const key = getKey();
    if (!key) return res.status(503).json({ error: 'This app has no Tidal key set.' });
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    if (!m || !sameSecret(m[1], key)) return res.status(401).json({ error: 'Wrong key.' });
    next();
  };
}

module.exports = { tidalGuard, sameSecret };
