# GetFlashed dark redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle the whole GetFlashed page to the approved dark look A and fix the nine live bugs, as a preview.

**Architecture:** No build step: `public/app.css` (tokens and components, all sizes in rem), `public/app.js` (views built
with `h(tag, attrs, ...kids)`), `public/demo.js` (signed-out stand-in server), `server.js` (helmet CSP). Tests run the
real `public/app.js` in a vm with `test/fake-dom.js` (see `test/demo-page.test.js`). The design is a token swap plus
new markup for header, home, study and deck pages.

**Tech Stack:** vanilla JS, Express 5, helmet, node:test. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-18-dark-redesign-design.md` (read it first; exact colours are there).
Mock-ups: https://claude.ai/artifact/RRZKHpyd9m4rpGg7BnTPWF, artboards `Main.dc.html` (front page), `Study.dc.html`,
`Phone.dc.html`. Rendered copies of those three for reference: `.superpowers/sdd/2026-12-18-dark-redesign/mock-*.png`.

## Global Constraints

- Worktree `~/work/getflashed-redesign`, branch `redesign`. Never push, deploy or touch CT 105.
- CT 109 load rules (it has 2 cores and has hung): check `cat /proc/loadavg` first and wait if the first number is
  above 3; prefix every run with `nice -n 19 timeout 600`; Node runs as
  `~/tools/node/bin/node --max-old-space-size=768 --test --test-concurrency=1 <files>`; run only your task's test files
  while working and the full suite (`test/*.test.js`, about 4 minutes) once before committing; never two suites at
  once; no repeat runs; never `assert.equal`/`deepEqual` on DOM nodes or large objects.
- Known failures before this work, leave them: `exams.test.js` "coursework ticked or unticked in either app...",
  "a tick lost here at Tidal's own stamp...", "migration 9 keeps existing exams on a copy of the real database".
- Exact colours, radii and words from the spec. Keep rem sizes (the root font scales on wide screens).
- Dark only: no light theme, no `prefers-color-scheme` branch.
- His approved sign-in words in `public/account-page.js` stay byte for byte.
- British spelling, no em dashes in page copy. Notes and GetFlashed never depend on each other.
- Accessibility: real buttons and links; icon-only buttons get `aria-label`; text contrast 4.5:1; touch targets 44px
  on phones; `prefers-reduced-motion` stops new motion.
- Each task's report ends with phone (390 px) and wide (1440 px) screenshots of what it changed, taken with
  Playwright against `node server.js` on a spare port with a temp `DATA_DIR` (signed-out demo is enough unless the
  task says otherwise). Playwright: `NODE_PATH=$HOME/work/accounts/bench/node_modules`, `chromium.launch()`.

## Review Focus

1. A signed-in account with no decks, one deck, sub-decks, and nothing due: home must still read right (no "0 cards
   today" with a Study button, no NaN bar, onboarding still shown with no decks).
2. Long names and long card text at 390 px: deck names, exam names, card fronts in the hero and in study must wrap,
   never overlap or cut through a line.
3. The waiting and declined account cards still show where the sign-in card was.
4. Keyboard: Tab order in the new header and tab bar, Escape closes the More menu, study keys (Space, 1 to 4, Z)
   still work.
5. Phones: the Tidal pill and the bottom tab bar never cover study buttons; the tab bar is hidden while studying.

---

### Task 1: Dark tokens and base components

**Files:**
- Modify: `public/app.css` (`:root`, `body`, `body::before/::after`, `.btn*`, `.header`, `.modal*`, `.form-*`,
  `.menu*`, `.search-*`, chips, cards and every hard-coded colour such as `rgba(10,10,10,0.88)`)
- Create: `test/theme.test.js`

**Interfaces:**
- Produces CSS custom properties used by every later task: `--bg --surface --surface-2 --surface-3 --border
  --border-hover --divider --text --text-2 --text-3 --accent --accent-hover --on-accent --accent-soft
  --accent-soft-text --panel --brand --again-bg --again-text --again-ring --hard-bg --hard-text --hard-ring
  --easy-bg --easy-text --easy-ring --r-card --r --r-sm`, with the spec's values (radius 22px = 1.375rem,
  12px = 0.75rem, 10px = 0.625rem). Old names (`--accent-strong`, `--accent-dim`, `--accent-glow`, `--ink*`, `--rule`,
  `--r-lg`) are removed and every use moved to a new name.

- [ ] **Step 1: Write `test/theme.test.js`**: reads `public/app.css`, parses the `:root` block into a map, and asserts
  (a) every token above exists with the spec's hex value; (b) WCAG contrast ≥ 4.5 for `--text`, `--text-2`, `--text-3`
  on `--bg`, `--surface`, `--surface-2`; `--on-accent` on `--accent`; `--accent-soft-text` on `--accent-soft`; each grade
  text on its background; `--accent` on `--surface`; (c) no `body::before` noise or `radial-gradient` and no
  `linear-gradient` anywhere in the file; (d) no `#0a0a0a`, `rgba(10,10,10` or `--accent-glow` left.
- [ ] **Step 2: Run it, expect FAIL** (tokens missing).
- [ ] **Step 3: Rewrite the tokens and base components.** Primary button: `--accent` background, `--on-accent` text,
  weight 600, radius `--r`, no transform or glow on hover (just `--accent-hover`). Ghost button: `--surface-3`
  background, `--text` text, no border. Danger: `--again-bg` / `--again-text`. Cards and panels: `--surface`, 1px
  `--border`, radius `--r-card`. Inputs and selects: `--surface-2`, 1px `--border-hover`, radius `--r`, focus ring
  2px `--accent`. Sticky header background `#0e1014` at 0.92 alpha. Remove the paper grain and vignette.
- [ ] **Step 4: Run `test/theme.test.js` and the full suite**, expect theme PASS and only the three known failures.
- [ ] **Step 5: Screenshot** home, a deck, a study card, settings modal, search overlay, stats (signed-out) at 390 and
  1440 into the task's report folder; nothing light or unreadable left.
- [ ] **Step 6: Commit** `Dark look A: new colour tokens and base components`.

### Task 2: Let the page's own inline styles through the CSP (bug 2)

**Files:**
- Modify: `server.js:573-588` (helmet directives), `public/app.js:572` (`renderRich` DOMPurify call)
- Test: `test/security.test.js`, `test/demo-page.test.js` (or the file that already exercises `renderRich`)

**Interfaces:** none new.

- [ ] **Step 1: Failing tests.** security: the CSP header of `GET /` contains `style-src-attr 'unsafe-inline'` and its
  `style-src` still has no `'unsafe-inline'`. renderRich: a card whose back is `<span style="color:red">x</span>`
  renders with no `style` attribute inside `.rich-text`, while `$x^2$` still renders through KaTeX when present.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3:** add `styleSrcAttr: ["'unsafe-inline'"]` to the directives (KaTeX and `sized()` icons set `style`
  attributes; style elements stay blocked); call `DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'rel'],
  FORBID_ATTR: ['style'] })` so card authors can't add styles.
- [ ] **Step 4: Run the two files, expect PASS. Then check in Playwright** that `https`-less local `/` logs no CSP
  errors while a demo study session shows the gravity formula (record the console error count, must be 0).
- [ ] **Step 5: Commit** `Allow style attributes from the page itself, strip them from card content`.

### Task 3: Header, tabs and the phone tab bar (bug 4)

**Files:**
- Modify: `public/app.js` `buildHeader` (around 2190-2232) and `buildMenu`, `render()` for where the tab bar goes,
  `renderTidal` placement; `public/app.css` header section
- Test: `test/demo-page.test.js` and a new `test/header.test.js`

**Interfaces:**
- Produces `buildTabs(where: 'header' | 'bar') -> Element`: links `#/` "Decks", `#/stats` "Stats", `#/exams` "Exams",
  each with `aria-current="page"` on the current view (`home` and `deck` count as Decks). Class `.tabs` in the header,
  `.tabbar` for the phone bar (a `nav` with `aria-label="Sections"`).
- Header contents in order: logo link (icon `/icon.svg` 32px + text "GetFlashed", plain white, no green half), tabs,
  search button (text "Search", `kbd` "Ctrl K" or "⌘ K", `aria-label="Search decks and cards"`), then signed out:
  link "Sign in" (ghost, `AccountPage.signInHref('password')`) and link "Create an account" (primary, the same href
  `signInLinks()` gives its create link); signed in: the existing `...` menu. The New deck button leaves the header
  (Task 4 puts it in the decks card). Signed out keeps the `...` menu only if it has items a visitor can use.

- [ ] **Step 1: Failing tests:** signed-out home has exactly one element whose text is "Sign in with Tidal" (the card)
  and one header link "Sign in"; header tabs are three with the right `aria-current` on `#/`, `#/stats`, `#/exams`;
  no `[data-key="btn-new-deck"]` inside `header`; a `.tabbar` exists outside study and none during a study session.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** CSS: tabs are text links (15px, `--text-2`, current one `--text` with a 2px `--accent`
  underline, as the mock); at max-width 640px hide `.tabs` and show `.tabbar` fixed to the bottom (72px,
  `--surface`, top border, safe-area padding, current tab `--accent-soft-text` bold), give `main` bottom padding so
  nothing sits under it, and the search button becomes icon-only. The Tidal pill sits above the tab bar on phones and
  never over `.rating-buttons` (move it up or tuck it into the study header on phones; check at 360x640).
- [ ] **Step 4: Run tests, expect PASS; full suite once.**
- [ ] **Step 5: Screenshots** signed out and signed in (use the test helpers' signed-in boot if Playwright can't sign
  in; otherwise the controller's preview is used later) at 390, 768, 1440.
- [ ] **Step 6: Commit** `Header with Decks, Stats and Exams tabs; one sign-in; tab bar on phones`.

### Task 4: Home page (bug 5)

**Files:**
- Modify: `public/app.js` `viewHome`, `statsStrip`, `deckCard`, `subdeckItem`, `countChips`, `buildSparkline`, the
  exam banner block; `public/app.css` home section
- Test: `test/demo-page.test.js` (update its home expectations), new `test/home.test.js`

**Interfaces:**
- Consumes: `buildTabs` (Task 3), tokens (Task 1), `state.stats` (`streak, dueNow, newToday, reviewsToday,
  totalReviews, accuracy, newCards, sparkline[14]`), `deckTotals(deck)` (`cardCount, newCount, newTotal,
  learningCount, reviewCount, dueCount, lastStudied`), `nextUpcomingExam()`, `examBadge`, `examCountdown`.
- Produces `homeNumbers(stats, decks) -> { toGo, due, fresh, deckCount, done, total, pct, week: number[7],
  weekSum, weekDays }` (pure, exported to tests through the vm like other helpers): `toGo = dueNow + newToday`,
  `done = reviewsToday`, `total = done + toGo`, `pct = total ? Math.round(100 * done / total) : 0`, `week` = last 7 of
  `sparkline` (padded with 0 at the front), `weekDays` = days with more than 0, `deckCount` = top decks whose totals
  have due, learning or new today above 0.
- Markup classes the tests use: `.home-eyebrow`, `.home-hero`, `.hero-panel`, `.hero-card`, `.hero-text`,
  `.home-side`, `.home-stats` with `.stat-today`, `.stat-week`, `.stat-totals`, `.decks-card` with `.deck-row`
  (one per top deck, sub-decks as nested `.deck-row.sub`).

- [ ] **Step 1: Failing tests** for `homeNumbers` (example stats from `demo.js` give toGo 17, done 24, total 41,
  pct 59; all zeros give pct 0 and no NaN; a 3-long sparkline pads to 7) and for the demo home: eyebrow text
  "Example · made-up data" only signed out; `h1` "GetFlashed"; hero says "17 cards today", "6 to review and 11 new
  across 3 decks", "24 of 41 reviews today", "9-day streak", has a "Study all decks" button and a `.hero-card` with
  "The Solar System" style deck name and a question from the first card of `/api/study`; three `.deck-row`s with
  "7 cards", "N new", "N due" and a button "Study N"; a "New deck" button in `.decks-card`; nothing due gives
  "All caught up" and no Study all button; no decks still shows the onboarding.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement to the `Main.dc.html` mock.** Hero: left `--panel` panel with a tilted back card and the
  front `.hero-card` (`--surface-2`, deck colour square + deck name, the card front as plain text via `plainText()`,
  clamped to 4 lines; click or Enter starts `A.startStudy(null)`); right text: eyebrow "Ready to study", the numbers
  above, an accent bar for `pct`, "Study all decks" (primary, `A.startStudy(null)`). No "Quiz me" button. Right column
  `.home-side`: signed out `signInCard()` (or `waitingCard`), signed in a "Coming up" card listing up to 3 upcoming
  exams with `examCountdown` (replaces the old exam banner; with none: "No exams yet" and a link to Exams). Stats row:
  ring (SVG, `--accent` on `--accent-soft`, label pct, `aria-label` "24 of 41 reviews done today"), "Today",
  "24 / 41 reviews", "88% right this week" (or "No answers this week yet"); week bars from `week` with day letters
  ending today, today's bar `--accent-soft-text` with an outline, "155 reviews · studied 7 of 7 days"; totals: Streak
  "9 days", "Reviews in all", "Cards in 3 decks", "Due now". Decks card: header "Your decks" + "New deck" button
  (`openDeckModal(null)`, demo behaviour unchanged), rows with colour square, name, description, counts,
  exam badge if any, studied bar `(cardCount - newTotal) / cardCount` with `aria-label` "N of M cards studied",
  button "Study N" (N = due + learning + new today) or a "Open" ghost link when N is 0. Phone order: hero, side card,
  stats (as one compact three-number card like `Phone.dc.html`), decks.
- [ ] **Step 4: Run home and demo-page tests, then the full suite.** Update old expectations in
  `demo-page.test.js` that named `.stats-strip`, `.stat-cell`, `.deck-card` or the review banner; keep their intent.
- [ ] **Step 5: Screenshots** signed-out home at 390 and 1440, compared side by side with the mock renders.
- [ ] **Step 6: Commit** `Home page in look A: hero, side card, three stats, deck rows`.

### Task 5: Study and results (bugs 1, 8, 9)

**Files:**
- Modify: `public/app.js` `viewStudy` (around 2755-2860), `studyExtras`, `viewResults`; `public/app.css` study,
  card-face, rating and results sections
- Test: `test/study.test.js` or `test/demo-page.test.js` (whichever drives a demo session)

**Interfaces:** consumes tokens; keeps every `data-key`, key binding and `state.study` field as is.

- [ ] **Step 1: Failing tests:** in a demo study session the header has a link with text "Decks" and a label with the
  session name ("All decks" or the deck), a progress element with `aria-valuenow`, text "1 of 17"; the tool buttons
  have visible labels "Type answer", "Read aloud", "Edit", "Undo" and `aria-label`s; after Space the four rating
  buttons read "Again", "Hard", "Good", "Easy", each with its interval and "key 1" to "key 4"; the card has the deck
  name and "New" or "Review · last seen …".
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement to `Study.dc.html`.** Card faces: `--surface`, radius `--r-card`, no ruled lines, no
  margin rule, no paper texture; question 28px semibold; on the back the question stays above a divider in
  `--text-2`. Keep the flip (stop it under reduced motion). Ratings: grid of four, 72px tall, Again/Hard/Easy in their
  tokens with a 1px ring, Good solid accent. Phones (≤640px): header is back arrow + "Decks" (never cut), session
  name hidden, progress and count, tool buttons icon-only 44px; the card never hides text under anything; ratings 2x2.
  Results: same tokens, ring in accent, breakdown cards `--surface`.
- [ ] **Step 4: Run tests, then the full suite.**
- [ ] **Step 5: Screenshots** front, back with maths (the gravity card), quiz mode and results at 360x640, 390 and
  1440; the Tidal pill is not over any rating button at 360x640.
- [ ] **Step 6: Commit** `Study screen in look A: plain card, clear grade buttons, phone header fixed`.

### Task 6: Deck page (bugs 6, 7)

**Files:**
- Modify: `public/app.js` `viewDeck` (around 2646-2755), `buildCardListRegion`, `noteRow`; `public/app.css` deck
  section
- Test: `test/decks.test.js` or `test/demo-page.test.js`

**Interfaces:**
- Produces a `More` menu on the deck page: button `aria-label="More deck actions"`, `aria-haspopup="menu"`, items
  "Practice all", "Reverse", "Export", "Edit", "Delete" (Delete last, in `--again-text`); same keyboard behaviour as
  `buildMenu` (arrows, Escape, Tab closes). In view: "Study (N)" primary and "Quiz".

- [ ] **Step 1: Failing tests:** the deck header shows exactly two action buttons plus the More button; opening More
  lists the five items in order and each still runs its old action (Delete still asks for confirmation); a note row
  whose back has 12 lines has class `clamped` and a "Show all" button that removes it.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Counts become one `--surface` card of four numbers; the add row (Add card, Bulk add,
  Generate with AI, Sub-deck) wraps cleanly; filter input full width on phones with the two selects side by side
  under it. Card rows: front and back clamp to whole lines with `-webkit-line-clamp: 4` (no fixed max-height); the
  "Show all" button appears only when the row is clamped (decide by line count of the plain text: more than 4 lines
  or 280 characters).
- [ ] **Step 4: Run tests, then the full suite.**
- [ ] **Step 5: Screenshots** deck page at 390 and 1440, More open, one row expanded.
- [ ] **Step 6: Commit** `Deck page: two actions and a More menu, whole-line card rows`.

### Task 7: Stats and Exams in the preview, restyled (bug 3)

**Files:**
- Modify: `public/demo.js` (answer `/api/stats/detail` and `/api/exams` with example data), `public/app.js`
  (`state.demoNeeds` / `viewNeedsAccount` no longer used for Stats and Exams; `viewStats`, `viewExams`, `drawCharts`
  colours), `public/app.css` stats and exams sections
- Test: `test/demo.test.js`, `test/demo-page.test.js`, `test/exams-page.test.js`

**Interfaces:**
- Demo example exams, fixed relative to the visitor's today: "The Solar System test" in 12 days, 09:30, location
  "Main hall"; "World War II essay" coursework due in 5 days; "Artificial Intelligence exam" in 26 days, 14:00. Each
  linked to its demo deck. Editing or adding in the demo still says "Sign in to use this."
- Demo stats detail: built from the same `EXAMPLE_STATS` numbers so the Stats page agrees with home (streak 9, 612 in
  all, 88% over 100 answers), plus the visitor's own answers on top, like `stats()` does now.

- [ ] **Step 1: Failing tests:** signed out, `#/stats` renders its charts and does not contain "Sign in to use this.";
  `#/exams` lists the three example exams with countdowns and the Next banner; the demo still sends no data-route
  request (`noDataCalls`).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**, and restyle both pages to the tokens (cards `--surface` radius `--r-card`, chart bars
  `--accent`, gridlines `--divider`, tooltips `--surface-2`).
- [ ] **Step 4: Run tests, then the full suite.**
- [ ] **Step 5: Screenshots** signed-out Stats and Exams at 390 and 1440.
- [ ] **Step 6: Commit** `Stats and Exams show example data in the preview; look A`.

### Task 8 (controller): preview and hand-over

- [ ] Build `~/work/getflashed-redesign-preview` from `~/work/accounts/preview` (Tidal + GetFlashed only, live data
  copied read-only, a preview-only sign-in like `~/work/notes-polish-preview/mint.mjs`), run the branch, give him the
  link and screenshots. Merge `origin/main` into `redesign` first (another session changes GetFlashed).
- [ ] One whole-branch review, fixes, then his look. Live only on his word: push `redesign:main`, bench `deploy.sh
  getflashed`, vault log.
