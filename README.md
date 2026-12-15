# GetFlashed

A personal flashcard notebook: decks and sub-decks, basic, reverse and cloze cards with pictures and Markdown + LaTeX, FSRS spaced repetition, exam countdowns that pace your studying, stats, reminders, Anki and spreadsheet import, and optional AI card generation from your notes. Node.js + Express + SQLite, with a single-page frontend in `public/`.

## Run it

Requires Node.js 22.13 or newer; 22.15 or newer (24 recommended) to import current Anki packages, which are compressed with zstd.

```bash
npm install
npm run setup      # creates .env with fresh secrets (only needed once)
npm start          # http://127.0.0.1:3000
```

`npm test` runs the test suite: unit tests for the scheduler, optimiser, CSV reader and webhooks, plus integration tests that each start a real server on a throwaway database (the AI providers and reminder services are faked, so no keys or network are needed).

Two groups of tests skip themselves when what they need isn't there. The 7 tests of syncing with the real Tidal need Tidal's source at `../tidal`, or wherever `TIDAL_SRC` points. One more test, which upgrades a copy of the real database, needs Tidal too and `../bench/data/getflashed/data.db`, the copy that `copy-live.sh` in the study-bench repo makes (real data, never committed). Everything else runs without them.

### Upgrading a database from before May 2026

If you have a database written by the old version (before May 2026), put it at `data/data.db` before the first start. `data/` is git-ignored, so none comes with the code. On first start the server:

- **removes the session secret and encryption key** that the old version stored inside the database, plus the old sessions;
- **deletes the saved AI API key**, because it was readable by anyone with a copy of the database. Revoke it in the Anthropic console, create a new one, and add it in Settings;
- saves a copy of the database to `data/backups/pre-migration-…db`, then upgrades it to the current schema. Decks, cards, exams and review history are kept; every card becomes a basic note, and reviewed cards get an FSRS memory state from their history.

Your existing password still works and is upgraded to a stronger hash the first time you sign in.

### Forgot your password?

On the machine running the server:

```bash
npm run reset-password                 # lists the accounts
npm run reset-password -- <username>   # asks for a new password (twice, not shown)
```

It edits the database directly, so it works whether or not the server is running. It also signs out any sessions that were still signed in.

## Cards

What you write is a *note*; the cards made from it are what you study, each with its own schedule.

- **Basic:** one card, front → back.
- **Basic + reverse:** two cards, front → back and back → front.
- **Cloze:** hide parts of a sentence with `{{c1::answer}}` or `{{c1::answer::hint}}`. Each number becomes its own card, and every cloze with that number is hidden on it. In the editor, select some text and press Ctrl/⌘+Shift+C to wrap it (add Alt to reuse the last number). The *Extra* field is shown with the answer.
- Cards from the same note (*siblings*) are never shown in the same session: once one has been answered, the others wait until the next day.
- **Tags** (space-separated) can be filtered in the card list and found by search.
- In the card list, each note is one row with a status for each of its cards. Select notes to practise just those, move, **suspend** (left out of studying until unsuspended), **bury** (hidden until tomorrow), reset or delete them.
- Bulk add treats any line containing a cloze as a cloze note; the other lines can be basic or basic + reverse.
- **Pictures:** paste or drop an image into a card (or use *Image…* in the editor). PNG, JPEG, GIF and WebP up to 5 MB each, within a per-account quota (`MEDIA_QUOTA_USER_MB`, and `MEDIA_QUOTA_MB` for the admin). They're stored in the database, so backups include them, and only you can see them. Images no card uses any more are deleted after a day.
- **Maths:** `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` on their own line.

## Decks inside decks

A deck can sit inside another (*Sub-deck* on a deck page, or *Inside* when editing a deck). Studying or practising a deck includes everything inside it, and its counts add up its sub-decks. A sub-deck studies for its parent's exam unless it has its own. Deleting a deck deletes the decks inside it. The home page shows the tree.

## How studying works

- **New cards** are introduced up to a daily limit per deck (20 by default; change it in Settings). They're never counted as "due".
- **Learning:** a new card comes back after 1 and 10 minutes before it graduates.
- **Reviews** are scheduled with [FSRS](https://github.com/open-spaced-repetition/fsrs4anki/wiki/The-Algorithm), the algorithm Anki uses. It tracks how stable each memory is and brings a card back when your chance of remembering it falls to your **target recall** (90% by default; change it in Settings). A forgotten card relearns for 10 minutes, then starts again with a shorter interval.
- **Personal scheduling:** after 400 reviews, Settings → *Optimise for me* fits FSRS to your own answers. It runs in the background and only keeps the result if it predicts your recall better on cards it didn't fit to.
- **Exams:** link a deck to an exam and its reviews are brought forward to land no later than the day before. Its daily new-card limit also rises when needed, so every card has been started by then: at least *cards still new ÷ study days left*. The deck page shows the pace ("~12 new cards a day to be ready by Tue 3 Nov").
- **Exam prep** opens a week before an exam (on the deck page and the Exams page): a practice session of the studied cards you're least likely to remember on the day, ranked by their predicted recall at the exam's start time.
- A **study day** starts at 04:00 in your own time zone, so late-night sessions count towards the right day and your streak.
- **Practice** (Practice all, Reverse, Retry missed) lets you go over cards without changing when they're due.
- **Quiz** (on a deck page): multiple choice, picking each answer from four (the others come from the deck's other cards). It's practice, so it doesn't change the schedule.
- **Type answers** (the *Type* button while studying, or **T**): type each answer before revealing it, and see letter by letter how it compares (case and accents don't count). The grade it earned is highlighted.
- **Read aloud** (or **R** for the current side): reads each side as it appears, using the browser's voices. Set the language of a deck's fronts and backs in its Edit dialog; sub-decks use their parent's.
- **Explain this answer** (or **X**, after revealing a card): asks your AI provider for a short explanation of why the answer is right.
- Answers are saved in the background. If the connection drops, they wait in the browser and are sent once it's back.
- While studying, **Z** undoes the last answer and **E** edits the current card. Press **?** anywhere for all keyboard shortcuts.
- Deleting decks, cards or exams can be undone for a few seconds from the message that appears.

## Stats

The **Stats** page (header, or **g s**) shows a year of daily activity, your current and longest streak, how much you remembered each week against your target, reviews due over the next 30 days, how you used the four buttons, time studied, a table per deck, and the cards you forget most. Each chart can also be shown as a table.

## Generating cards with AI

*Generate with AI* on a deck page turns notes, a topic, or a PDF, Word or text file into cards you review before adding. For a PDF you can pick a page range (one chapter, say). Generated cards that look like ones already in the deck (or each other) are marked and left unticked. Add an Anthropic or OpenAI key in Settings first.

## Importing and backing up

Menu → **Import…** (or Settings → *Import or restore…*) takes any of these:

- **Anki** packages (`.apkg`, `.colpkg`), old and new formats. Decks named `A::B` become sub-decks, notes become basic, reverse or cloze cards with their tags, and pictures come across (sounds don't). Tick *Keep Anki's scheduling* to bring each card's due date, memory state and review history too; otherwise every card starts new.
- **Spreadsheets** (`.csv`, `.tsv`, `.txt`): choose the separator (or let it detect comma, tab or semicolon), which columns are the front, back and tags, and whether the first row is headings, with a live preview. Rows with `{{c1::…}}` in the front become cloze cards.
- **A deck exported from GetFlashed** (`.json`, from a deck page's *Export*).
- **A full backup** (`.json`, from Settings → *Download a full backup*): one file with everything in your account (decks, cards and their schedules, history, exams, pictures and study settings). Restoring one asks for your password and **replaces** everything in the account; the server copies its database to `data/backups/pre-restore-…db` first.

## Reminders

Settings → *Reminders* sends a message every day at a time you choose (what's due, new cards, and exams in the next two weeks), and one the day before each exam. It works with:

- **[ntfy](https://ntfy.sh)** (recommended): install the app, subscribe to a topic with a long, hard-to-guess name, and paste its address (e.g. `https://ntfy.sh/your-topic`). A self-hosted ntfy works too; if it's on your own network, set `ALLOW_PRIVATE_WEBHOOKS=true` (admin only).
- **Discord** (a channel webhook URL) or **Slack** (an incoming webhook URL).

*Send a test* checks it straight away. The address is stored encrypted with `DATA_KEY`. The server only sends to http(s) addresses, doesn't follow redirects, gives up after 10 seconds, and refuses addresses on private networks unless you allow them. Set `PUBLIC_URL` and messages link back to the app. Days are counted in the time zone of the browser you saved the setting from.

Each exam on the Exams page also has **Add to calendar**: an `.ics` file for any calendar app, with an alert the day before.

## Configuration

Set these in `.env` (see `.env.example`) or as environment variables.

| Variable | Default | Meaning |
|---|---|---|
| `SESSION_SECRET` | *(required)* | Signs session cookies. Changing it signs everyone out. |
| `DATA_KEY` | *(required)* | 64 hex chars; encrypts saved API keys and reminder addresses. If you lose it, they must be re-entered. |
| `HOST` | `127.0.0.1` | Interface to listen on. Keep localhost when using a tunnel; `0.0.0.0` exposes the app to your network. |
| `PORT` | `3000` | |
| `DATA_DIR` | `data` | Folder holding `data.db`. |
| `ALLOW_SIGNUP` | *(unset)* | Unset: only the first account can be created. `true`: anyone can sign up. `false`: nobody can. |
| `BACKUP_DIR` | `data/backups` | Where automatic and manual backups go. |
| `BACKUP_KEEP` | `14` | Daily backups to keep. `0` turns automatic backups off. |
| `MEDIA_QUOTA_MB` | `200` | Space the admin's pictures may take up. |
| `MEDIA_QUOTA_USER_MB` | `25` | Space each other account's pictures may take up. |
| `MIN_FREE_DISK_MB` | `1024` | New pictures are refused for every account but the admin while the data disk has less than this free (pictures are kept in `data.db`). |
| `PUBLIC_URL` | *(unset)* | The address you reach the app at, e.g. `https://cards.example.com`. Reminders and calendar files link to it. |
| `ALLOW_PRIVATE_WEBHOOKS` | *(unset)* | `true` lets the admin's reminders go to addresses on private networks, such as an ntfy server on your homelab. No other account can, whatever this is set to: the server makes those requests itself. |
| `ANTHROPIC_MODEL` / `OPENAI_MODEL` | `claude-haiku-4-5` / `gpt-4o-mini` | Models used by "Generate with AI" and "Explain this answer". |
| `ANTHROPIC_SUMMARY_MODEL` | `claude-sonnet-5-5` | Anthropic model for the AI summary of a note in Notes only (it reads pictures and handwriting). Must accept images and the `effort` setting. OpenAI accounts use `OPENAI_MODEL` for it. |
| `ANTHROPIC_API_URL` / `OPENAI_API_URL` | the providers' official URLs | Only needed for a proxy (the tests point these at a fake). |
| `TIDAL_URL` | *(unset)* | Where Tidal answers, e.g. `http://127.0.0.1:8790`. Syncing with Tidal is off unless this and `TIDAL_SYNC_KEY` are set. See *Linking to Tidal and Notes*. |
| `TIDAL_SYNC_KEY` | *(unset)* | The key Tidal was given. Notes sends it too, to ask for an AI summary. |
| `TIDAL_SYNC_USER` | *(unset)* | The username to sync. The first account if not set. |
| `TIDAL_SYNC_EVERY_MS` | `15000` | How often a sync round runs, in milliseconds. |

Keep `.env` private. It's git-ignored, and it should not go in the same backup as `data/`.

## Linking to Tidal and Notes

Tidal (which times study) and Notes are separate apps. GetFlashed talks to Tidal only when `TIDAL_URL` and `TIDAL_SYNC_KEY` are set, using the key Tidal was given. Only one account syncs: `TIDAL_SYNC_USER`, or the first account if that isn't set. A sync round runs every 15 seconds (`TIDAL_SYNC_EVERY_MS`).

- **Subjects.** Top-level decks stay in step with Tidal's subjects, names and colours, and so with Notes. Decks inside them are topics that only GetFlashed knows. If a subject is deleted elsewhere, its deck goes only if it has no cards; otherwise it stays as an ordinary deck.
- **Exams and coursework.** The Exams / Coursework page is kept in step with Tidal, which holds the master list. The newest edit wins in either app, and a deletion in either one sticks.
- **Study timer.** Starting a study session starts Tidal on that deck's subject; the pill pauses, resumes and ends it, and a *Studying?* card offers to start it. These go through `/api/tidal`, which answers 404 when Tidal isn't set up for the account.
- **AI summaries for Notes.** Notes asks `POST /internal/ai/summary` to summarise a note and its pictures, using the synced account's saved AI key and `ANTHROPIC_SUMMARY_MODEL`. It needs `TIDAL_SYNC_KEY` as a bearer token, and anything that came through the tunnel (it carries `CF-Connecting-IP`) is refused, so Notes has to call it on the same machine.

## Deploying

The live copy runs on CT 105 (on pve2) in `/opt/getflashed`, as the systemd service `getflashed` under its own `getflashed` user. The unit is `deploy/getflashed.service` in this repo, installed as `/etc/systemd/system/getflashed.service`. It runs `server.js` with the Node in `/opt/node24` and restarts it if it stops. It also passes `--expose-gc`, so memory is handed back straight after each AI summary for Notes: those requests can be about 10 MB each, and the container has 512 MB. Secrets and settings (`DATA_DIR`, `PORT`, `HOST`, `PUBLIC_URL` and so on) are in `/opt/getflashed/.env`, which isn't in the repo. The app listens on port 3005 and is reached through the `websites` Cloudflare Tunnel, which CT 105 shares between its sites.

### Updating

Use `deploy.sh` in the study-bench repo (`~/work/bench` on CT 109): `deploy.sh getflashed --dry-run` shows what would change and changes nothing, and `deploy.sh getflashed` does it. It refuses unless this checkout is clean, on `main` and level with `main` on GitHub. It backs up `/opt/getflashed`, copies the code across (never `.env` or `data/`), runs `npm ci --omit=dev` there if `package-lock.json` changed, and prints the restart and rollback commands. It never restarts anything, so restart the service yourself (`systemctl restart getflashed` on CT 105). Files in `public/` are served as soon as they are copied, before the restart. It doesn't copy the unit: after changing `deploy/getflashed.service`, install it by hand and run `systemctl daemon-reload`. The study-bench README has the details.

### Somewhere else

You need Node 22.13 or newer (24 recommended), the code in a folder the service user can read, `npm ci --omit=dev` run in it, a `.env` (`npm run setup` makes one with fresh secrets; add `PORT`, `DATA_DIR` and `PUBLIC_URL`), and a service that runs `node server.js` as that user, such as `deploy/getflashed.service` with its paths changed. Leave `HOST` at `127.0.0.1` and put a tunnel or reverse proxy in front of it. The server trusts `X-Forwarded-*` and `CF-Connecting-IP` only from localhost, which is where such a proxy connects from. Cookies are marked `Secure` automatically when requests arrive over HTTPS.

## Backups

- **Automatic:** while the server runs, it writes one complete copy of the database per day to `data/backups/daily-YYYY-MM-DD.db` and keeps the last 14.
- **On demand:** `npm run backup` writes `data/backups/manual-….db`. It's safe to run while the server is up. It leaves out saved AI keys and sign-in sessions.
- **Your account as one file:** Settings → *Download a full backup* (see *Importing and backing up*). It's independent of the server, so it can be restored into a fresh install.
- **Off the machine:** copy the `backups` folder somewhere else (cloud storage, another disk) now and then, and keep it private. Backups hold your cards and each account's password hash, and the reminder address encrypted with `DATA_KEY`, which isn't in them. The daily copies are complete, so they also hold saved AI keys, encrypted the same way, and sign-in sessions.
- **Restoring the database:** stop the server, replace `data/data.db` with a backup file (and delete `data.db-wal` and `data.db-shm` if present), then start it again.

Don't copy `data/data.db` by itself while the server is running. Recent changes live in `data.db-wal` until they're merged, so a lone `data.db` can be missing them. The backup files above are always complete.

## Security notes

- Browser libraries (marked, DOMPurify, KaTeX, PDF.js, mammoth) are served from `node_modules` rather than a CDN, under a strict Content-Security-Policy. Card HTML (including Anki imports) is sanitised with DOMPurify before it's shown.
- Pictures are only served to the account that added them, with their type checked from the file's contents (no SVG).
- Anki packages and backups are read in memory with size limits; nothing from inside them is written to disk under its own name.
- Reminder addresses can't be used to reach the server's own network (see *Reminders*).
- `npm audit` reports a moderate issue in `sprintf-js`, pulled in by mammoth's command-line tool. That code isn't used by the server or shipped to the browser (only `mammoth.browser.min.js` is), and no fixed version exists.
- `test/security.test.js` covers the hardening: headers, CSRF, session fixation, rate limits, input limits, sign-up policy, crash resistance, and removal of old secrets.
- Settings → Account lets you change your password (which signs out other devices), sign out other devices, or delete your account and everything in it.
