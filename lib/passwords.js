// Password hashing, shared by the server and scripts/reset-password.js.
//
// scrypt runs on libuv's thread pool, so hashing never stalls other requests (pure-JS
// bcrypt did). Older bcrypt hashes still verify and are upgraded at the next sign-in.
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SCRYPT_PREFIX = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$`;
const MIN_LENGTH = 10;
const MAX_LENGTH = 256;

function scrypt(password, salt, keylen, params = SCRYPT) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, keylen, { ...params, maxmem: SCRYPT.maxmem }, (err, key) => err ? reject(err) : resolve(key)));
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return SCRYPT_PREFIX + salt.toString('base64') + '$' + key.toString('base64');
}

async function verifyPassword(password, stored) {
  if (stored.startsWith('$2')) return bcrypt.compare(password, stored);
  const [scheme, N, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p });
  return crypto.timingSafeEqual(key, expected);
}

// True when a stored hash uses older settings and should be re-hashed after a successful sign-in.
const needsRehash = stored => !stored.startsWith(SCRYPT_PREFIX);

// Why a new password isn't acceptable, or null if it is.
function passwordProblem(password) {
  if (typeof password !== 'string' || !password) return 'Password required';
  if (password.length < MIN_LENGTH) return `Password must be at least ${MIN_LENGTH} characters`;
  if (password.length > MAX_LENGTH) return `Password must be at most ${MAX_LENGTH} characters`;
  return null;
}

// Checked against when a username doesn't exist, so response time doesn't
// reveal which accounts exist.
const DUMMY_HASH = (() => {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(crypto.randomBytes(16), salt, 64, SCRYPT);
  return SCRYPT_PREFIX + salt.toString('base64') + '$' + key.toString('base64');
})();

module.exports = { hashPassword, verifyPassword, needsRehash, passwordProblem, DUMMY_HASH };
