# GetFlashed

GetFlashed is a self-hosted flashcard app for the browser. Cards are written as notes (basic, basic and reverse, or cloze) with Markdown, LaTeX maths, pictures and tags, kept in decks inside decks, and brought back by FSRS scheduling just before they would be forgotten. Exams and coursework count down on a page of their own and pace the decks linked to them, and there are stats, daily reminders, Anki and spreadsheet imports, full backups and cards made by AI. GetFlashed is one of four study apps around Tidal and depends on Tidal alone: people sign in through it, each top-level deck is one of its subjects, exams and coursework are shared with it, the study timer is Tidal's, and the AI features use the key each account saved in Tidal. The page is plain JavaScript with no build step; the server is a single Node process with Express, keeping everything in one SQLite database.

**Version 2.0.0**, the first release on GitHub. See [CHANGELOG.md](CHANGELOG.md) and the [release notes](docs/release-notes/v2.0.0.md).

## Highlights

- **Cards written as notes.** Basic, basic and reverse, and cloze notes with Markdown, LaTeX maths, pictures and tags, in decks inside decks. Bulk add takes a whole list at once.
- **FSRS scheduling.** The algorithm Anki uses, aiming at a target recall of your choice, with a study day that starts at 04:00 in your own time zone and a fit to your own answers after 400 reviews.
- **Exams and coursework.** Countdowns, decks paced to be ready in time, Exam prep in the final week, calendar files, and coursework ticked off when it is done.
- **Many ways to study.** Due cards, practice, reversed cards, missed cards again, multiple-choice quizzes, typed answers, reading aloud and AI explanations.
- **Stats.** A year of activity, streaks, a 30-day forecast, how much you remembered each week, the answer buttons, a table of decks and the cards you forget most.
- **Imports and backups.** Anki packages, spreadsheets and deck files in; a full backup of an account out and back in; a daily copy of the database on the server.
- **Built around Tidal.** Sign-in through Tidal, top-level decks in step with Tidal's subjects, exams and coursework shared both ways, Tidal's study timer in the page, and AI on the account's own key.
- **Small and self-contained.** A plain JavaScript page with no build step, an Express server on SQLite, every script served by the app itself, and a Content Security Policy on the page.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Deployment](#deployment)
- [Testing](#testing)
- [Project structure](#project-structure)
- [API overview](#api-overview)
- [Security and privacy](#security-and-privacy)
- [Versioning](#versioning)

## Features

The page has three sections, Decks, Stats and Exams, as tabs in the header; on a phone they move to a bar at the bottom. The header also has search and a menu with *Manage your account in Tidal*, *Import…*, *Settings*, *Keyboard shortcuts* and *Sign out*. Every account has its own decks, kept apart from everyone else's. Shortcuts are written here as on Windows and Linux; on a Mac, ⌘ takes the place of Ctrl, and ⌥ of Alt. Press ? anywhere for the full list.

### Decks and the home page

- **The home page** says how many cards are ready today across all decks, with *Study all decks* and *Quiz me*: 20 multiple-choice questions from all decks, as practice, offered once the decks hold four cards or more. Beside them are this week's reviews, the streak and totals, *Coming up* (the next three exams and coursework) and *Your decks*: each top-level deck with its colour, description, counts of cards, new and due, a bar of how much of it has been studied, and *Study*, with its sub-decks as smaller rows below it.
- **Decks inside decks.** *Sub-deck* on a deck page, or *Inside* in a deck's dialog, puts one deck inside another. Studying, practising or quizzing a deck includes everything inside it, and its counts add up its sub-decks. Deleting a deck deletes the decks inside it.
- **Subjects.** Top-level decks are subjects: each can have one of 12 colours, and its name and colour stay in step with Tidal (see [Studying with Tidal](#studying-with-tidal)).
- **A deck's dialog** also holds its description, its *Linked exam* (an upcoming exam, not coursework) and the languages its fronts and backs are read aloud in. Sub-decks use their parent's exam and languages unless they have their own.
- **A first deck.** With no decks yet, the home page offers *Create a deck*, *Try a sample deck* (ten cards on how GetFlashed works) and an import.
- **Search** (Ctrl+K) finds decks and cards by their text, whatever the case and accents: up to 10 decks and 30 cards.

### Cards

- **Notes and cards.** What you write is a note; the cards made from it are what you study, each with its own schedule. *Basic* makes one card, and *Basic + reverse* two, front to back and back to front. *Cloze* hides parts of a sentence written as `{{c1::answer}}` or `{{c1::answer::hint}}`: each number becomes a card of its own, and an optional *Extra* is shown with the answer. In the editor, Ctrl+Shift+C wraps the selection in a cloze with the next number (with Alt as well, the highest number already used). *Add & continue* keeps the dialog open for the next card, and Ctrl+Enter saves.
- **Siblings.** Cards of the same note are never studied on the same day: once one has been answered, the others wait until tomorrow, and a new card waits while a sibling is due.
- **Formatting.** Markdown, such as bold, italic, code, lists and links, and maths drawn with KaTeX: `$…$` or `\(…\)` within a line, `$$…$$` or `\[…\]` on lines of their own.
- **Pictures.** Paste or drop a picture into a card, or choose one with *Image…* in the editor: PNG, JPEG, GIF or WebP, up to 5 MB each, within the account's limit (see [Storage and the picture limits](#storage-and-the-picture-limits)). Pictures are kept in the database, so the backups hold them, and only the account that added them can see them. A picture no card uses is deleted after a day.
- **Tags**, separated by spaces, filter the card list and are found by search.
- **Bulk add** takes one card per line, up to 2,000 at once, with a tab, a dash, a colon, an equals sign or a bar between the two sides (found by itself, or chosen), as *Basic* or *Basic + reverse*, with a preview. A line with a cloze in it becomes a cloze note.
- **The card list** on a deck page shows each note as one row, with a status for each of its cards, 200 at a time. It can be filtered by text, by status (New, Learning, Due now, Often forgotten, Suspended or Buried) and by tag, and sorted by when cards were added, when they are due, how often they were forgotten, or name. A card forgotten six times or more is marked Leech. Selected notes can be practised, moved to another deck, suspended (left out of studying until unsuspended), buried (hidden until tomorrow), reset to new or deleted.
- **Undo.** A deleted deck, card or exam can be brought back for 6 seconds from the message that appears.

### Studying

- **New cards** are introduced up to a daily limit for each deck, 20 to begin with (Settings, *New cards per day, per deck*, from 0 to 9999). Reviews are never limited.
- **Learning.** A new card comes back after 1 and then 10 minutes before it graduates, and a forgotten card relearns for 10 minutes. When only learning cards are left, one due in the next 20 minutes is shown early.
- **Reviews** are scheduled with FSRS-5, the open-source algorithm Anki uses. It tracks how stable each memory is, and brings a card back when the chance of remembering it has fallen to the target recall (Settings, *Target recall*: 80, 85, 88, 90, 92 or 95%, with 90% recommended). Intervals are spread a little, so that cards don't bunch up, and never pass 100 years.
- **The study day** starts at 04:00 in the browser's own time zone, so a late session counts towards the right day and the streak.
- **Personal scheduling.** After 400 reviews, *Optimise for me*, in Settings, fits FSRS to the account's own answers in the background. It keeps the result only if it predicts a held-back fifth of the cards better than the parameters in use; *Back to standard* undoes it.
- **Grading.** Again, Hard, Good and Easy (or 1 to 4) each show when the card would come back, such as "10 min", "4 days" or "1.5 months".
- **Ways to study.** *Study* takes a deck's due and new cards, and *Study all decks* every deck's. *Practice all* and *Reverse* (the sides swapped), in a deck's *More* menu, go over its cards without changing when they are due, and the end of a session offers to retry the cards missed. *Quiz* asks multiple-choice questions, each answer picked from four taken from the deck's cards, and *Quiz me* asks 20 from all decks. Practice and quizzes leave the schedule alone.
- **While studying**, Space or Enter shows the answer, Z undoes the last answer and E edits the card. R reads the side on show aloud with the browser's voices, in the deck's languages. T turns on typed answers, which are compared letter by letter, ignoring case, accents and punctuation, with the grade they earned picked out. X asks the AI to explain the answer.
- **Answers are saved in the background.** If the connection drops, they wait in the browser, marked with the account that gave them, and are sent once it is back, to that account only.

### Exams and coursework

- **The Exams page** (*Exams / Coursework*) lists exams, each with a date and time, a length, a place and notes, and coursework, each with a due date and time. Every entry counts down, the next one is marked *Next*, and the nearest stand out. An entry can name a subject (a top-level deck), shown on it and in Tidal; that links no deck and changes no schedule. Past entries fold away under *Show N past entries*.
- **Done coursework.** A tick marks a piece of coursework *Completed*. Done coursework gets no reminder and no calendar alert.
- **Pacing.** A deck linked to an exam (in the deck's dialog) schedules its reviews to fall no later than the day before, and raises its daily new cards when it needs to, so that every card has been started by then: at least the cards still new divided by the study days left. The deck page shows the pace, such as "~12 new cards a day to be ready by Tue 3 Nov". Sub-decks study for their parent's exam unless they have their own.
- **Exam prep** opens a week before an exam, on the Exams page and in the deck's *More* menu: practice on the studied cards you are least likely to remember when the exam starts, weakest first, 50 at a time.
- **Calendar files.** *Add to calendar* gives an `.ics` file for any calendar app, with an alert the day before.

### Stats

The Stats page (or g then s) starts with the streak and, for the last 30 days, the answers given, the time studied and the share remembered. Below them are a year of daily activity (26 weeks on a narrow screen); the reviews due in the next 30 days; the share remembered each week for 12 weeks, against the target; how the four buttons were used in the last 30 days, practice left out; a table of decks with their cards (new, young, mature, suspended and due now), the share remembered and the time spent over 30 days; and the 10 cards forgotten most. Every chart can also be shown as a table.

### AI

- **Explain** (X, once the answer shows) asks for a short explanation of the answer, in at most 120 words, and for a word first if the answer looks wrong or incomplete.
- **Generate with AI**, on a deck page, makes 1 to 40 cards (15 to begin with) from notes or a topic. Notes can be typed or pasted, or read in the browser from a PDF, Word, text or Markdown file, up to 120,000 characters; a PDF can be cut to a range of pages. The cards come back for review first: each can be edited or left out, and those that look like cards already in the deck, or like each other, start unticked. *Add to deck* adds the rest.
- **On the account's own key.** Tidal makes both with the Anthropic key the account saved in Tidal's Settings. Until one is saved, they say "Add your AI key in Tidal.", and Settings (*AI card generation*) links to Tidal's settings.
- **Limits.** Explanations, generated cards and reminder tests share a limit of 30 an hour per account, and Tidal keeps a limit of its own. A request waits up to 95 seconds for Tidal.

### Importing, exporting and backups

*Import…* in the menu (or *Import or restore…* in Settings) takes any of these:

- **Anki packages** (`.apkg` and `.colpkg`), old and new formats. Decks named `A::B` become sub-decks, notes become basic, reverse or cloze cards with their tags, and pictures come across (sounds don't). *Keep Anki's scheduling and review history* brings each card's due date, memory state and answers; otherwise every card starts new. Recent Anki versions compress packages with zstd, which needs Node 22.15 or newer on the server.
- **Spreadsheets** (`.csv`, `.tsv` and `.txt`), with a choice of separator (comma, tab or semicolon, found by itself), of the columns for the front, back and tags, and of whether the first row is headings, and a live preview. Rows with a cloze in the front become cloze cards.
- **A deck file** (`.json`) saved with *Export* in a deck's *More* menu: its notes, with their types and tags, but not their schedules.
- **A full backup** (`.json`) saved from Settings (*Download a full backup*): everything in the account, that is its decks, cards and their schedules, the answer history, exams and coursework, pictures and study settings. Restoring one replaces everything in the account, so it asks for RESTORE to be typed and a sign-in through Tidal in the last 10 minutes; otherwise the page says "Sign in again to restore." The server copies its database first. A restore deletes nothing in Tidal, and the subjects, exams and coursework the backup lacks come back from Tidal.

### Reminders

Settings (*Reminders*) sends messages through ntfy, Discord or Slack, at a time of your choice each day (08:00 to begin with):

- **A daily message** with the reviews due, the new cards, and the exams and coursework of the next two weeks. On a day with nothing to say, there is none.
- **The day before**, when ticked, a message for each exam ("Exam tomorrow: …", with its time and place) and each piece of coursework not yet done ("Due tomorrow: …").

For ntfy, subscribe in its app to a topic with a long, hard-to-guess name and paste the topic's address, such as `https://ntfy.sh/<topic>`; for Discord, a channel's webhook address; for Slack, an incoming webhook's. *Send a test* checks it at once, and Settings shows the last failure, if any. Days follow the time zone of the browser the reminders were saved from. The address is stored encrypted with `DATA_KEY`, and Settings shows only its host. With `PUBLIC_URL` set, the messages link back to GetFlashed. Reminders can't go to addresses on a private network, except the admin's when the server allows it (`ALLOW_PRIVATE_WEBHOOKS`).

### Studying with Tidal

Once GetFlashed and Tidal are linked (see [step 6](#6-link-getflashed-and-tidal)), GetFlashed works with Tidal's subjects, exams, timer and settings. It talks to Tidal and to no other app.

- **Top-level decks are subjects.** Every 15 seconds for each approved account that used GetFlashed in the last 30 days, and half a second after one of its decks changes, the server sends Tidal the account's decks and makes the changes Tidal asks for: a subject added in Tidal appears as a new top-level deck, a top-level deck made here becomes a subject, and a rename or a new colour on either side reaches the other. Decks inside a subject are topics that only GetFlashed knows. A subject deleted elsewhere removes its deck here only when the deck has no cards; otherwise the deck stays, as an ordinary deck.
- **Exams and coursework** are kept in step with the account's list in Tidal, in a second round after the decks: the newest change wins on either side, and a deletion on either side sticks (GetFlashed keeps its own deletions until Tidal has taken them, for up to 90 days). The Exams page looks for changes every 10 seconds while it is open.
- **The Tidal button**, in the bottom right corner, appears on a deck page and while studying a deck whose subject Tidal knows, and whenever the timer runs. *Start Tidal* times the deck's subject. While a session runs, the button shows its time and subject, with *Switch to* the open deck's subject when that is another one, *Pause* or *Resume*, and *End session*. Opening it shows Today against the daily goal, the last five sessions and *Open Tidal*. Starting a session on one deck starts the timer on its subject by itself, with the sub-deck's name, and Practice for practice and quizzes, which Tidal shows with the session. Typing, clicking, touching, scrolling and moving the pointer tell Tidal you are there (at most every 30 seconds), so Tidal's auto-pause does not stop a session you are working in.
- **The Studying? card.** With the timer off, steady work (typing, clicking, scrolling or touching) brings up a small card that offers to start the timer for the open deck's subject, to resume a paused session, or to pick a subject. *Not now* stops it asking for 30 minutes, and Tidal quietens the question in its other apps too. In a session over several decks it asks once, as a row in the study view. Whether it asks, and after how many minutes, are Tidal's settings.
- **AI** goes through Tidal, on the account's own key (see [AI](#ai)).
- **Cards from Blank.** Tidal passes on the cards Blank makes for a subject: it adds them to the subject's deck here as basic cards (see [Internal API](#internal-api)).

### Accounts and signing in

There are no passwords in GetFlashed: people sign in through Tidal, and Tidal's admin approves every new account.

- **Signed out**, GetFlashed is a demo of the real app: three made-up decks, with exams and coursework, to browse and study, graded as usual. It runs inside the page with the app's own scheduler: nothing is saved, no account's data is read, and a reload starts again. Anything that needs an account says "Sign in to use this."
- **Signing in.** The sign-in card ("Start making flashcards") offers *Continue with Google* (when Tidal offers Google), *Sign in with Tidal* and *Create an account*, and the header has *Sign in* and *Create an account*. Each sends the browser to Tidal, which checks who the person is and sends the browser back signed in. The steps are in [How GetFlashed and Tidal talk](#how-getflashed-and-tidal-talk).
- **Waiting for approval.** A new account can sign in, but sees the demo with a waiting card until the admin approves it in Tidal. The card checks every 30 seconds and opens the app as soon as the account is approved.
- **Staying signed in.** A session lasts 90 days from its last use.
- **When access ends.** Tidal ends an account's access when its password is changed or reset, on *Sign out everywhere*, and when the account is declined or deleted. GetFlashed asks Tidal about an account in use at most once a minute, and ends every session of an account whose access has ended. While Tidal can't be reached, everyone signed in carries on, and new sign-ins fail until it is back.
- **Signing out.** *Sign out*, in the menu, ends this device's session; *Sign out other devices*, in Settings, ends the account's other sessions in GetFlashed. The name, password and sign-in options are changed in Tidal (*Manage your account in Tidal*).
- **Your data.** *Delete my GetFlashed data…*, in Settings, asks for DELETE to be typed, then empties the account here: decks, cards, history, exams and coursework, pictures and settings, with the reminders turned off. The Tidal account stays, and Tidal is told nothing, so its subjects come back as empty decks at the next sync.
- **Deleted accounts.** Every hour, first 30 seconds after a start, GetFlashed asks Tidal for the accounts it has deleted: their sessions end, and seven days after the deletion their data is removed. The admin's data is never removed.

### Layout and appearance

- **Dark** throughout.
- **Phones**: at 640 pixels wide or less, the tabs move to a bar at the bottom and the home page stacks.
- **Wide screens**: past 1500 pixels across, the whole page grows with the window, until the home page fills nine tenths of the window's height; from 1600 pixels, the home page has two columns.
- **Reduced motion**: with the system's setting for less motion, animations and transitions are cut.
- **Printing** leaves out the Tidal button and the Studying? card.

## Architecture

```mermaid
flowchart LR
    browser["Browser: the GetFlashed page"] -->|"/api with the gf.sid cookie"| server["GetFlashed server (Node, Express)"]
    server --> db[("DATA_DIR/data.db: SQLite")]
    browser -->|"sign-in"| tidal["Tidal"]
    server -->|"/internal with the app key and a grant"| tidal
    tidal -->|"/internal/tidal/cards, never through the tunnel"| server
    server -->|"reminders"| hooks["ntfy, Discord or Slack"]
```

### Front end

- **Plain JavaScript, no build step.** `public/` is served as it is: `index.html`, `app.js` (the whole page, with routes such as `#/deck/<id>` in the address's hash), `app.css`, and small modules shared with the server or the tests: `scheduler.js` (FSRS), `notes.js` (card types), `csv.js`, `account-page.js` (the sign-in and waiting cards), `demo.js` (the signed-out demo) and `study-activity.js` (what the Studying? card counts as steady work).
- **Libraries** come from `node_modules` and are served by the app under `/vendor/`: marked for Markdown, DOMPurify, KaTeX for maths, mammoth for Word files, and pdf.js (`pdfjs-dist`), loaded only when a PDF is opened. The fonts, Inter and JetBrains Mono, come from Google Fonts.
- **Caching.** Page files are served with `Cache-Control: no-cache`, and the page links each of its scripts and stylesheets with `?v=` and a hash of the file's contents, so that a new version reaches every browser at once, Cloudflare's own caching included.

### Server

`server.js` is one Express 5 process, with `better-sqlite3` for the database, `express-session` for sessions (kept in the database), `helmet` for the security headers and `express-rate-limit`. It serves:

- the page from `public/`, and the browser libraries under `/vendor/`;
- the page's JSON API under `/api`, with the session cookie;
- pictures at `/media/<id>`, to the account that added them only;
- the sign-in through Tidal, at `/auth/start` and `/auth/callback`;
- one route for Tidal, under `/internal/tidal/`.

Beside the requests, it keeps each recently used account in step with Tidal (every 15 seconds), asks Tidal every hour for the accounts it has deleted, sends reminders (checked every minute), copies the database every day, and deletes pictures no card uses (at the start and then daily). The personal FSRS fit runs in a worker thread (`lib/fsrs-worker.js`), so the server keeps answering meanwhile. On `SIGTERM` or `SIGINT` it stops taking requests and closes the database, giving up after 5 seconds.

### Storage

Everything is in one SQLite database, `data.db` in `DATA_DIR`, in WAL mode with foreign keys on. `PRAGMA user_version` records the schema's version, 12 in this release; each start brings an older database up to it by itself, after copying it (see [Upgrading](#upgrading)).

| Table | What it holds |
| --- | --- |
| `users` | One row per account: its Tidal account id, name, status and role, its Tidal grant (encrypted), its study settings, and its reminder settings with the address (encrypted). |
| `decks` | Decks, with their parent, colour, description, linked exam and read-aloud languages. |
| `cards` | Cards, with their note, card type, tags and schedule (FSRS stability and difficulty, due time, lapses). |
| `reviews` | Every answer, with its grade, its kind (practice included) and the time it took. |
| `exams`, `exam_tombstones` | Exams and coursework, and deletions not yet acknowledged by Tidal. |
| `media` | Pictures, by account, each with a SHA-256 of its contents so that a copy is stored once. |
| `auth_sessions` | Sign-in sessions. |
| `config` | Left from the original site, whose secrets the first start removes. |

Backups go to `backups/` in `DATA_DIR`, or to `BACKUP_DIR` (see [Backups](#backups)).

### How GetFlashed and Tidal talk

GetFlashed calls Tidal's `/internal/*` routes at `TIDAL_URL` with `Authorization: Bearer <TIDAL_APP_KEY>`, and for anything of an account's own adds the account's grant as `X-Tidal-Grant`.

**Signing in**, an authorisation code flow with PKCE:

1. *Sign in with Tidal*, *Continue with Google* and *Create an account* go to `/auth/start?via=password`, `google` or `signup`. GetFlashed makes a random state and a PKCE verifier (32 random bytes each), keeps them in the `gf_flow` cookie (signed with HMAC-SHA256, for 10 minutes, sent back only to `/auth`), and sends the browser to Tidal's `/connect?app=flashcards&state=<state>&code_challenge=<challenge>&via=<via>`, the challenge being base64url(SHA-256(verifier)).
2. The person signs in or creates an account in Tidal and approves, and Tidal sends the browser back to `/auth/callback?code=<code>&state=<state>`.
3. GetFlashed checks the state against the cookie, which is used up whatever happens, and swaps the code and the verifier at Tidal's `POST /internal/connect/token`, with its key, for the account and a grant. A declined account is refused. GetFlashed keeps the grant, encrypted, starts a new session and sets the `gf.sid` cookie.

A sign-in that fails goes back to `/?signin=failed`, and the page says "Signing in didn't finish. Try again."; past 30 starts, or 30 returns, from one address in 15 minutes, a sign-in fails the same way. The log says why, never with the code, the state or the grant.

**What GetFlashed asks of Tidal:**

| Call | When |
| --- | --- |
| `POST /internal/connect/token` | At each sign-in, with the key alone. |
| `GET /internal/account` | At most once a minute for an account in use, to learn whether its access still stands. Only a 403 `grant_ended` with the reason `revoked`, `declined` or `deleted` ends its sessions; anything else, Tidal being unreachable included, leaves it signed in. `GET /api/me` waits up to 3 seconds for a check that is due. |
| `POST /internal/reconcile/flashcards` | Every 15 seconds for each approved account with a grant that used GetFlashed in the last 30 days, and half a second after one of its decks, exams or coursework changes: the account's decks (`{ id, name, color, updatedAt, topLevel }`) and those deleted since. Tidal's answer is checked first: names up to 100 characters, colours as `#rrggbb`, ids of the account's own, times no more than a day ahead, and at most 500 changes of each kind; anything else is dropped whole, and the log says how many. Rounds run one at a time. |
| `POST /internal/exams/flashcards` | After each round of decks: the account's exams and coursework, and the deletions not yet acknowledged. |
| `GET /internal/timer?app=flashcards`, `POST /internal/timer` | The Tidal button and the Studying? card, through `/api/tidal`. A start names the deck's top-level deck as `itemId`, with the sub-deck's name and any detail (up to 120 characters), which Tidal shows with the session. |
| `POST /internal/ai` | An explanation or a set of new cards, on the fast tier. |
| `GET /internal/deleted-accounts` | Every hour, first 30 seconds after the start, with the key alone. |
| `GET /api/auth-options` | Tidal's public answer on whether to offer Google, with no key, asked at most every 5 minutes (30 seconds after a failure). |

Each call waits up to 8 seconds, an AI call up to 95 (Tidal waits up to 90 for Anthropic, and Cloudflare cuts a browser request at about 100), and the question about Google up to 3. No call follows a redirect.

**What Tidal sends.** Tidal adds cards to an account's deck at `POST /internal/tidal/cards` (see [Internal API](#internal-api)), to pass on the cards Blank makes. It sends GetFlashed's own key, `TIDAL_APP_KEY`, as a Bearer token, and the account in `X-Tidal-Account`. The route refuses anything that came through the tunnel, so GetFlashed and Tidal run on the same machine.

**The admin.** The account named by `TIDAL_ADMIN_ACCOUNT_ID` is the admin in GetFlashed: it has the larger picture limit and is never refused pictures for lack of disk space, its reminders may go to private addresses when the server allows it, its data is never removed for a deletion, and a database from the original site is linked to it.

## Getting started

### Requirements

- **Node 22.13 or newer** (`engines` in `package.json`), or 22.15 or newer to import Anki packages compressed with zstd. The service runs on Node 24.
- **npm**, to install the dependencies. `better-sqlite3` is a native module: npm fetches a prebuilt copy for the platform, or builds one, which needs Python, `make` and a C++ compiler.
- **Tidal**, for anyone to sign in. Without it the page is the signed-out demo only.

### Run it locally

Install the dependencies and make the two secrets once, then start the server. It needs Tidal's four settings before it will start; for a first look without Tidal, any values of the right shape will do:

```bash
npm install
npm run setup
TIDAL_URL=http://127.0.0.1:8790 TIDAL_PUBLIC_URL=http://127.0.0.1:8790 TIDAL_APP_KEY="$(openssl rand -hex 24)" TIDAL_ADMIN_ACCOUNT_ID="$(node -e 'console.log(crypto.randomUUID())')" npm start
```

Then open http://127.0.0.1:3000. With no Tidal, the page is the signed-out demo: three made-up decks to browse and study, with nothing saved. `npm run setup` writes `.env` in this folder, and the database goes to `data/`; git ignores both.

To sign in, run Tidal beside it with GetFlashed linked: give Tidal `TIDAL_FLASHCARDS_URL=http://127.0.0.1:3000`, `TIDAL_FLASHCARDS_INTERNAL_URL=http://127.0.0.1:3000` and a `TIDAL_FLASHCARDS_KEY` of 32 or more characters, and start GetFlashed with the same key, Tidal's addresses and the admin's id in that Tidal (see [step 6](#6-link-getflashed-and-tidal)):

```bash
TIDAL_URL=http://127.0.0.1:8790 TIDAL_PUBLIC_URL=http://127.0.0.1:8790 TIDAL_APP_KEY=<the same key> TIDAL_ADMIN_ACCOUNT_ID=<the admin's id in Tidal> npm start
```

Open GetFlashed at the address Tidal has for it (`TIDAL_FLASHCARDS_URL`): the sign-in comes back there, and its cookie belongs to that address.

### Working on the page

There is no build step: change the files in `public/` and reload the page. Page files are served with `no-cache`, so the browser fetches each one that changed. The server reads `index.html` once, at the first request after a start, so restart it after changing that file.

### Configuration

The server reads these settings from `.env` in its own folder, or from the environment; `.env.example` lists them all. A relative path is taken from the code's folder. A missing or wrong setting in the first two tables stops the start: the server prints what is wrong, one line for each, and exits with status 1.

**Required**

| Variable | Default | Purpose |
| --- | --- | --- |
| `SESSION_SECRET` | none | Signs the session cookie and the sign-in cookie: 32 or more characters. Changing it signs everyone out. `npm run setup` makes one. |
| `DATA_KEY` | none | 64 hexadecimal characters: the AES-256-GCM key for Tidal grants and reminder addresses. If it is lost, reminder addresses must be entered again, and grants can't be read until each account signs in again. `npm run setup` makes one. |

**Tidal**

| Variable | Default | Purpose |
| --- | --- | --- |
| `TIDAL_URL` | none | Required. Tidal's address as this server reaches it, such as `http://127.0.0.1:8790`, for the calls between the servers. |
| `TIDAL_PUBLIC_URL` | none | Required. Tidal's public address, where the browser is sent to sign in, and the link to the account and to Tidal's settings. |
| `TIDAL_APP_KEY` | none | Required. GetFlashed's key to Tidal, the same as Tidal's `TIDAL_FLASHCARDS_KEY`, 32 or more characters. Tidal sends the same key when it adds cards. |
| `TIDAL_ADMIN_ACCOUNT_ID` | none | Required. The admin's account id in Tidal, a UUID in lowercase (see [step 3](#3-the-settings-file)). |
| `TIDAL_SYNC_EVERY_MS` | `15000` | How often a round of syncing with Tidal runs, in milliseconds. |

Tidal's addresses must start with `http://` or `https://`, and lose any `/` at their end.

**The server**

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | The address to listen on. `0.0.0.0` opens GetFlashed to the whole network. |
| `PORT` | `3000` | The port to listen on. |
| `DATA_DIR` | `data` | The folder that holds `data.db`. |
| `PUBLIC_URL` | none | The address people reach GetFlashed at, such as `https://cards.example.com`, for the links in reminders and calendar files. |

**Backups and storage**

| Variable | Default | Purpose |
| --- | --- | --- |
| `BACKUP_DIR` | `backups` in `DATA_DIR` | Where the copies of the database go (see [Backups](#backups)). |
| `BACKUP_KEEP` | `14` | How many daily copies to keep. `0` turns the daily copies off. |
| `MEDIA_QUOTA_MB` | `200` | How many megabytes of pictures the admin's account may keep. |
| `MEDIA_QUOTA_USER_MB` | `25` | How many megabytes of pictures each other account may keep. |
| `MIN_FREE_DISK_MB` | `1024` | While the disk holding `DATA_DIR` has less free than this, new pictures are refused for every account but the admin's. |

**Reminders**

| Variable | Default | Purpose |
| --- | --- | --- |
| `ALLOW_PRIVATE_WEBHOOKS` | not set | `true` lets the admin's reminders go to addresses on private networks, such as an ntfy server on the same network. No other account's can, whatever it says. |

## Deployment

These steps make GetFlashed a systemd service on a Linux server or container, as root there, on the same machine as Tidal. They assume it already has a Cloudflare Tunnel or another way in from the internet with HTTPS. The code is copied from a checkout of this repo on another machine; `<server>` below stands for the server's address over SSH.

### 1. Node 24 in `/opt/node24`

GetFlashed needs Node 22.13 or newer, and the unit (`deploy/getflashed.service`) starts `/opt/node24/bin/node`. A server set up for Tidal as its README describes already has it. Otherwise put Node 24 there; these commands install 24.22.0, and for another 24.x, change the version in each name.

```bash
apt update && apt install -y curl xz-utils
cd /root && curl -fsSLO https://nodejs.org/dist/v24.22.0/node-v24.22.0-linux-x64.tar.xz -O https://nodejs.org/dist/v24.22.0/SHASUMS256.txt
grep ' node-v24.22.0-linux-x64.tar.xz$' SHASUMS256.txt | sha256sum -c -
tar -xJf node-v24.22.0-linux-x64.tar.xz -C /opt && ln -sfn /opt/node-v24.22.0-linux-x64 /opt/node24
```

The checksum line must say `OK` before you unpack.

### 2. The user and the files

```bash
useradd --system --home /var/lib/getflashed --create-home --shell /usr/sbin/nologin getflashed && chown getflashed:getflashed /var/lib/getflashed && chmod 700 /var/lib/getflashed
```

`/var/lib/getflashed` holds the database, with every account's decks, cards, history and pictures, and its backups. To keep them on a disk or volume of their own, mount it there before this line (`useradd` then warns that the folder exists, which is harmless).

From a checkout of this repo, copy the code across:

```bash
git archive --format=tar.gz HEAD | ssh root@<server> 'mkdir -p /opt/getflashed && tar -xzf - -C /opt/getflashed --no-same-owner'
```

Then, on the server, install the server's dependencies:

```bash
cd /opt/getflashed && PATH=/opt/node24/bin:$PATH npm ci --omit=dev
```

### 3. The settings file

GetFlashed reads its settings from `/opt/getflashed/.env`. Make the file readable by root and the service's group only, then let `scripts/setup.js` (`npm run setup`) add a random `SESSION_SECRET` and `DATA_KEY` to it:

```bash
install -m 640 -o root -g getflashed /dev/null /opt/getflashed/.env
cd /opt/getflashed && /opt/node24/bin/node scripts/setup.js
```

The script adds only the secrets the file lacks, and leaves the rest alone. Then add the other settings with an editor, one per line:

```
DATA_DIR=/var/lib/getflashed
PORT=3000
PUBLIC_URL=https://<GetFlashed's public address>
TIDAL_URL=http://127.0.0.1:8790
TIDAL_PUBLIC_URL=https://<Tidal's public address>
TIDAL_APP_KEY=<GetFlashed's key, the same as TIDAL_FLASHCARDS_KEY in Tidal's settings (step 6)>
TIDAL_ADMIN_ACCOUNT_ID=<the admin's account id in Tidal>
```

To find the admin's id, sign in to Tidal as the admin and open `https://<Tidal's public address>/api/me`: it is `user.id`, in the account whose `role` is `admin`.

Leave `HOST` unset, so that GetFlashed listens on `127.0.0.1` only (see [step 5](#5-the-tunnel)). Keep a copy of this file somewhere safe, apart from the backups of the data: changing `SESSION_SECRET` signs everyone out, and without `DATA_KEY` the saved reminder addresses and grants can't be read.

### 4. The unit

```bash
cp /opt/getflashed/deploy/getflashed.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now getflashed
```

That starts GetFlashed now and on every boot. The unit runs it as the `getflashed` user from `/opt/getflashed`, on Node 24 with `NODE_ENV=production`, restarts it 3 seconds after it stops, and sets `NoNewPrivileges`, `PrivateTmp` and `ProtectSystem=full`. `systemctl status getflashed` should show it running, and `journalctl -u getflashed` should say `GetFlashed running at http://127.0.0.1:3000`.

A missing or wrong setting stops the start with a line saying which, and exit status 1. The unit tries again every 3 seconds, so the line repeats in the log until the setting is fixed; then `systemctl restart getflashed`.

### 5. The tunnel

Add a public hostname to the tunnel with the service `http://127.0.0.1:3000`. The tunnel provides HTTPS. Put nothing in front of the hostname that asks visitors to sign in, such as an access policy: the sign-in has to reach GetFlashed, and the server itself refuses every request for an account's data that has no valid session.

With `HOST` at `127.0.0.1`, nothing else on the network can reach GetFlashed. GetFlashed trusts the visitor's address the tunnel passes on (`CF-Connecting-IP`), for its rate limits, only on connections from this machine.

### 6. Link GetFlashed and Tidal

GetFlashed and Tidal share one key. Make it (`openssl rand -hex 24`) and put it in both settings files: in Tidal's `/etc/tidal.env` as `TIDAL_FLASHCARDS_KEY`, with GetFlashed's public address as `TIDAL_FLASHCARDS_URL` and `TIDAL_FLASHCARDS_INTERNAL_URL=http://127.0.0.1:3000`; and in `/opt/getflashed/.env` as `TIDAL_APP_KEY`, beside `TIDAL_URL` and `TIDAL_PUBLIC_URL` (step 3). Then restart both:

```bash
systemctl restart tidal getflashed
```

Tidal sends the browser back to `TIDAL_FLASHCARDS_URL` after a sign-in, and adds cards at `TIDAL_FLASHCARDS_INTERNAL_URL` when it passes on the cards Blank makes (see Tidal's README).

### Running it

#### Updating

From a checkout of the new version, copy the code across as in step 2:

```bash
git archive --format=tar.gz HEAD | ssh root@<server> 'tar -xzf - -C /opt/getflashed --no-same-owner'
```

Then, on the server, run `npm ci --omit=dev` as in step 2 if `package-lock.json` changed, and restart:

```bash
systemctl restart getflashed
```

The database in `/var/lib/getflashed` and `.env` are not touched. Restart after every update: until then, the new page files talk to the old server code, and the page still links them with the old files' hashes, which the server works out once after each start. Nothing reinstalls the unit: if `deploy/getflashed.service` changed, repeat the `cp` line from step 4 with its `systemctl daemon-reload`.

On the build machine, in a checkout of the private `study-bench` repo at origin/main, `DEPLOY_SRC=<checkout of GetFlashed's merged main> ./deploy.sh getflashed` does the same in one step: it backs up `/opt/getflashed` (keeping the newest 10 backups, in `/root/backups/pre-getflashed-*`), copies the code across, runs `npm ci --omit=dev` there when `package-lock.json` changed, checks the server file, and prints the restart and rollback commands. It does not copy `deploy/`, and it never restarts GetFlashed, so finish with `systemctl restart getflashed` on the server. `./deploy.sh getflashed --dry-run` lists what it would copy and changes nothing.

#### Backups

- **Daily copies.** While it runs, GetFlashed writes a complete copy of the database to `daily-YYYY-MM-DD.db` in the backups folder (`backups/` in `DATA_DIR`, or `BACKUP_DIR`), checking at the start and every hour, and keeps the newest 14 (`BACKUP_KEEP`). None is made before the first account exists.
- **Before a change.** The server also copies the database before an upgrade changes its schema (`pre-migration-v<N>-<date>-<ms>.db`) and before an account is restored from a full backup (`pre-restore-<date>-<ms>.db`). These copies are kept until they are deleted by hand.
- **On demand.** `npm run backup` writes `manual-YYYY-MM-DD-HHMMSS.db` beside them, while GetFlashed runs or not, leaving out the sign-in sessions. On the server, run it as the service's user: `cd /opt/getflashed && runuser -u getflashed -- /opt/node24/bin/node scripts/backup.js`.
- **Each account's own.** Settings (*Download a full backup*) gives one file with everything in an account, which can be restored on any GetFlashed server of this version.
- **What the copies hold.** Every account's decks, cards and pictures; the Tidal grants and reminder addresses, encrypted with `DATA_KEY`, which is not in them; in the daily and pre-change copies, the sign-in sessions; and, in a database upgraded from the original site, its accounts' old password hashes. Keep the copies private, apart from `.env`, and copy the backups folder off the machine now and then.

To put a whole database back, stop GetFlashed, replace `data.db` in `/var/lib/getflashed` with a copy, owned by `getflashed`, delete any `data.db-wal` and `data.db-shm` beside it, and start GetFlashed again. Never copy `data.db` on its own while GetFlashed runs: recent changes may still be in `data.db-wal`, while the copies above are always complete.

#### Storage and the picture limits

Pictures are kept in the database. Each account may keep 25 MB of them (`MEDIA_QUOTA_USER_MB`), and the admin's 200 MB (`MEDIA_QUOTA_MB`); a picture an account adds twice counts once, and pictures no card uses are deleted after a day. Over the limit, a new picture is refused with a message. While the disk holding `/var/lib/getflashed` has less than 1024 MB free (`MIN_FREE_DISK_MB`), new pictures are refused for every account but the admin's. To change a limit, edit `.env` and restart GetFlashed.

#### Logs

`journalctl -u getflashed`. Besides the start-up lines, it says why a sign-in through Tidal failed, when Tidal ended an account's access, when a round of syncing with Tidal or an AI call failed, when a daily copy, the reminder check or a personal FSRS fit failed, how many unused pictures were deleted, and each deleted account whose data was removed (`Deleted the GetFlashed data of an account Tidal deleted on <date>.`). A sign-in code, state, grant or key is never logged.

#### If someone can't sign in

Passwords belong to Tidal, so a forgotten one is reset in Tidal, and nothing in GetFlashed changes. A new account waits for the admin's approval in Tidal. Sign-in starts and returns are each limited to 30 per address in 15 minutes. If Tidal can't be reached, new sign-ins fail, and everyone already signed in carries on: only Tidal saying that an account's access has ended (revoked, declined or deleted) signs it out.

### Upgrading

Each start brings an older database up to this version by itself, after copying it. An installation of the original site (1.0.0 or 1.1.0) needs more than that: those versions had their own usernames and passwords, saved each account's AI key, and, in 1.1.0, ran under pm2. This version signs in through Tidal and asks Tidal for AI, so bring Tidal up to 1.0.0 first.

#### From the original site

1. **Other accounts' data.** Only the admin's account carries over by itself. Anyone else who wants their decks should save a full backup of their account while the old site still runs (Settings, *Download a full backup*; 1.0.0 has none, so export each deck instead, which keeps the cards but not their schedules). After the upgrade they sign in through Tidal, which gives them a new, empty account here, and restore it (see [Importing, exporting and backups](#importing-exporting-and-backups)). Their old rows stay in the database, unused.
2. **Backups.** Stop the old server (under pm2, `pm2 delete getflashed && pm2 save`), and copy its `.env` and its database aside: `data.db` in `data/`, unless `DATA_DIR` says otherwise, with any `data.db-wal` and `data.db-shm` beside it. Keep them for the way back.
3. **Settings.** Link GetFlashed and Tidal ([step 6](#6-link-getflashed-and-tidal)). Keep the old `SESSION_SECRET` and `DATA_KEY`: the saved reminder addresses are encrypted with `DATA_KEY`. Add `TIDAL_URL`, `TIDAL_PUBLIC_URL`, `TIDAL_APP_KEY` and `TIDAL_ADMIN_ACCOUNT_ID` ([step 3](#3-the-settings-file)), and delete the settings this version no longer reads (see [Settings no longer read](#settings-no-longer-read)). If the database has more than one account, add `TIDAL_SYNC_USER` for the first start, set to the admin's old username.
4. **Node and the service.** Use Node 22.13 or newer (Node 24, as in [step 1](#1-node-24-in-optnode24)). 1.1.0's pm2 file, `ecosystem.config.cjs`, is gone: either follow [Deployment](#deployment), putting the old database at `/var/lib/getflashed/data.db`, owned by `getflashed`, and the old `SESSION_SECRET` and `DATA_KEY` into the new `.env` in step 3 instead of running `scripts/setup.js`; or update the code where it is, run `npm ci --omit=dev`, and keep `node server.js` running in its folder with a service manager of your choice.
5. **Start.** With the old server still stopped, start this version.

The first start does the rest. A database from 1.0.0 still holds that version's session secret and the key to its saved AI keys: both are deleted first, with the AI keys themselves, and the log says how many keys went (revoke them with their provider). Then the server copies the database to `pre-migration-v<N>-<date>-<ms>.db` in the backups folder (the log says where), brings it up to version 12, and links its account, or the one `TIDAL_SYNC_USER` names, to `TIDAL_ADMIN_ACCOUNT_ID`. Decks, cards, history, exams, pictures, settings and reminders are kept; cards from 1.0.0 become basic notes, and cards studied under the old scheduler get an FSRS memory state from their answers. Every session ends, the old passwords stop working, and any AI keys still saved are emptied, since AI keys live in Tidal now. The admin then signs in through Tidal and finds everything as it was.

With several accounts and no `TIDAL_SYNC_USER`, the start stops before linking anyone, saying `GetFlashed has N accounts and can’t tell which one is the admin’s.`, with exit status 1. Set it and start again.

A database on its own, from either version, upgrades the same way: put it at `data.db` in `DATA_DIR` before the first start.

#### Settings no longer read

| Setting | Why |
| --- | --- |
| `ALLOW_SIGNUP` | Accounts come from Tidal, whose admin approves each new one. |
| `ANTHROPIC_API_URL`, `ANTHROPIC_MODEL`, `OPENAI_API_URL`, `OPENAI_MODEL` | Tidal makes the AI calls, with each account's own Anthropic key. |
| `TIDAL_SYNC_KEY` | The shared key of builds before this release. GetFlashed talks to Tidal with its own key, `TIDAL_APP_KEY`, and each account's grant. |
| `ANTHROPIC_SUMMARY_MODEL`, `SUMMARY_KEY` | A summary route of builds before this release, which is gone. |
| `TIDAL_SYNC_USER` | Read only by the first start of this version, and only when the database has several accounts. Remove it afterwards. |

None of these is warned about; each is simply ignored.

### Going back

To go back to the original site, stop GetFlashed, put back the database and `.env` copied in step 2 of the upgrade (deleting any `data.db-wal` and `data.db-shm` that this version left beside `data.db`), put the old code back, and start it the way it ran before. Everything done since the upgrade is lost.

## Testing

| Command | What it runs |
| --- | --- |
| `npm test` | Every `test/*.test.js` with Node's own test runner. Most of them start the real server on a free port with a temporary database, against a stand-in for Tidal (`test/fake-tidal.js`) and one for the reminder services, so they need no keys and no network. The page's logic is tested in Node too, some of it against a small stand-in for the browser's page (`test/fake-dom.js`). |

A few tests skip themselves when what they need is missing: those against the real Tidal need Tidal's source beside this checkout (`../tidal`) or at `TIDAL_SRC`; those of migration 10 need this repo's history (commit `31c3190`); and those on a copy of a real database need its path in `GETFLASHED_REAL_DB`.

GitHub runs the tests on every push and pull request, and `npm audit --omit=dev --audit-level=high` on every push, every pull request and every Monday, from `.github/workflows/checks.yml`, on Node 22 with a read-only token.

## Project structure

| Path | Contents |
| --- | --- |
| `server.js` | The server: the settings, the database and its migrations, backups, sign-in, the API, pictures, imports, AI, reminders and the start |
| `lib/tidal-client.js`, `lib/tidal-sync.js` | Calls to Tidal; decks, exams and coursework kept in step with it, and the timer |
| `lib/auth-flow.js`, `lib/tidal-inbound.js` | The signed sign-in cookie; the guard on the route Tidal calls |
| `lib/anki.js`, `lib/zip.js`, `lib/protobuf.js` | The Anki package reader, with its own zip and protobuf readers |
| `lib/fsrs-optimizer.js`, `lib/fsrs-worker.js` | The personal FSRS fit, and the worker thread it runs in |
| `lib/webhooks.js` | Sends reminders to ntfy, Discord and Slack |
| `public/index.html`, `public/app.js`, `public/app.css` | The page: its shell, every view and dialog, and its styles |
| `public/scheduler.js`, `public/notes.js`, `public/csv.js` | FSRS scheduling, card types and the spreadsheet reader, shared by the page, the server and the tests |
| `public/account-page.js`, `public/demo.js`, `public/study-activity.js` | The sign-in and waiting cards, the signed-out demo, and what counts as steady work for the Studying? card |
| `public/icon.svg`, `public/*.png` | The icons |
| `scripts/setup.js`, `scripts/backup.js` | `npm run setup` (the secrets in `.env`) and `npm run backup` |
| `test/` | The tests, with the stand-in for Tidal (`fake-tidal.js`), a small stand-in for the browser's page (`fake-dom.js`) and helpers |
| `deploy/getflashed.service` | systemd unit |
| `.env.example` | Every setting, with its default |
| `.github/workflows/checks.yml` | The checks GitHub runs |
| `docs/release-notes/` | The notes for each release |

## API overview

### Conventions

- Requests and replies are JSON, except pictures and Anki packages, which are sent as they are. An error is `{ "error": "<sentence>" }`; an unexpected one is 500 `Server error`, and an unknown `/api` path 404 `Not found`.
- The page sends the browser's time zone in `X-Timezone`, so that "today", streaks and due dates follow the learner's clock; without a valid one, the server's own zone is used.
- A change (anything but `GET`, `HEAD` and `OPTIONS`) is refused with 403 `Cross-site request blocked` unless `Sec-Fetch-Site` is `same-origin` or `none`, or, when a browser sends no `Sec-Fetch-Site`, any `Origin` it sends is this server's own.
- Each address may make 300 requests a minute to `/api` (then 429 `Too many requests. Slow down a little.`).
- Bodies are limited to 100 KB, except 8 MB for a deck import, 2 MB for bulk add, 1 MB for generated cards, 5 MB for a picture and 300 MB for an Anki package; a restore by an account signed in through Tidal in the last 10 minutes may send 1.4 times its picture limit plus 100 MB. A larger body is 413 `Request is too large`.
- The routes marked *Approved* need a signed-in, approved account: without a session they answer 401 `Not authenticated`, and a waiting account gets 403 `Your account is waiting for approval.`

### Page API

| Route | Who | What it does |
| --- | --- | --- |
| `GET /api/health` | Anyone | `{ "ok": true }`. |
| `GET /api/auth-options` | Anyone | `{ google }`: whether to offer *Continue with Google*, as Tidal says. |
| `GET /api/me` | Anyone | `{ account, tidalUrl }`: the signed-in account, or `null`, and Tidal's public address. |
| `POST /api/logout` | Anyone | Ends this device's session. |
| `POST /api/account/sign-out-others` | Approved | Ends the account's other sessions: `{ signedOut }`. |
| `DELETE /api/account` | Approved | `{ "confirm": "DELETE" }`: deletes the account's GetFlashed data. |
| `GET /api/account/export` | Approved | The account's full backup, as `getflashed-backup-<date>.json`. |
| `POST /api/account/restore` | Approved | `{ "confirm": "RESTORE", backup }`: replaces the account's contents with a full backup, after copying the database. Without a sign-in in the last 10 minutes, 403 `Sign in again to restore.` |
| `GET`, `POST /api/decks` | Approved | The decks with today's counts; a new deck. |
| `PUT`, `DELETE /api/decks/<id>` | Approved | Changes a deck (its name, description, colour, parent, linked exam or read-aloud languages); deletes it with everything inside it. |
| `POST /api/decks/import` | Approved | `{ name, description, parentId, cards }`: a new deck from a deck file, up to 10,000 notes. |
| `GET /api/decks/<id>/cards` | Approved | The deck's cards; `?subdecks=1` adds its sub-decks' cards. |
| `POST /api/decks/<id>/cards` | Approved | A basic card. |
| `POST /api/decks/<id>/notes`, `PUT /api/notes/<noteId>` | Approved | A new note of any type (`basic`, `reverse` or `cloze`), or a changed one; each answers with the note's cards. |
| `POST /api/decks/<id>/cards/bulk` | Approved | Up to 2,000 notes at once. |
| `PUT`, `DELETE /api/decks/<id>/cards/<cardId>` | Approved | Changes or deletes one card. |
| `POST /api/cards/delete`, `move`, `reset`, `suspend` or `bury` | Approved | `{ ids, ... }`: deletes, moves, resets, suspends or buries up to 5,000 cards. |
| `POST /api/media` | Approved | A picture's bytes; answers `{ id, mime, size, url }`. |
| `POST /api/import/anki?keepScheduling=1&parentId=<id>` | Approved | An Anki package's bytes. |
| `GET /api/study`, `GET /api/decks/<id>/study` | Approved | What to study now, across all decks or in one deck and its sub-decks: learning cards, reviews and new cards, at most 500. |
| `POST /api/cards/<id>/review` | Approved | `{ rating, practice, clientId, durationMs }`: records an answer (1 for Again to 4 for Easy) and schedules the card, unless it is practice. An answer with a `clientId` already recorded is not applied twice, and the time taken counts for a minute at most. |
| `POST /api/reviews/<clientId>/undo` | Approved | Takes an answer back. |
| `GET /api/stats`, `GET /api/stats/detail` | Approved | The numbers for the home page, and for the Stats page. |
| `GET /api/search?q=<text>` | Approved | `{ decks, cards }`: up to 10 decks and 30 cards. |
| `GET`, `POST /api/exams` | Approved | The account's exams and coursework; a new entry. |
| `PUT`, `DELETE /api/exams/<id>` | Approved | Changes or deletes an entry. |
| `POST /api/exams/<id>/done` | Approved | `{ done }`: marks a piece of coursework done, or not. |
| `GET /api/exams/<id>/calendar.ics` | Approved | The entry as a calendar file. |
| `GET /api/exams/<id>/prep` | Approved | Exam prep: the exam's studied cards, weakest at the exam's start first (`?limit=`, 50 by default and 500 at most). 409 until a week before the exam. |
| `GET`, `PUT /api/settings` | Approved | `{ newPerDay, desiredRetention }` (0 to 9999 new cards a day, a target recall from 0.7 to 0.97); the `GET` also gives the personal parameters and the reminder settings. |
| `POST`, `GET`, `DELETE /api/settings/optimize` | Approved | Starts the personal FSRS fit (202), says how it went, and goes back to the standard parameters. At most 6 starts an hour. |
| `PUT /api/settings/reminders`, `POST /api/settings/reminders/test` | Approved | Saves the reminder settings; sends a test message. |
| `POST /api/cards/<id>/explain` | Approved | `{ explanation }`: the AI's explanation of a card. |
| `POST /api/decks/<id>/generate` | Approved | `{ mode, input, count }`: cards made by the AI from notes or a topic, to review before adding. |
| `GET`, `POST /api/tidal` | Approved | Tidal's answer to `GET /internal/timer?app=flashcards`, passed on as it is; and `{ action, deckId, detail }`, passed on to Tidal's `POST /internal/timer`, where action is `start`, `pause`, `resume`, `stop`, `activity` or `snooze`. |

When Tidal ends the account's access during `/api/tidal` or an AI request, the account's sessions end. When Tidal can't be reached, `/api/tidal` answers 502 `Tidal can’t be reached right now`; when the account has no grant, 404 `Tidal isn’t set up for this account`.

### Browser routes

| Route | What it does |
| --- | --- |
| `GET /` | The page. |
| `GET /auth/start?via=password`, `google` or `signup` | Starts a sign-in through Tidal. |
| `GET /auth/callback?code&state` | Where Tidal sends the browser back. It sets `gf.sid` and opens the page, or goes to `/?signin=failed`. |
| `GET /media/<id>` | A picture, to the signed-in, approved account that added it only. |

### Internal API

For Tidal, with GetFlashed's key (`Authorization: Bearer <TIDAL_APP_KEY>`) and the account in `X-Tidal-Account`. A request that came through the tunnel (it carries `cf-connecting-ip`) is 403 `Not available here.`; with no key set the route answers 503, and with a wrong or missing key 401 `Wrong key.`

| Route | What it does |
| --- | --- |
| `POST /internal/tidal/cards` | `{ deckId, cards: [{ front, back }] }`: adds 1 to 50 basic cards (a front up to 1000 characters and a back up to 4000, neither empty) to one of the account's decks, and answers 201 `{ added }`. An unknown account, or a deck that is not the account's, is 404. |

## Security and privacy

- **No passwords.** GetFlashed keeps none: people sign in through Tidal. A database upgraded from the original site still holds its accounts' old password hashes, which nothing reads.
- **Sign-in.** An authorisation code flow with PKCE and a random state, held for 10 minutes in the `gf_flow` cookie, signed with HMAC-SHA256 under a key made from `SESSION_SECRET`, sent back only to `/auth`, and used once. Every sign-in starts a new session id. The state and Tidal's key are compared in constant time.
- **Secrets at rest.** Tidal grants and reminder addresses are encrypted with AES-256-GCM under `DATA_KEY`, which lives in `.env`, never in the database. A grant is sent only to Tidal, and an address is used only to send reminders. Sessions are kept in the database, so the daily copies hold them; `npm run backup` leaves them out.
- **Cookies** (`gf.sid` and `gf_flow`) are `HttpOnly` and `SameSite=Lax`, with no `Domain`, and `Secure` when the request came over HTTPS.
- **Headers.** Every reply carries helmet's headers, such as `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`, with HSTS for 180 days, and the page is served with the Content Security Policy `default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; style-src-attr 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`. `style-src-attr 'unsafe-inline'` lets KaTeX's output and the page's own icons set style attributes; card content loses its style attributes, and style elements stay blocked. A picture is served with `Content-Security-Policy: default-src 'none'`.
- **Requests.** Changes must come from the page's own origin, every request body has a size limit, and the API (300 requests a minute per address), sign-in (30 starts and 30 returns per address in 15 minutes), AI requests and reminder tests (30 an hour per account) and the personal FSRS fit (6 an hour) are rate limited. The limits are kept in memory, so a restart resets them.
- **Network.** GetFlashed listens on `127.0.0.1` unless `HOST` says otherwise, behind the tunnel, which provides HTTPS. The visitor's address from the tunnel (`CF-Connecting-IP`) is trusted only on connections from this machine. `/internal/tidal/` refuses anything that came through the tunnel and needs GetFlashed's key; it does not check where a connection comes from, so keep `HOST` at `127.0.0.1`.
- **Reminders.** The server sends only to `http` and `https` addresses, follows no redirects, gives up after 10 seconds, opens a new connection for each message, and refuses an address whose name leads to a private or reserved range, checked on the connection itself, unless `ALLOW_PRIVATE_WEBHOOKS=true` allows it for the admin.
- **What people upload.** Card HTML, from Anki packages too, is cleaned with DOMPurify before it is shown. Pictures are checked by their first bytes (PNG, JPEG, GIF or WebP, never SVG) and served only to the account that added them. Anki packages are unpacked in memory with size limits (a collection up to 512 MB and 50,000 notes), the collection is read from a temporary folder of the server's own, and no path from inside a package is used on disk.
- **On the server.** The service runs as its own system user with `NoNewPrivileges`, `PrivateTmp` and `ProtectSystem=full`; the data folder is mode 700, and `.env` readable by root and the service's group only.
- **Privacy.** Each account sees only its own decks, cards, pictures and exams. Tidal is sent the names and colours of an account's decks, sub-decks included, to keep the subjects in step; its exams and coursework (name, time, place, notes, length and subject); the deck's subject and sub-deck's name when the timer starts; and, for AI, the deck's name with the card, or with the notes or topic given, which Tidal sends to Anthropic with the account's own key. A reminder service is sent the day's counts and the names, times and places of exams and coursework. The page loads its fonts from Google Fonts, and a card can show a picture from another site, which then sees the reader's address. The signed-out demo reads no account's data.

## Versioning

GetFlashed follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The current version is **2.0.0**, as `package.json` says. Every release is recorded in [CHANGELOG.md](CHANGELOG.md), and each release's notes are in [`docs/release-notes/`](docs/release-notes/).

Version 2.0.0 is the first release on GitHub. It follows the original GetFlashed site, numbered 1.0.0 and then 1.1.0, neither of which was released here. Signing in through Tidal and asking Tidal for AI change how GetFlashed is set up and used, so this release is a new major version.
