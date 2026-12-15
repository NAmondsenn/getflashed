'use strict';
// The short-lived cookie that carries one sign-in through Tidal (section 13.2 of the accounts design). /auth/start makes a
// random `state` and a PKCE verifier and keeps both here; /auth/callback must get the same `state` back, and only then
// sends the verifier to Tidal with the one-time code. Signed, so a browser can't forge or alter it; it holds nothing
// secret that the browser doesn't already hold.
const crypto = require('node:crypto');

const FLOW_COOKIE = 'gf_flow';
const FLOW_MAX_AGE_S = 600;
// state and verifier are 32 random bytes in base64url.
const B64_32 = /^[A-Za-z0-9_-]{43}$/;

const b64 = buf => Buffer.from(buf).toString('base64url');

// The cookie's own key, so the secret that signs sessions never signs anything else directly.
const macOf = (secret, payload) => {
  const key = crypto.createHmac('sha256', String(secret)).update(FLOW_COOKIE).digest();
  return crypto.createHmac('sha256', key).update(payload).digest();
};

/** A new sign-in: its state, verifier and challenge (base64url of SHA-256 of the verifier), and the cookie value that holds the first two. */
function newFlow(secret, now = Date.now()) {
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const payload = b64(JSON.stringify({ state, verifier, exp: now + FLOW_MAX_AGE_S * 1000 }));
  return { state, verifier, challenge, cookie: `${payload}.${b64(macOf(secret, payload))}` };
}

/** { state, verifier } from a cookie value, or null when it isn't ours, has been changed, can't be read, or has run out. */
function readFlow(secret, cookie, now = Date.now()) {
  if (typeof cookie !== 'string') return null;
  const parts = cookie.split('.');
  if (parts.length !== 2) return null;
  const [payload, given] = parts;
  const want = macOf(secret, payload);
  const got = Buffer.from(given, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!Number.isFinite(data?.exp) || now >= data.exp) return null;
    if (!B64_32.test(data.state) || !B64_32.test(data.verifier)) return null;
    return { state: data.state, verifier: data.verifier };
  } catch {
    return null;
  }
}

/** One cookie's value from the request's Cookie header (the first with that name), or null. */
function readCookie(req, name) {
  const header = req.headers?.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

module.exports = { FLOW_COOKIE, FLOW_MAX_AGE_S, B64_32, newFlow, readFlow, readCookie };
