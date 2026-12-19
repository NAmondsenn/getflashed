# GetFlashed dark redesign (look A)

Date: 18 Dec 2026. Status: approved by Nathaniel ("I really really like A", dark, "yes go for it").
Mock-ups: canvas https://claude.ai/artifact/RRZKHpyd9m4rpGg7BnTPWF, artboards "A: like Tidal, dark" (front page),
"Study screen (A's look)" and "Phone (A's look)". A2, A3, B and C are NOT wanted. Preview first; nothing live without his word.

## Why
GetFlashed looks outdated and "like AI" beside Tidal, Notes and Blank. White hurts his eyes, so the app is dark only.
The look follows Tidal's preview page (eyebrow, big title, hero card, sign-in card on the right, a row of three cards,
a wide card below) in Tidal's dark colours, with GetFlashed's green and its icon.

## Colours and shapes (exact)
- Page #0e1014; cards #161a21; raised (inputs, Google button, card on the hero panel) #1d222a; borders and secondary
  buttons #232933; stronger border #2c333d; row dividers #1f242c.
- Text #f2f4f7; second text #cfd6de; quiet text #8b95a1.
- Accent #3ccf86 (primary buttons, bars, rings, accent text); hover #5fd49a; text on accent #06140d.
- Soft green chip: background #16301f, text #7de3ae. Hero panel #0f5c35. Icon green #16934f (icon only).
- Grade buttons: Again #2a1515 / text #ffb4b4 / ring #5a2a2a; Hard #2a2112 / #ffd28a / #5a4520; Good = accent;
  Easy #122230 / #9fd2ff / #234a66.
- Card radius 22px; buttons 10 to 12px; Inter; no paper grain, no glow, no gradients, no hover lift.

## Pages
- Header: icon + "GetFlashed"; tabs Decks, Stats, Exams; Search (Ctrl K); signed out "Sign in" and
  "Create an account" (the only header sign-in); signed in the ... menu. New deck moves to the decks card.
  Phones: tabs move to a bottom bar; header keeps icon, name, search and Sign in or the menu.
- Home: signed out "Example · made-up data" above the title; title "GetFlashed". Hero: green panel with the next
  card to study (deck name and question), then "N cards today", what is due and new, a done-so-far bar
  ("24 of 41 reviews today" = done / done + to go), streak, "Study all decks". Right: the sign-in card (his
  approved words, unchanged), the waiting card, or signed in a "Coming up" card with the next exams. Row: Today
  ring, This week bars, totals. Then "Your decks" as rows: colour, name, description, cards / new / due, a bar of
  cards already studied, Study N.
- Study: back "Decks", session name, progress bar, "9 of 17", tool buttons; a plain card (no ruled lines) with
  deck name, state, question, divider, answer; four readable grade buttons with the interval and key.
- Deck page: Study and Quiz in view, the rest under More; long answers show whole lines and expand.
- Stats and Exams in the signed-out preview show example data, not "Sign in to use this."
- Everything else (modals, search, settings, results, import, generate) takes the new colours and shapes.

## Bugs fixed with it (live 18 Dec)
1. Phone study header: "All decks" cut off; the question slips under the lines.
2. The page's own CSP blocks about 400 inline styles (KaTeX and icon sizes).
3. Stats and Exams show only "Sign in to use this" in the preview.
4. "Sign in with Tidal" twice on the front page.
5. No "Example · made-up data" label.
6. Deck page on a phone: 9 buttons in 3 rows, Delete alone.
7. Long answers cut through a line in the card list.
8. Ruled lines run through card words.
9. Grade buttons too faint.
Also from the vault: at 360x640 the Tidal pill covers Good and Easy.

## Rules
- Notes and GetFlashed never depend on each other; only Tidal.
- His approved sign-in words stay as they are (account-page.js).
- British spelling, no em dashes in page copy.
