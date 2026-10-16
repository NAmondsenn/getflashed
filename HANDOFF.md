# Flashcard App — Handoff Summary

## What exists right now
A single-file flashcard web app at `index.html` (in this folder). It works — open it in any browser. Built with vanilla HTML/CSS/JS, dark theme, forest green accent colour (#4a8f62).

### Current features
- Create / edit / delete decks
- Create / edit / delete cards (front + back)
- 3D flip card study mode with keyboard shortcuts (Space to flip, → got it, ← keep studying)
- Results screen with % score and option to retry missed cards
- Download deck as JSON, import JSON deck
- Data currently saved to **localStorage** (browser only — this is the problem we're fixing)

---

## What we want to build next
Upgrade the app to a proper web app with:

1. **Node.js + Express backend**
2. **SQLite database** (single file `data.db`, persists on disk, zero config)
3. **User auth** — username/password login, bcrypt hashing, express-session sessions
4. **Same frontend** but rewritten to call the backend API instead of localStorage
5. **Cloudflare tunnel** to expose the locally-running server to the internet so it's accessible from anywhere

### Why these choices
- SQLite is perfect — low traffic (personal use only), no database server to run, single file backup
- Cloudflare tunnel is free, takes ~5 minutes to set up, no port forwarding needed
- Keeps everything running on the user's own machine

---

## Planned project structure
```
Flashcards/
├── server.js        ← Express server + all API routes
├── package.json
├── data.db          ← SQLite database (auto-created on first run)
└── public/
    └── index.html   ← Frontend (updated to use fetch API)
```

---

## First thing to do in the new session
The user is on a **MacBook**. Check if Node.js is installed before building anything:

```bash
node -v
npm -v
```

If not installed, they should go to https://nodejs.org and download the LTS version.

Once confirmed, build the full backend as described above.

---

## Design notes (important — looks matter to this user)
- Dark theme: background `#0a0a0a`, surfaces `#141414` / `#1a1a1a`
- Forest green accent: `#4a8f62`
- Font: Inter (loaded from Google Fonts)
- Minimal / modern / clean aesthetic
- Keep all existing UI — just swap localStorage for API calls and add a login/register screen

---

## Cloudflare tunnel setup (do this after the app is running)
User has a Cloudflare account. Steps:
1. Install cloudflared: `brew install cloudflare/cloudflare/cloudflared`
2. Login: `cloudflared tunnel login`
3. Create tunnel: `cloudflared tunnel create flashcards`
4. Route and run — Claude can provide the exact config file and commands once the app is working locally

---

## User context
- Windows machine at home (where this file was created), MacBook is the other device
- Technical enough to run terminal commands
- Personal use only — no need to worry about scale
- Node.js confirmed installed on Windows; needs checking on MacBook
