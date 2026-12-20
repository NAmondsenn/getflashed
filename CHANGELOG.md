# Changelog

All notable changes to GetFlashed are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0] - 2026-12-20

The first release of GetFlashed on GitHub, and a refresh of the original site (1.1.0). GetFlashed is now one of four study apps around Tidal and depends on Tidal alone: accounts come from Tidal, top-level decks are Tidal's subjects, exams and coursework are shared with it, Tidal's study timer runs from the page, and the AI features use each account's own key through Tidal. A database from the original site upgrades on the first start of this version, and the admin's account keeps its decks, cards and history.

### Added

#### Tidal

- Sign-in through Tidal, with Google when Tidal offers it, using an authorisation code flow with PKCE and a grant for each account. New accounts wait for approval in Tidal, with a waiting card that opens the app once they are approved.
- Sessions ended when Tidal ends an account's access (its password changed or reset, *Sign out everywhere*, or the account declined or deleted), checked at most once a minute for each account in use.
- Top-level decks kept in step with Tidal's subjects, names and colours both ways, for every approved account used in the last 30 days; each can have one of 12 colours.
- Exams and coursework kept in step with Tidal, both ways, the newest change winning and deletions sticking.
- Tidal's study timer in the page: *Start Tidal*, *Switch to*, *Pause*, *Resume* and *End session*, with today's study against the goal and the last five sessions. A session on one deck starts it by itself, and activity in the page keeps Tidal's auto-pause away.
- The Studying? card, which offers to start the timer after steady work with it off.
- `POST /internal/tidal/cards`, through which Tidal passes on the cards Blank makes, open only with GetFlashed's key and never through the tunnel.
- Removal of an account's data seven days after Tidal deletes it, never the admin's.

#### Exams and coursework

- Coursework beside exams on the Exams page (*Exams / Coursework*), each piece with a due date and time.
- An optional subject (a top-level deck) on each exam or piece of coursework, shown on it and in Tidal.
- A tick that marks coursework *Completed*, after which it gets no reminder or calendar alert.
- Day-before reminders for coursework ("Due tomorrow: …").

#### Studying

- *Quiz me* on the home page: 20 multiple-choice questions from all decks, as practice.

#### Interface

- A demo of the real app for signed-out visitors, with three made-up decks, exams and coursework to browse and study, saved nowhere.

#### Operations

- A systemd unit, `deploy/getflashed.service`.
- `MEDIA_QUOTA_USER_MB`, the picture limit of every account but the admin's, and `MIN_FREE_DISK_MB`, below which only the admin can add pictures.
- `TIDAL_SYNC_EVERY_MS`, how often a round of syncing with Tidal runs.
- Page links that carry a hash of each file, served with `no-cache`, so that a new version reaches every browser at once.
- Checks on GitHub Actions: the tests on Node 22 on every push and pull request, and `npm audit` of the server's packages on every push, every pull request and every week.

### Changed

- A new dark design: Decks, Stats and Exams tabs in the header, in a bar at the bottom on phones; a home page with *Study all decks*, the week's numbers, *Coming up* and the decks as rows; a deck page with *Study*, *Quiz* and a *More* menu; and a page that grows with the window on wide screens.
- Accounts are Tidal's: names come from Tidal, and the name, password and sign-in options are changed there.
- Explanations and generated cards are made by Tidal, on the fast tier, with the key the account saved in Tidal.
- Restoring a full backup asks for a sign-in through Tidal in the last 10 minutes instead of the password.
- *Delete my GetFlashed data…*, with DELETE typed, empties the account here instead of deleting it after the password; the account itself is Tidal's.
- `MEDIA_QUOTA_MB` is the admin's picture limit only; every other account has `MEDIA_QUOTA_USER_MB` (25 MB).
- `ALLOW_PRIVATE_WEBHOOKS` lets only the admin's reminders go to addresses on private networks.
- The grade buttons say when a card would come back in words, such as "4 days" instead of "4d".
- Node 22.13 or newer is required, up from 20.12.

### Removed

- Usernames and passwords in GetFlashed, sign-ups (`ALLOW_SIGNUP`) and `npm run reset-password`: people sign in through Tidal.
- Each account's own AI key and the choice of Anthropic or OpenAI, with `ANTHROPIC_API_URL`, `ANTHROPIC_MODEL`, `OPENAI_API_URL` and `OPENAI_MODEL`: Tidal makes the AI calls. Keys saved by the original site are emptied on the first start.
- The pm2 configuration, `ecosystem.config.cjs`: GetFlashed runs as a systemd service.
- `TIDAL_SYNC_KEY`, `ANTHROPIC_SUMMARY_MODEL` and `SUMMARY_KEY`, settings of unreleased builds between 1.1.0 and this release.

### Security

- GetFlashed no longer asks for or checks passwords. The sign-in state is held in a signed cookie for 10 minutes and used once, the state and keys are compared in constant time, and every sign-in starts a new session id.
- Tidal grants encrypted with AES-256-GCM under `DATA_KEY`, like reminder addresses.
- The route Tidal calls refused to anything that came through the tunnel, and to any request without GetFlashed's key.
- Reminder connections never shared between accounts.
- The size limit of a restore set by the account's own picture limit, and kept at 100 KB without a recent sign-in.
- The Content Security Policy allows style attributes (`style-src-attr 'unsafe-inline'`) for KaTeX's output and the page's own icons; card content loses its style attributes, and style elements stay blocked.

## [1.1.0] - 2026-10-16

Not released on GitHub. The original site, hardened and extended:

- Secrets moved out of the database into `.env` (`npm run setup`), input and rate limits, scrypt password hashes, a Content Security Policy with the browser libraries served by the app, the server on `127.0.0.1` by default, sign-ups controlled by `ALLOW_SIGNUP`, `npm run reset-password` and a pm2 configuration.
- FSRS scheduling with a personal fit, exam pacing and Exam prep.
- Cards written as notes (basic, reverse and cloze), tags, suspending and burying, sub-decks and pictures.
- The Stats page, Anki and spreadsheet imports, full account backups, typed answers, quizzes, reading aloud, AI explanations, reminders through ntfy, Discord or Slack, and calendar files.

## [1.0.0] - 2026-10-16

Not released on GitHub. The original site: accounts with a username and password, decks of front and back cards with bulk add and deck files in and out, four grades on an ease-based schedule, stats and search, exams with countdowns linked to decks, and AI cards from notes or a topic on each account's own Anthropic or OpenAI key. Express 4 and SQLite.

[2.0.0]: docs/release-notes/v2.0.0.md
