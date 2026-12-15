# GetFlashed accounts through Tidal: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** GetFlashed signs people in only through Tidal, keeps every account's decks, cards, reviews, exams and settings apart, syncs each account with Tidal on its own grant, and shows visitors a numbers-only live preview of the admin's study, with Nathaniel's existing data carried into his Tidal account untouched.

**Architecture:** server.js keeps Express 5, better-sqlite3 and the express-session store (`gf.sid`). Two small new libraries hold the Tidal side: `lib/auth-flow.js` (the signed `gf_flow` cookie and PKCE) and `lib/tidal-client.js` (every call to Tidal over `TIDAL_URL`, and the one rule for which refusals end sessions). `lib/tidal-sync.js` becomes per-account. Migration 10 only adds columns. The page stays vanilla JS in `public/` with no build step; the new pure helpers live in `public/account-page.js` so node:test can check them.

**Tech Stack:** Node 24 (engines >= 22.13), Express 5, better-sqlite3, express-session, express-rate-limit, helmet, node:test. No new packages.

**Spec:** `/home/nathaniel/work/accounts/tidal/docs/superpowers/specs/2026-12-15-study-accounts-design.md` (read all of it; section 13 is the fixed contract with Tidal and Notes).

**Worktree and branch:** `/home/nathaniel/work/accounts/getflashed`, branch `accounts` (from `origin/main` 31c3190, GetFlashed as live). All paths below are relative to it.

## Global Constraints

- Section 13 is final. Never rename or reshape: `TIDAL_URL`, `TIDAL_PUBLIC_URL`, `TIDAL_APP_KEY`, `TIDAL_ADMIN_ACCOUNT_ID`, `SUMMARY_KEY`; routes `/auth/start`, `/auth/callback`, `/api/me`, `/api/preview`, `/api/logout`, `/internal/ai/summary`; Tidal's `/connect`, `/internal/connect/token`, `/internal/account`, `/internal/timer`, `/internal/reconcile/flashcards`, `/internal/exams/flashcards`, `/internal/deleted-accounts`; headers `Authorization: Bearer <app key>`, `X-Tidal-Grant`; cookies `gf_flow`, `gf.sid`; replies `{ account, grant }`, `{ error: "invalid_code" }`, `{ error: "unknown_grant" }`, `{ error: "grant_ended", reason }`, `{ accounts: [{ id, deletedAt }] }`, `{ account: {...} | null, tidalUrl }`.
- `account` is always `{ id, username, displayName, status: "pending"|"approved"|"declined", role: "admin"|"user" }`.
- Sessions end only on Tidal's 403 `grant_ended` with reason `revoked`, `declined` or `deleted`. A network error, a timeout, a 5xx, a 401 `unknown_grant` or any other reply changes nothing.
- `gf_flow`: HMAC-signed `{state, verifier, exp}`, `HttpOnly`, `SameSite=Lax`, `Path=/auth`, `Secure` over HTTPS, 600 s, never `Domain=`. `state` and verifier are 32 random bytes base64url (43 characters); challenge = base64url(SHA-256(verifier)). `/auth/start` is limited to 30 per address per 15 minutes.
- `gf.sid`: express-session, rolling, 90 days, `HttpOnly`, `SameSite=Lax`, `secure: 'auto'`, regenerated at every sign-in, holding the Tidal account id. Never `Domain=`.
- Removed from GetFlashed by the end: `ALLOW_SIGNUP`, `TIDAL_SYNC_USER`, `TIDAL_SYNC_KEY` (migration 10 may read `TIDAL_SYNC_USER` once, see Task 2), `/api/auth/register`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/me`, `/api/auth/config`, `/api/account/password`, `scripts/reset-password.js`, `lib/passwords.js`.
- Data first: migrations only add (new columns, a new index). `password_hash` and every old column stay. Nathaniel's decks, cards, review history, exams, settings, pictures and saved AI key must survive; every task says which test proves it.
- No visitor-facing reply may name or contain a deck, card, subject or exam. `/api/preview` holds numbers only.
- No secrets in the repo, in logs or in test output. Log lines about accounts name the GetFlashed user id or the event, never a deck, card or exam name. Tests that read a copy of the real database assert counts and fingerprints and never print a row (assertion messages included).
- Copy: British spelling, no em dashes, no emojis; short comments that say why, in the file's existing style. Interface text uses the page's curly apostrophe (’).
- Commits: short, plain, staging named files only, each message ending with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Load rules for CT 109 (2 cores; it has crashed before), in every verification step:
  - First `cat /proc/loadavg`; if the first number is above 3, wait and check again before running anything.
  - Prefix every command with `nice -n 19 timeout 600`.
  - Tests: `node --max-old-space-size=768 --test --test-concurrency=1 <files>`.
  - Never `assert.deepEqual`/`assert.equal` on large objects (whole replies, whole tables): compare counts, chosen fields or a SHA-256 fingerprint.
  - At most one full suite per task (its last step), never two suites at once, no repeat runs: a task's own test file runs once to fail and once to pass.
  - Full suite command: `cd /home/nathaniel/work/accounts/getflashed && nice -n 19 timeout 600 node --max-old-space-size=768 --test --test-concurrency=1 test/*.test.js`

## Review Focus

1. A browser still holding a password-era `gf.sid` after the deploy: it must get the preview (`/api/me` answers `{ account: null }`), never an error loop. Test in Task 3.
2. `/auth/callback` reached twice with the same code and state (a reload or the Back button): the second gives `/?signin=failed` and the session the first one made still works. Test in Task 3.
3. A Tidal username that matches another GetFlashed row's username (the case-insensitive unique index): sign-in still works and no other row changes. Test in Task 3.
4. Answers Nathaniel's devices saved offline before the switch (localStorage `gf.pendingAnswers.<numeric id>`): adopted by the admin account only, never by another account on the same device. Test in Task 9.
5. Tidal hanging (no answer at all) during a status check or a sync round: `/api/me` still answers within about 3 seconds and other requests never wait on Tidal. Test in Task 4.

## Planner's calls (decisions not in the spec)

- P1 The fake Tidal also serves the old contract (`Bearer <sync key>`, no grant, acts on its admin) so suites can move over one task at a time, and can forward data routes to the real Tidal for the admin (a bridge), which keeps the real-Tidal sync tests.
- P2 Start-up refuses to run (exit 1, one clear line) unless `TIDAL_URL` and `TIDAL_PUBLIC_URL` are http(s) URLs, `TIDAL_APP_KEY` has 32+ characters and `TIDAL_ADMIN_ACCOUNT_ID` is a UUID; `SUMMARY_KEY` is optional but must have 32+ characters when set.
- P3 Migration 10 adds to `users`: `tidal_account_id` (unique), `display_name`, `tidal_status`, `tidal_role`, `tidal_grant_enc`, `tidal_checked_at`, `active_at`, `tidal_deleted_at`; all nullable with no default, so old inserts fit. It empties `auth_sessions` (password-era sessions).
- P4 With more than one user, migration 10 uses `TIDAL_SYNC_USER` if it is set and names a user (that one variable is read here and nowhere else); otherwise it stops with an explanation, changes nothing and exits 1.
- P5 The unmatchable password hash is `tidal$` followed by 32 random hex characters; the old `verifyPassword` only accepts `$2…` and `scrypt$…`, so it returns false.
- P6 The grant is stored encrypted with `DATA_KEY` (the same `encryptSecret` as the AI key), newest only, one per GetFlashed user.
- P7 "Admin" inside GetFlashed means `users.tidal_account_id === TIDAL_ADMIN_ACCOUNT_ID`, not Tidal's `role`, so it never depends on a reply. The page uses `role === 'admin'` only to adopt legacy offline answers.
- P8 A Tidal username taken by another GetFlashed row: a new row gets `<username>~<first 6 characters of the account id>`; an existing row keeps its old username.
- P9 "Delete my GetFlashed data" keeps the user row and the session, deletes decks (cards with them), reviews, exams, pictures and exam tombstones, resets settings, the AI key and reminders to their defaults, and tells Tidal nothing (subjects are shared with Notes; they come back as empty top-level decks at the next round).
- P10 Restore takes `{ confirm: "RESTORE", backup }`; a session whose `signedInAt` is over 10 minutes old gets 403 `{ error: "Sign in again to restore." }`.
- P11 Status checks: `/api/me` waits for a due check for at most 3 seconds; every other request starts a due check in the background and never waits. Interval knob `TIDAL_CHECK_EVERY_MS` (default 60000, tests only).
- P12 "Used the app in the last 30 days" means a signed-in API request; `active_at` is written at most once an hour. Tidal-timer-only use is not counted; such an account catches up on its next visit.
- P13 Deleted accounts: knob `DELETED_CHECK_EVERY_MS` (default 3600000, tests only), first check 30 seconds after start. Listed accounts lose their sessions and sync at once and their data 7 days after `deletedAt`. The admin account is never deleted automatically (logged instead).
- P14 Pictures: `MEDIA_QUOTA_MB` stays the admin's quota (default 200); new `MEDIA_QUOTA_USER_MB` for other accounts (default 25); new `MIN_FREE_DISK_MB` (default 1024). Low disk gives non-admins 507. `/api/settings` gains `imageQuotaMb`.
- P15 Private and loopback reminder addresses for a non-admin are refused with "Reminders can’t go to addresses on a private network." even when `ALLOW_PRIVATE_WEBHOOKS=true`.
- P16 Preview numbers: `{ streak, totalCards, dueToday, reviewsToday, accuracy, reviewsPerDay }` (`reviewsPerDay` is 30 numbers, oldest first, today last; `dueToday` is the home page's due count), in the admin's saved reminder time zone or the server's; zeros when the admin has no GetFlashed row yet. Kept in memory for 60 seconds as well as `Cache-Control: public, max-age=60`.
- P17 Every `/auth/callback` failure, Tidal unreachable included, goes to `/?signin=failed` (13.2.6), shown as "Signing in didn’t finish. Try again."; a bad `via` on `/auth/start` does the same. The `/auth/*` limiters redirect there too instead of answering JSON.
- P18 "Continue with Google" always shows: `/api/me` carries no Google flag (fixed shape), and Tidal's `/connect` falls back to its own card when it has no Google.
- P19 Legacy offline answers (`gf.pendingAnswers.<digits>`) are merged into `gf.pendingAnswers.<account id>` only when `/api/me` says `role: "admin"`.
- P20 The real-Tidal sync tests stay, running through the bridge (P1) as the admin; real sign-in end to end is the bench's later browser step. The real-database tests read `GETFLASHED_REAL_DB` (falling back to `../bench/data/getflashed/data.db`); on CT 109 run them with `GETFLASHED_REAL_DB=/home/nathaniel/work/bench/data/getflashed/data.db`.
- P21 `bcryptjs` stays in package.json for now (no lockfile churn in this branch); nothing requires it after Task 3.
- P22 Tidal actions that GetFlashed can't use are dropped, never trimmed: a name over the limit, a colour that isn't `#rrggbb` or null, an unknown action kind, an id that isn't the account's. One log line per round with the count, no names.

---

### Task 1: A fake Tidal that implements section 13.3

**Files:**
- Create: `test/fake-tidal.js`
- Test: `test/fake-tidal.test.js`

**Interfaces:**
- Produces (used by every later task):
  - `startFakeTidal({ key = APP_KEY, syncKey = SYNC_KEY, forward = null } = {}) → Promise<fake>`; constants `APP_KEY = 'a'.repeat(40)`, `SYNC_KEY = 'k'.repeat(40)` (the existing helpers value), `SUMMARY_KEY = 's'.repeat(40)`, exported with it.
  - `fake.url`, `fake.key`, `fake.syncKey`, `fake.admin` (`{ id: randomUUID, username: 'nathaniel', displayName: 'Nathaniel', status: 'approved', role: 'admin' }`).
  - `fake.addAccount(over = {}) → account` (approved `user`, random UUID, username `u_<8 hex>`).
  - `fake.approve({ state, challenge, accountId }) → code`: stands in for Tidal's `POST /api/connect/approve` (13.2.4); code valid 60 s, single use.
  - `fake.setStatus(accountId, status)`, `fake.endGrants(accountId, reason)` (`revoked`|`declined`|`deleted`), `fake.deleteAccount(accountId, deletedAt = Date.now())`, `fake.grantsOf(accountId) → string[]`.
  - Switches: `fake.down` (every route 503), `fake.failFor` (a `Set` of account ids whose per-account routes answer 503), `fake.answer` (`null` or `(route, req) => ({ status, body }) | Promise`, overrides any reply; a promise that never settles stands for a hung Tidal).
  - Records: `fake.calls` (`[{ route, accountId, grant, body }]`, route one of `token`, `account`, `timer`, `subjects`, `exams`, `deleted`), `fake.exams()` (bodies of exams calls).
  - Scripts: `fake.reply(body, accountId)` (exam actions, default `{}`), `fake.subjectReply(body, accountId)` (subject actions, default `{}`), `fake.timerState(accountId)` (default `{ timer: { active: false, paused: false, elapsedMs: 0 }, subjects: [] }`).
  - `fake.close()`.
- Behaviour (section 13.3, exactly): Bearer key required on every route (else 401 `{ error: 'unauthorised' }`); any request carrying `cf-connecting-ip` is 403. `POST /internal/connect/token` `{ code, codeVerifier }` → 200 `{ account, grant }` (grant 32 random bytes base64url) or 400 `{ error: 'invalid_code' }` for unknown, used, expired, verifier mismatch; the code is used up even when the verifier is wrong. Per-account routes need `X-Tidal-Grant`: unknown → 401 `{ error: 'unknown_grant' }`; ended → 403 `{ error: 'grant_ended', reason }`; account pending → 403 reason `pending` on everything but `GET /internal/account`; declined → reason `declined`; deleted → reason `deleted`. `GET /internal/account` → `{ account }`. `GET /internal/timer?app=flashcards`, `POST /internal/timer`, `POST /internal/reconcile/flashcards` (→ `{ actions }`), `POST /internal/exams/flashcards` (→ `{ actions }`); `/internal/reconcile/notes` → 403. `GET /internal/deleted-accounts` (key only) → `{ accounts: [{ id, deletedAt }] }` for the last 90 days. Old contract: `Bearer <syncKey>` with no grant acts on `fake.admin`. With `forward: { url, key }`, the admin's timer, reconcile and exams calls are sent on to that real Tidal with `Bearer <forward.key>` and no grant, and its answer is passed back.

- [ ] **Step 1: Write the failing tests** in `test/fake-tidal.test.js` (plain `fetch` against the fake, no GetFlashed server):
  - `the token route swaps a code once and checks the verifier`: verifier `v` (43 chars), challenge = base64url(sha256(v)); `approve` then token with `v` → 200, `account.id === acc.id`, `grant` matches `/^[A-Za-z0-9_-]{43}$/`; the same code again → 400 `invalid_code`; a fresh code with a wrong verifier → 400 `invalid_code`, and then with the right one → 400 (used up).
  - `per-account routes need the key and the grant`: no key → 401; key with no grant and no sync key → 401 `unknown_grant`; with `cf-connecting-ip` → 403; with grant → `GET /internal/account` 200 `{ account }`.
  - `ended, pending and deleted grants answer the contract's refusals`: `endGrants(id, 'revoked')` → 403 `{ error: 'grant_ended', reason: 'revoked' }`; `setStatus(id, 'pending')` → `/internal/account` 200 with `status: 'pending'`, `/internal/timer` 403 reason `pending`; `deleteAccount(id)` → 403 reason `deleted` and `/internal/deleted-accounts` lists `{ id, deletedAt }`.
  - `the old contract acts on the admin`: `Bearer SYNC_KEY` reconcile → recorded with `accountId === fake.admin.id`, `grant === null`.
  - `switches: down, failFor and answer`: each changes only what it says (`failFor` leaves token and other accounts alone).
- [ ] **Step 2: Run them to see them fail**
  `cat /proc/loadavg`, then `cd /home/nathaniel/work/accounts/getflashed && nice -n 19 timeout 600 node --max-old-space-size=768 --test --test-concurrency=1 test/fake-tidal.test.js`
  Expected: FAIL, `Cannot find module './fake-tidal'`.
- [ ] **Step 3: Implement `test/fake-tidal.js`** with `node:http` and `node:crypto` only, following `startFakeTidal` and `startHookServer` in `test/helpers.js` (JSON in and out, `closeAllConnections` on close).
- [ ] **Step 4: Run them to see them pass** (same command). Expected: all PASS.
- [ ] **Step 5: Commit**
  ```bash
  git add test/fake-tidal.js test/fake-tidal.test.js
  git commit -m "Test fake of Tidal's server-to-server contract

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 2: The new settings and migration 10

**Files:**
- Modify: `server.js` (Config block lines 26-58: new settings and the start-up check; `MIGRATIONS` after migration 9 near line 365; `migrate()` near line 390)
- Modify: `test/helpers.js` (`startServer`)
- Modify: `.env.example`
- Test: `test/accounts-migration.test.js`

**Interfaces:**
- Consumes: Task 1 `startFakeTidal`, `APP_KEY`, `SUMMARY_KEY`.
- Produces:
  - server.js constants `TIDAL_URL`, `TIDAL_PUBLIC_URL` (no trailing slash), `TIDAL_APP_KEY`, `TIDAL_ADMIN_ACCOUNT_ID`, `SUMMARY_KEY` (or `''`), `UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`.
  - `unmatchableHash() → string` (`'tidal$' + 32 hex`, P5).
  - `class MigrationStop extends Error`; `migrate()` catches it, prints its message, exits 1.
  - `users` columns from P3; index `idx_users_tidal_account` UNIQUE on `users(tidal_account_id)`.
  - helpers: `startServer(env = {}, dataDir = tempDir(), { tidal = null, root = ROOT } = {})` → adds `srv.tidal`. With no `tidal` it starts its own fake and closes it in `stop()`. Default env before `...env`: `TIDAL_URL` and `TIDAL_PUBLIC_URL` = `tidal.url`, `TIDAL_APP_KEY` = `tidal.key`, `TIDAL_ADMIN_ACCOUNT_ID` = `tidal.admin.id`, `SUMMARY_KEY` = `SUMMARY_KEY`. `root` is the folder `server.js` is spawned from (lets a test run the old version). A module-level `Map` from `base` to `tidal` is kept for Task 3's `signedIn`.

- [ ] **Step 1: Write the failing tests** in `test/accounts-migration.test.js`. Helper `oldVersion()` extracts commit `31c3190` with `git archive 31c3190 | tar -x -C <tempDir()>` and symlinks `node_modules` from ROOT; the describe is skipped with a reason when `git cat-file -e 31c3190` fails. All servers in one test share fixed `SESSION_SECRET` and `DATA_KEY` values (the saved AI key must decrypt across versions).
  - `refuses to start without the Tidal settings`: for each of `TIDAL_URL: ''`, `TIDAL_PUBLIC_URL: 'nope'`, `TIDAL_APP_KEY: 'short'`, `TIDAL_ADMIN_ACCOUNT_ID: 'nathaniel'`, `SUMMARY_KEY: 'short'` → `startServer` rejects and the output names the variable.
  - `one existing user becomes the admin's account, and nothing else changes`: old server (`root: old`) on a fresh dir registers `owner` with a password, adds a deck, two cards, one answer, an exam, `PUT /api/settings { newPerDay: 7 }` and saves an AI key through `startMockProvider`; stop. Fingerprint every table except `auth_sessions` (SHA-256 over `SELECT * … ORDER BY rowid`, as JSON). Start the new server on the same dir, stop it. Then: `user_version === 10`; `users.tidal_account_id === srv.tidal.admin.id`; the fingerprints of `decks`, `cards`, `reviews`, `exams`, `media`, `exam_tombstones` are unchanged; `users` is unchanged on every old column; `auth_sessions` count 0; a `pre-migration-v9-` file is in `backups/`.
  - `the old version still runs on the new database`: after the previous step, the old server starts on the migrated dir, `POST /api/auth/login` with the old password → 200, `/api/decks` length 1, `/api/settings` `hasKey === true` and `newPerDay === 7`; inserting a user row the way the new server will (`password_hash = 'tidal$' + 32 hex`) leaves old login for it at 401.
  - `two users and no TIDAL_SYNC_USER: stops, explains, changes nothing`: old server with `ALLOW_SIGNUP: 'true'` registers two users; new server exits with code 1; output matches `/2 accounts/` and `/TIDAL_SYNC_USER/`; `user_version` still 9 and `PRAGMA table_info(users)` has no `tidal_account_id`.
  - `two users with TIDAL_SYNC_USER: that user gets the admin id`: same, with `TIDAL_SYNC_USER` = the second username → starts; only that row has `tidal_account_id`.
  - `a new database starts empty at version 10`: fresh dir → `user_version === 10`, no users.
- [ ] **Step 2: Run them to see them fail** (load check, then `nice -n 19 timeout 600 node --max-old-space-size=768 --test --test-concurrency=1 test/accounts-migration.test.js`). Expected: FAIL (`user_version` 9, no start-up check).
- [ ] **Step 3: Implement** the settings and start-up check (P2) before `removeLegacySecrets()`/`migrate()`; migration 10 as P3 and P4 (count users; 0: nothing; 1: set its `tidal_account_id`; more: `TIDAL_SYNC_USER` or throw `MigrationStop` with "GetFlashed has N accounts and can’t tell which one is the admin’s. Set TIDAL_SYNC_USER to the admin’s GetFlashed username for one start. Nothing was changed."); `unmatchableHash()`; `startServer` options; `.env.example` gains the four Tidal settings and `SUMMARY_KEY` (empty values), with comments.
- [ ] **Step 4: Run them to see them pass** (same command). Expected: PASS.
- [ ] **Step 5: Full suite once** (Global Constraints command). Expected: PASS (other suites still sign in with passwords; their servers now get the fake's settings by default).
- [ ] **Step 6: Commit**
  ```bash
  git add server.js test/helpers.js test/accounts-migration.test.js .env.example
  git commit -m "Migration 10: tie the existing account to the admin's Tidal account

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 3: Sign-in through Tidal

**Files:**
- Create: `lib/auth-flow.js`, `lib/tidal-client.js`
- Modify: `server.js` (Sessions near line 440; session middleware line 532; Auth and Account sections lines 918-1037; restore route line 1261; limiters lines 578-596)
- Delete: `lib/passwords.js`, `scripts/reset-password.js`; `package.json` loses the `reset-password` script
- Modify: `test/helpers.js` (`client`, `signedIn`, new `signIn`; the old `startFakeTidal`, `SYNC_KEY` move to `fake-tidal.js`), and every suite that used passwords: `test/security.test.js`, `test/study.test.js`, `test/exams.test.js`, `test/import.test.js`, `test/decks.test.js`, `test/reminders.test.js`, `test/summary.test.js`, `test/accounts-migration.test.js`
- Test: `test/auth.test.js`

**Interfaces:**
- Consumes: Task 1 fake; Task 2 constants, `unmatchableHash()`, P3 columns.
- Produces:
  - `lib/auth-flow.js`: `FLOW_COOKIE = 'gf_flow'`, `FLOW_MAX_AGE_S = 600`, `newFlow(secret, now = Date.now()) → { state, verifier, challenge, cookie }`, `readFlow(secret, cookie, now = Date.now()) → { state, verifier } | null` (bad signature, bad JSON or expired → null), `readCookie(req, name) → string | null`. Value = base64url(JSON) + '.' + base64url(HMAC-SHA256); the HMAC key is HMAC-SHA256(secret, 'gf_flow'); compared with `timingSafeEqual`.
  - `lib/tidal-client.js`: `createTidalClient({ url, key, timeoutMs = 8000 })` → `{ token(code, codeVerifier) → Promise<{ account, grant } | null>` (null only for 400 `invalid_code`; throws on anything else), `account(grant) → Promise<{ account } | { ended: reason } | { error: string }>`, `call(grant, method, path, body) → Promise<{ status, body }>` (throws on network), `deletedAccounts() → Promise<Array<{ id, deletedAt }>>` (throws unless the reply has exactly that shape) `}`; `endedReason(status, body) → 'revoked'|'declined'|'deleted'|null` (the one rule for ending sessions); `isAccount(a) → boolean` (id a UUID, username 1-64 characters, displayName up to 100, status and role from the contract's lists). Every request carries `Authorization: Bearer <key>`; per-account ones `X-Tidal-Grant`.
  - server.js: `tidal = createTidalClient(...)`; `upsertTidalUser(account, grant, now) → userId` (P6, P8; creates with `unmatchableHash()`); `startSession(req, user)` sets `userId`, `username`, `accountId`, `signedInAt`; `isAdmin(userId) → boolean` (P7); `endAccountSessions(userId)` (deletes that user's `auth_sessions` rows, clears `tidal_grant_enc`); `deleteUserData(userId)` (P9); `meReply(userId) → { account, tidalUrl }`; `RECENT_SIGN_IN_MS = 10 * MINUTE_MS`.
  - Routes: `GET /auth/start?via=password|google|signup`, `GET /auth/callback?code&state` (declared before the static files), `GET /api/me`, `POST /api/logout`, `DELETE /api/account` `{ confirm: 'DELETE' }`, `POST /api/account/restore` `{ confirm: 'RESTORE', backup }`. `/api/account/sign-out-others` and `/api/account/export` stay.
  - helpers: `client(base, defaults)` keeps a jar by cookie name from `r.headers.getSetCookie()`, uses `redirect: 'manual'`, and returns `setCookie` as all Set-Cookie lines joined with `\n`, `location` from the header; `signIn(c, base, account) → Promise<response>` (start, `fake.approve`, callback); `signedIn(base, defaults = {}, account = undefined) → client` with `c.account` (a new approved user when not given; the fake comes from the Task 2 map).

- [ ] **Step 1: Write the failing tests** in `test/auth.test.js`:
  - `start sets the flow cookie and sends the browser to Tidal`: `GET /auth/start?via=password` → 302, `location` starts with `${tidal.url}/connect?app=flashcards&state=`; `state` and `code_challenge` match `/^[A-Za-z0-9_-]{43}$/`; `via=password`; Set-Cookie `gf_flow` has `HttpOnly`, `SameSite=Lax`, `Path=/auth`, `Max-Age=600`, and no `Domain`. With `x-forwarded-proto: https` from loopback it also has `Secure`. `via=google` and `via=signup` pass through; `via=other` → 302 `/?signin=failed`.
  - `start is limited to 30 per address in 15 minutes`: 30 starts with one `cf-connecting-ip` → 302 to Tidal; the 31st → 302 `/?signin=failed`; another address still goes to Tidal.
  - `callback signs in, starts a 90-day session and clears the flow cookie`: → 302 `/`; `gf_flow` cleared (`Max-Age=0` or a past `Expires`, `Path=/auth`); `gf.sid` has `HttpOnly`, `SameSite=Lax`, `Max-Age=7776000`, no `Domain`; `/api/me` → `{ account: { id, username, displayName, status: 'approved', role: 'user' }, tidalUrl: tidal.url }` with `Cache-Control` containing `no-store`; the `users` row has `tidal_account_id`, an encrypted grant (not equal to the grant the fake issued) and `password_hash` starting `tidal$`.
  - `a planted session id is replaced at sign-in`: a client carrying `gf.sid=s%3Aplanted` ends with a different `gf.sid` after the callback.
  - `the flow cookie is signed and expires` (unit, `require('../lib/auth-flow.js')`): `readFlow(s, newFlow(s).cookie)` gives back its `state` and `verifier`; `challenge` equals base64url(sha256(verifier)); a cookie made with `newFlow(s, Date.now() - 601_000)` → null; one character changed in the payload or the signature → null; another secret → null; `'garbage'` → null.
  - `callback failures all land on /?signin=failed and start no session`: wrong `state`; no flow cookie; a flow cookie with a changed signature; an unknown code; the fake `down`. Each → 302 `/?signin=failed`, `/api/me` account null, and the server output has a log line (reason) but never the code.
  - `the same callback twice (Review Focus 2)`: second → `/?signin=failed`; `/api/decks` with the first session's cookie still 200.
  - `a password-era session gets the preview, not an error (Review Focus 1)`: a cookie for a `gf.sid` whose row was deleted → `/api/me` 200 `{ account: null }`; `/api/decks` 401.
  - `a Tidal username another row already has (Review Focus 3)`: insert a row `username = 'clash'`; an account with username `Clash` signs in → 302 `/`; its row's username is `Clash~` plus 6 characters; the other row unchanged.
  - `signing in again updates the username and keeps the data`: rename the account in the fake, sign in again → row username updated, same `users.id`, decks still there.
  - `the password routes are gone`: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/account/password`, `GET /api/auth/config`, `GET /api/auth/me` → 404.
  - `logout ends this device only`: two clients for one account; `POST /api/logout` on one → its `/api/me` null, the other still signed in; cross-site `POST /api/logout` (`sec-fetch-site: cross-site`) → 403.
  - `Delete my GetFlashed data`: `{ confirm: 'delete' }` → 400 `Type DELETE to confirm`; `{ confirm: 'DELETE' }` → 200; that user's decks, cards, reviews, exams, media count 0; `/api/settings` `hasKey false`, `newPerDay 20`, `reminders.hasUrl false`; `/api/me` still that account; a second account's decks unchanged (count).
  - `restore needs a sign-in in the last 10 minutes and the word RESTORE`: missing word → 400; correct within 10 minutes → 200; after setting the session's `signedInAt` 11 minutes back (`UPDATE auth_sessions SET data = json_set(data, '$.signedInAt', ?)`) → 403 `{ error: 'Sign in again to restore.' }`; after signing in again → 200.
  In `test/accounts-migration.test.js` add, using `oldVersion()`:
  - `the admin signs in through Tidal and finds everything`: after the Task 2 upgrade, sign in as `srv.tidal.admin` (with `srv.tidal.failFor.add(admin.id)` so no sync round writes) → `/api/decks` 1 deck, `/api/stats` `totalReviews === 1`, `/api/settings` `hasKey true` and `newPerDay 7`, `/api/exams` 1; `POST /api/cards/:id/explain` reaches the mock provider with the old saved key; then the table fingerprints from Task 2 are unchanged.
  - `the real database survives (P20)`: skipped unless the file exists. Copy it to a temp dir, fingerprint `decks`, `cards`, `reviews`, `exams`, `media`, `exam_tombstones` and the old `users` columns except `username`; if it has more than one user expect the Task 2 stop instead and end there. Otherwise start, sign in as admin (with `failFor`), check `/api/decks` length equals the `decks` count and `/api/stats` `totalReviews` equals the `reviews` count, stop, compare fingerprints. No row is ever printed.
- [ ] **Step 2: Run them to see them fail** (load check, then `nice -n 19 timeout 600 node --max-old-space-size=768 --test --test-concurrency=1 test/auth.test.js test/accounts-migration.test.js`). Expected: FAIL (`/auth/start` 404).
- [ ] **Step 3: Implement** `lib/auth-flow.js`, `lib/tidal-client.js` and the server side: cookie `maxAge: 90 * DAY_MS` and `SessionStore.expiry` fallback 90 days; `/auth/start` and `/auth/callback` with their own limiters (30 per 15 minutes per `clientIp`, handler redirects to `/?signin=failed`, P17); callback: `readFlow`, compare `state` with `timingSafeEqual`, clear cookie, `tidal.token`, `isAccount` check, `upsertTidalUser`, set `tidal_status`, `tidal_role`, `display_name`, `tidal_checked_at`, `active_at`, `startSession`, 302 `/`; failures logged as `Sign-in through Tidal failed: <reason>`. Remove `signupOpen`, `registerLimiter`, `loginIpLimiter`, `loginAccountLimiter`, `passwordLimiter`, `confirmPassword`, `checkNewPassword`, the `ALLOW_SIGNUP` constant and the `passwords.js` require; restore uses P10, `DELETE /api/account` uses P9. `restoreAccount` and `exportAccount` are unchanged.
- [ ] **Step 4: Move the other suites to the new sign-in**: drop every `ALLOW_SIGNUP` env; `signedIn` calls stay as they are; restore calls send `confirm: 'RESTORE'` instead of `password`; delete in `test/security.test.js` the sign-up policy describe, the case-insensitive usernames, weak passwords, password hashing stall, bcrypt upgrade and rate-limited sign-in tests (Task 3's tests replace them) and change `session cookie is HttpOnly…` to sign in through Tidal; in `test/study.test.js` replace `changing the password signs out other sessions` with `sign out other devices ends the others` (two sign-ins, `POST /api/account/sign-out-others` → `signedOut === 1`), delete the `npm run reset-password` test, and make the v0 migration test sign in as `srv.tidal.admin` (its `password_hash` assertion becomes "unchanged from the fixture"); in `test/exams.test.js` and `test/summary.test.js` replace the old fake with `startFakeTidal()` and pass `{ tidal: fake }` with `TIDAL_SYNC_KEY: fake.syncKey` (the old sync contract still runs until Task 6; the first account to sign in is still the synced one).
- [ ] **Step 5: Run Step 2's command** to see it pass. Expected: PASS.
- [ ] **Step 6: Full suite once.** Expected: PASS.
- [ ] **Step 7: Commit**
  ```bash
  git add lib/auth-flow.js lib/tidal-client.js server.js package.json test/helpers.js test/auth.test.js test/accounts-migration.test.js test/security.test.js test/study.test.js test/exams.test.js test/import.test.js test/decks.test.js test/reminders.test.js test/summary.test.js
  git rm lib/passwords.js scripts/reset-password.js
  git commit -m "Sign in only through Tidal; passwords leave GetFlashed

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 4: Account status from Tidal, and waiting accounts

**Files:**
- Modify: `server.js` (after `app.use('/api', sameOriginOnly, apiLimiter, timeZone)` line 598; `/api/me`; `/media/:id` line 1526)
- Test: `test/account-status.test.js`

**Interfaces:**
- Consumes: Task 3 `tidal.account`, `endedReason`, `endAccountSessions`, `meReply`.
- Produces: `TIDAL_CHECK_EVERY_MS` (default 60000, P11); `checkAccount(userId) → Promise<void>` (one in flight per user; applies `{ account }` to `username` (P8 rule), `display_name`, `tidal_status`, `tidal_role`, `tidal_checked_at`; `{ ended }` with `revoked`|`declined`|`deleted` → `endAccountSessions`, and `tidal_status = 'declined'` for a decline; anything else → nothing, one log line per new error); `accountGate(req, res, next)` on `/api`: no session → next; user row missing → destroy the session, next; status `pending` → only `GET /api/me`, `POST /api/logout`, `GET /api/preview`, `GET /api/health` pass, the rest 403 `{ error: 'Your account is waiting for approval.' }`; status other than `approved` → session destroyed; a due check starts in the background (P11); `active_at` written at most hourly (P12). `/media/:id` serves only approved accounts.

- [ ] **Step 1: Write the failing tests** in `test/account-status.test.js` (servers with `TIDAL_CHECK_EVERY_MS: '300'` unless stated):
  - `Tidal is asked at most once a minute`: default interval; after sign-in, 10 API calls → `fake.calls` with route `account` count 0 (the sign-in counted as the check).
  - `revoked, declined and deleted end the account's sessions`: one sub-test per reason, two clients signed in; `fake.endGrants(id, reason)`; after a wait of 400 ms, one request, then `waitFor` `/api/decks` 401 on both clients; the user's `tidal_grant_enc` is null; the account's decks are still there (count).
  - `nothing else ends a session`: `fake.down`; `fake.answer` → 500; → 401 `unknown_grant`; → 200 `{ nonsense: true }`; → 403 `{ error: 'grant_ended', reason: 'other' }`; in each case `/api/decks` stays 200 over three check intervals.
  - `a waiting account sees only /api/me`: account added with `status: 'pending'` signs in → 302 `/`; `/api/me` status `pending`; `/api/decks`, `/api/settings`, `POST /api/decks`, `GET /media/x` → 403 (JSON for the API); `POST /api/logout` 200.
  - `approval opens the app`: pending account signed in; `fake.setStatus(id, 'approved')`; `waitFor` `/api/me` status `approved` (with 300 ms interval), then `/api/decks` 200.
  - `the username and display name follow Tidal`: rename in the fake → after an interval `/api/me` shows the new ones.
  - `a hung Tidal holds nothing up (Review Focus 5)`: `fake.answer = () => new Promise(() => {})`; after an interval, `/api/me` answers 200 within 3500 ms, `/api/decks` within 1000 ms.
  - `recent use is recorded at most hourly`: `active_at` set at sign-in; three calls later it is unchanged.
- [ ] **Step 2: Run them to see them fail** (`… test/account-status.test.js`). Expected: FAIL.
- [ ] **Step 3: Implement** `checkAccount`, `accountGate` and the `/api/me` wait (`Promise.race` with a 3000 ms timer, `.unref()`), using only `endedReason` to decide on ending sessions.
- [ ] **Step 4: Run them to see them pass.** Expected: PASS.
- [ ] **Step 5: Full suite once.** Expected: PASS.
- [ ] **Step 6: Commit**
  ```bash
  git add server.js test/account-status.test.js
  git commit -m "Check each account with Tidal once a minute; waiting accounts see only their status

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 5: The summary key, and accounts Tidal deleted

**Files:**
- Modify: `server.js` (`internalCaller` line 2554; new `checkDeletedAccounts` after the Account section)
- Modify: `test/summary.test.js`
- Test: `test/deleted-accounts.test.js`

**Interfaces:**
- Consumes: Task 3 `tidal.deletedAccounts`, `endAccountSessions`; P3 columns.
- Produces: `adminUserId() → number | null` (`SELECT id FROM users WHERE tidal_account_id = ?` with `TIDAL_ADMIN_ACCOUNT_ID`); `internalCaller` checks `SUMMARY_KEY` (unset → 404; no admin row → 404; wrong bearer → 401; `cf-connecting-ip` → 403 before the body) and sets `req.aiUserId = adminUserId()`; `DELETED_CHECK_EVERY_MS` (P13); `DELETED_KEEP_MS = 7 * DAY_MS`; `checkDeletedAccounts(now = Date.now()) → Promise<void>`.

- [ ] **Step 1: Write the failing tests.**
  In `test/summary.test.js`: servers start with defaults (the fake's admin and `SUMMARY_KEY`), the owner is `signedIn(srv.base, visitor, srv.tidal.admin)`, calls send `Bearer ${SUMMARY_KEY}`; change `404 when syncing is not set up` to `404 when SUMMARY_KEY is not set`; add `the old sync key is refused` (`Bearer SYNC_KEY` → 401) and `another account's AI key is never used`: a non-admin saves a good key, the admin has none → 400 with the existing "no saved key" message and the mock provider received nothing.
  In `test/deleted-accounts.test.js` (`DELETED_CHECK_EVERY_MS: '300'`):
  - `an account deleted over 7 days ago loses its data`: B signs in, makes a deck, card, answer, exam and picture; `fake.deleteAccount(B.id, Date.now() - 8 * DAY)`; `waitFor` B's `users` row gone; `decks`, `cards`, `reviews`, `exams`, `media` rows for B 0; the admin's and A's counts unchanged.
  - `within 7 days: signed out, data kept`: C deleted 1 day ago → C's sessions end (`/api/decks` 401), `tidal_deleted_at` set, C's deck count unchanged.
  - `the admin is never deleted automatically`: admin listed 8 days ago → row and decks kept; output matches `/admin account/`.
  - `no explicit list, no deletion`: `fake.down`; then `fake.answer` → `{ accounts: 'x' }`; then a list entry with a non-UUID id → nothing deleted, nothing signed out.
- [ ] **Step 2: Run them to see them fail** (`… test/summary.test.js test/deleted-accounts.test.js`). Expected: FAIL.
- [ ] **Step 3: Implement** the summary key and `checkDeletedAccounts` (P13; a real deletion is `DELETE FROM users WHERE id = ?`, which cascades; logs `Deleted the GetFlashed data of an account Tidal deleted on <ISO date>.` and nothing else about it).
- [ ] **Step 4: Run them to see them pass.** Expected: PASS.
- [ ] **Step 5: Full suite once.** Expected: PASS.
- [ ] **Step 6: Commit**
  ```bash
  git add server.js test/summary.test.js test/deleted-accounts.test.js
  git commit -m "Summaries use SUMMARY_KEY for the admin; data of deleted accounts goes after 7 days

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 6: Tidal sync and the timer per account

**Files:**
- Modify: `lib/tidal-sync.js` (whole file)
- Modify: `server.js` (`createTidalSync` call line 413; `tidalSync.*` calls at lines 1084, 1248-1249, 1269, 1275, 1279, 1315, 1334, 1363, 1372, 2023, 2045, 2057; start-up log line 2687)
- Modify: `test/exams.test.js`, `test/helpers.js` (`startTidal` stays)
- Test: `test/tidal-sync.test.js`

**Interfaces:**
- Consumes: Task 3 `tidal` client, `endedReason`, grants; Task 4 `active_at`; Task 5 `tidal_deleted_at`.
- Produces: `createTidalSync({ db, client, grantFor, onEnded, nameMax = 100, everyMs = EVERY_MS, activeDays = 30, log = console, examLimits })` where `grantFor(userId) → string | null` and `onEnded(userId, reason)`; returns `{ start(), activeUsers() → number[], hasGrant(userId) → boolean, timer(userId), timerAction(userId, body), changed(userId), examsChanged(userId), examsDeleted(userId, list), deleted(userId, ids), restored(userId, ids), fresh(userId, maxAgeMs = 5000, waitMs = 1500) }`. `activeUsers()`: grant set, `tidal_status = 'approved'`, `tidal_deleted_at IS NULL`, `active_at` within `activeDays`, by id. Exported pure helper `cleanActions(actions, { nameMax }) → { create, update, remove, dropped }` (P22, subjects). `ownerId`, `isSyncedUser`, `TIDAL_SYNC_USER` and `TIDAL_SYNC_KEY` are gone; restore's `keepIds` uses `hasGrant`. The timer answers 404 `Tidal isn’t set up for this account` with no grant; a grant refusal calls `onEnded` and answers that 404; any other reply passes through; network failure 502 `Tidal can’t be reached right now`.
- Behaviour: every `everyMs`, one account after another, each in its own try/catch (subjects round, then exams round, each repeated once after changes, as today). A change for one account (`changed`, `examsChanged`, `examsDeleted`, `deleted`, `restored`) schedules a round for that account only within 500 ms. Deletions waiting to be sent are kept per account.

- [ ] **Step 1: Write the failing tests.**
  `test/tidal-sync.test.js` (unit, no server): `cleanActions` keeps valid entries and drops: a name of `nameMax + 1` characters, colour `'red'`, an entry with no id, an id over 100 characters, a non-array `create`, and counts an unknown key `explode` in `dropped`; `'<b>x</b>'` stays as plain text.
  `test/exams.test.js` (rewritten onto grants; `syncEnv` becomes `{ TIDAL_SYNC_EVERY_MS: SYNC_MS }` with `{ tidal: fake }`):
  - `each account syncs with its own grant`: A and B each make a deck and an exam; `waitFor` subject and exam calls for both; every call carries the grant of the account whose items it holds (`call.accountId` matches; A's ids never in B's bodies).
  - `one account failing doesn't stop the others`: `fake.failFor.add(A.id)` → B's rounds keep arriving; output has one warning line for A, without names.
  - `accounts unused for 30 days are left out`: set A's `active_at` to 31 days ago → no new calls for A over three rounds; B continues; A's next API request brings A back.
  - `a grant refusal during sync signs the account out`: `fake.endGrants(A.id, 'revoked')` → `waitFor` A's `/api/decks` 401; B unaffected.
  - `actions for another account's decks are dropped`: `fake.subjectReply` for A sends `update` and `remove` for B's deck id and a `create` reusing B's deck id → B's deck name and count unchanged; A gains nothing; output matches `/dropped/` and contains no deck name.
  - `exam actions are checked too`: a `create` with `kind: 'party'` and one with a 201-character name → neither stored; a valid one whose `subjectItemId` is B's deck → stored for A with `subject_deck_id` null (as `subjectFor` does today); B's exams unchanged (count).
  - `the timer goes to the signed-in account`: `GET /api/tidal` → fake `timer` call with A's grant; `POST /api/tidal { action: 'start', deckId: <A's sub-deck> }` → fake body `{ app: 'flashcards', action: 'start', itemId: <its top deck> }`; B's deck id from A → 404 `Deck not found`.
  - Keep and adapt the existing scripted tests (tombstones, apply create/update/remove, newest edit wins, deck links, restore keeps ids) to per-account calls; `only the synced account’s exams are sent…` becomes `each account's deletions are remembered for that account only`.
  - `syncing with the real Tidal` and `migration 9 on real data`: start `bridge = await startFakeTidal({ forward: { url: tidal.url, key: tidal.key } })`, pass `{ tidal: bridge }`, sign in as `bridge.admin`; assertions unchanged; the real-data path uses `GETFLASHED_REAL_DB` (P20).
- [ ] **Step 2: Run them to see them fail** (`… test/tidal-sync.test.js test/exams.test.js`). Expected: FAIL.
- [ ] **Step 3: Implement** the per-account `lib/tidal-sync.js` through `client.call` (no `fetch` of its own); `grantFor` decrypts `tidal_grant_enc`; `onEnded` is `endAccountSessions` (and `tidal_status = 'declined'` for a decline). Update the header comment of the file (one account per grant, the 30-day rule, why actions are dropped not trimmed).
- [ ] **Step 4: Run them to see them pass.** Expected: PASS.
- [ ] **Step 5: Full suite once.** Expected: PASS.
- [ ] **Step 6: Commit**
  ```bash
  git add lib/tidal-sync.js server.js test/tidal-sync.test.js test/exams.test.js test/helpers.js
  git commit -m "Sync every active account with Tidal on its own grant, checking what comes back

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 7: Limits per account: reminder addresses and pictures

**Files:**
- Modify: `server.js` (config lines 40-44; `reminderSettings`, `sendReminder`, `PUT /api/settings/reminders` lines 2296-2430; `storeImage` line 1505; restore's image check line 1169; `settingsFor` line 2125; the restore body limit line 528 keeps using the admin's quota)
- Modify: `test/reminders.test.js`, `test/decks.test.js`, `README.md` env table rows for the three settings

**Interfaces:**
- Consumes: Task 3 `isAdmin`.
- Produces: `MEDIA_QUOTA_USER_MB`, `MIN_FREE_DISK_MB` (P14); `imageQuotaMb(userId) → number`; `diskFreeBytes() → number` (`fs.statfsSync(DATA_DIR)`, `bavail * bsize`); `allowPrivateFor(userId) → boolean` (`ALLOW_PRIVATE_WEBHOOKS && isAdmin(userId)`), used by the save check, `sendReminder` and `reminderSettings.allowPrivate`; `settingsFor` gains `imageQuotaMb`.

- [ ] **Step 1: Write the failing tests.**
  `test/reminders.test.js`:
  - `private addresses are the admin's only, even when allowed`: `ALLOW_PRIVATE_WEBHOOKS: 'true'` with `startHookServer()`: a non-admin saving `${hook.url}/topic` → 400 `Reminders can’t go to addresses on a private network.`, `http://localhost/topic` → 400; the admin → 200 and `POST /api/settings/reminders/test` reaches the hook (`received.length === 1`); `reminderSettings.allowPrivate` is true for the admin, false for the other.
  - The existing daily-message test signs in as `srv.tidal.admin`.
  `test/decks.test.js`:
  - `size limits` uses `MEDIA_QUOTA_USER_MB: '0.002'` for the existing ~2 kB check, and adds `the admin's quota is MEDIA_QUOTA_MB`: with `MEDIA_QUOTA_MB: '0.004'`, an upload of ~3 kB is 413 for a user and 200 for the admin.
  - `default quotas are 25 MB and 200 MB`: no quota env → `/api/settings` `imageQuotaMb` 25 for a user, 200 for the admin.
  - `low disk stops new pictures for everyone but the admin`: `MIN_FREE_DISK_MB: '1000000000'` → a user's upload 507 with `/short of space/`, the admin's 200; an identical picture already stored by that user still returns 200 (no new bytes).
  - `a restore over the account's quota is refused`: a backup holding ~3 kB of pictures restored by a user with `MEDIA_QUOTA_USER_MB: '0.002'` → 400 and the user's decks unchanged (count).
- [ ] **Step 2: Run them to see them fail** (`… test/reminders.test.js test/decks.test.js`). Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces; the disk check runs only when a new picture would be stored; message "The server is short of space, so new pictures can’t be added right now." Update the README env rows (`MEDIA_QUOTA_MB` now "the admin's pictures", `MEDIA_QUOTA_USER_MB`, `MIN_FREE_DISK_MB`, `ALLOW_PRIVATE_WEBHOOKS` "admin only") and `.env.example`.
- [ ] **Step 4: Run them to see them pass.** Expected: PASS.
- [ ] **Step 5: Full suite once.** Expected: PASS.
- [ ] **Step 6: Commit**
  ```bash
  git add server.js test/reminders.test.js test/decks.test.js README.md .env.example
  git commit -m "Private reminder addresses for the admin only; picture limits per account and for a full disk

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 8: The live preview numbers

**Files:**
- Modify: `server.js` (`/api/stats` line 1830 split into a function; new `/api/preview` before the `/api` 404 handler)
- Test: `test/preview.test.js`

**Interfaces:**
- Consumes: Task 5 `adminUserId()`.
- Produces: `statsFor(userId, now, tz) → { totalCards, newCards, newToday, learningNow, dueNow, reviewsToday, totalReviews, accuracy, streak, sparkline }` (exactly today's `/api/stats` reply, which now calls it); `previewNumbers(now = Date.now()) → { streak, totalCards, dueToday, reviewsToday, accuracy, reviewsPerDay }` (P16); `GET /api/preview` with no sign-in, `Cache-Control: public, max-age=60`, served from a 60-second in-memory copy.

- [ ] **Step 1: Write the failing tests** in `test/preview.test.js`:
  - `visitors get the admin's numbers and nothing else`: the admin makes deck `Zqxdeck`, a sub-deck `Zqxsub`, card front `Zqxfront`, back `Zqxback`, exam `Zqxexam`, answers the card once; a client with no cookie → 200; `Object.keys(json).sort().join()` equals `'accuracy,dueToday,reviewsPerDay,reviewsToday,streak,totalCards'`; `totalCards === 1`, `reviewsToday === 1`, `reviewsPerDay.length === 30`, `reviewsPerDay[29] === 1`, `streak === 1`, `accuracy` is 0 to 100 or null; the reply text does not match `/Zqx/`; `Cache-Control` is `public, max-age=60`; no `Set-Cookie`.
  - `another account's study never shows`: a user makes 3 cards and answers them → preview `totalCards` still 1.
  - `kept for 60 seconds`: the admin answers again → preview `reviewsToday` still 1.
  - `zeros before the admin's first sign-in`: fresh server → `totalCards 0`, `reviewsPerDay` 30 zeros, `accuracy null`.
  - `/api/stats is unchanged`: a user's `/api/stats` has the same ten keys as before and `sparkline.length === 14`.
- [ ] **Step 2: Run them to see them fail** (`… test/preview.test.js`). Expected: FAIL (404).
- [ ] **Step 3: Implement** `statsFor`, `previewNumbers` (30 study days from `Scheduler.addStudyDays`, in the time zone of P16) and the route.
- [ ] **Step 4: Run them to see them pass.** Expected: PASS.
- [ ] **Step 5: Full suite once.** Expected: PASS.
- [ ] **Step 6: Commit**
  ```bash
  git add server.js test/preview.test.js
  git commit -m "Live preview: the admin's study numbers for visitors, numbers only

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

### Task 9: The page: preview front page, sign-in and waiting cards, account settings; README

**Files:**
- Create: `public/account-page.js` (UMD like `public/csv.js`)
- Modify: `public/index.html` (script tag for `account-page.js` before `app.js`), `public/app.js` (state lines 1-26; `A.login`, `A.register`, `A.logout`, `A.changePassword`, `A.deleteAccount` lines 911-1040; `A.restoreBackup` line 1267; restore modal lines 835-850; `signedOut` line 1613; `viewAuth` line 2023; `buildMenu` line 2093; settings Account section lines 3571-3600; `render` views line 4004; boot lines 4443-4455; `reviewSync.load` call line 1871), `public/app.css` (auth styles lines 389-406 become preview and card styles)
- Modify: `README.md` (env table, *Linking to Tidal and Notes*, remove `reset-password`, add *Signing in*)
- Test: `test/account-page.test.js`

**Interfaces:**
- Consumes: `/api/me`, `/api/preview`, `/api/logout`, `/auth/start?via=…`, `DELETE /api/account` `{ confirm }`, `POST /api/account/restore` `{ confirm, backup }`.
- Produces (`public/account-page.js`, global `AccountPage` in the browser):
  - `signinMessage(search) → string | null`: `?signin=failed` → `'Signing in didn’t finish. Try again.'`; anything else (including `cancelled`) → null.
  - `waitingText(name) → string`: exactly `Thanks for signing up, ${name}. New sign-ups require admin approval. You will be signed in automatically once your account has been approved. In the meantime, you can view the live preview.`
  - `SIGN_IN = [{ via: 'password', label: 'Sign in with Tidal' }, { via: 'google', label: 'Continue with Google' }, { via: 'signup', label: 'Create a Tidal account' }]`, `SIGN_IN_LINE = 'GetFlashed uses your Tidal account.'`, `PREVIEW_LABEL = 'Live preview · read only'`, `WAIT_POLL_MS = 30000`.
  - `adoptLegacyAnswers(storage, account) → number` (P19): for `role === 'admin'`, appends every queue under `gf.pendingAnswers.<digits>` to `gf.pendingAnswers.<account.id>` (skipping a `clientId` already there), removes the legacy keys and returns how many answers moved; for anyone else returns 0 and touches nothing. Wrapped in try/catch: storage that throws returns 0.
- Page behaviour: boot calls `/api/me`; `account: null` → view `preview` (header "GetFlashed" and `PREVIEW_LABEL`, the five numbers as tiles with the labels Study streak, Total cards, Due today, Reviews today, 7-day accuracy, a 30-day bar chart drawn with the stats page's `roundedBar`/`niceTicks` and a `vizTable` for screen readers, and the sign-in card in place of the deck list: three `<a href="/auth/start?via=…">` buttons from `SIGN_IN` and `SIGN_IN_LINE`, with `signinMessage(location.search)` above them; the query string is then removed with `history.replaceState`); status `pending` → the same view with the waiting card (`waitingText(displayName)`) in the sign-in slot and `/api/me` checked every `WAIT_POLL_MS`, opening the app once `approved`; `approved` → `adoptLegacyAnswers(localStorage, account)`, then `reviewSync.load(account.id)` and `loadHome()`. Sign out posts `/api/logout`. The menu and Settings say `Signed in as ${displayName} (${username}) through Tidal` with a "Manage your account in Tidal" link to `tidalUrl`; the password fields, `changePassword`, `viewAuth`, `authMode`, `authError`, `signupOpen` and every `/api/auth/` call go. "Delete account…" becomes "Delete my GetFlashed data…", asking for the word DELETE (`ui.confirm` with a text input) and explaining that the Tidal account stays. The restore modal asks for the word RESTORE instead of the password; on `Sign in again to restore.` it shows that text with a "Sign in again" link to `/auth/start?via=password`. Any 401 from the API returns to the preview view.

- [ ] **Step 1: Write the failing tests** in `test/account-page.test.js`:
  - `sign-in messages`: `'?signin=failed'` → the exact string; `'?signin=cancelled'`, `''`, `'?signin=<b>'` → null.
  - `the waiting card's words`: `waitingText('Sam')` equals the exact sentence above.
  - `legacy answers go to the admin only (Review Focus 4)`: a `Map`-backed storage with `gf.pendingAnswers.1` holding 2 answers and `gf.pendingAnswers.<uuid>` holding 1 (one shared `clientId`): a `user` account → 0, keys unchanged; the admin → 1 moved, the new key holds 2 answers, `gf.pendingAnswers.1` removed; a storage whose `getItem` throws → 0.
  - `the page no longer handles passwords`: `public/app.js` text has no `/api/auth/`, no `current-password`, no `new-password`, no `signupOpen`; it contains `/api/me`, `/api/preview`, `/api/logout`, `/auth/start?via=` and `Delete my GetFlashed data`. `public/index.html` loads `/account-page.js` before `/app.js`.
- [ ] **Step 2: Run them to see them fail** (`… test/account-page.test.js`). Expected: FAIL.
- [ ] **Step 3: Implement** `public/account-page.js`, the page changes and the CSS in GetFlashed's current look (its accent and surfaces; the cards reuse `.auth-box` sizing). No inline scripts or styles (CSP). README: env table per section 13.1 for GetFlashed (add `TIDAL_PUBLIC_URL`, `TIDAL_APP_KEY`, `TIDAL_ADMIN_ACCOUNT_ID`, `SUMMARY_KEY`; remove `ALLOW_SIGNUP`, `TIDAL_SYNC_KEY`, `TIDAL_SYNC_USER`), a short *Signing in* section (through Tidal, waiting accounts, sessions, the restore rule), *Linking to Tidal and Notes* rewritten per account.
- [ ] **Step 4: Run them to see them pass.** Expected: PASS.
- [ ] **Step 5: Full suite once.** Expected: PASS (`security.test.js`' "page has no inline scripts" covers the new page).
- [ ] **Step 6: Look at it.** Start one server with a fake Tidal (as in the tests) on a free port, open `/` signed out, signed in as a waiting account and as the admin, and save screenshots for Nathaniel; change nothing live.
- [ ] **Step 7: Commit**
  ```bash
  git add public/account-page.js public/index.html public/app.js public/app.css README.md test/account-page.test.js
  git commit -m "Front page: live preview with the Tidal sign-in card; account settings without passwords

  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
  ```

---

## Self-review

- Spec coverage: 5.2 and 13.2 (Task 3); 5.3 grants per account (Tasks 3, 6); 5.4 sessions and checks (Tasks 3, 4); 5.5 sign-up and waiting card (Tasks 4, 9); 6.1 per-account rounds, 30 days, isolation, action checks, timer (Task 6); 6.3 column, removals, Delete my GetFlashed data, summary, migration, restore, webhooks, pictures (Tasks 2, 3, 5, 7); 6.4 (Task 5); 7 preview and card (Tasks 8, 9); 9 his data (Tasks 2, 3: old-version round trip, saved AI key, real database fingerprints); 13.1 env (Tasks 2, 3, 5, 6, 9); 13.4 (Tasks 3, 8). Out of scope as asked: Tidal, Notes, CT 105, the bench's browser tests.
- Names used across tasks: `startFakeTidal`, `signedIn`, `signIn`, `startServer(env, dir, { tidal, root })`, `tidal` client with `token`/`account`/`call`/`deletedAccounts`, `endedReason`, `upsertTidalUser`, `endAccountSessions`, `deleteUserData`, `isAdmin`, `adminUserId`, `checkAccount`, `accountGate`, `createTidalSync({ client, grantFor, onEnded })`, `hasGrant`, `statsFor`, `previewNumbers`, `AccountPage` helpers: each defined once in the task that produces it.
