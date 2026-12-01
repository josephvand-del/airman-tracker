# Airmen Accountability Tracker

Mobile-first web app (installable PWA) for Delta Flight morning
accountability and GI parties across Buildings 238/239.

**Live at:** https://josephvand-del.github.io/airmen-tracker/
— hosted on GitHub Pages; every push to `main` goes live automatically.

**Status:** demonstration / archived — built for Delta Flight (315th TRS) in
Sep–Oct 2026; no longer in active use. The app still runs end to end against
its Supabase project; visitors reach the leader sign-in screen.

**Start here:** [DEPLOY.md](./DEPLOY.md) — 15-minute setup, all free.

## What's in this package

```
airmen-tracker/
├── DEPLOY.md               ← setup guide (read this first)
├── index.html              ← all screens (app files live at the repo root)
├── styles.css              ← mobile-first dark theme
├── app.js                  ← all logic (no build step, no framework)
├── config.js               ← ★ Supabase URL + key (already filled in)
├── manifest.json           ← PWA install metadata
├── sw.js                   ← offline app-shell caching
├── qr.js                   ← QR codes for invites (bundled qrcodejs)
├── icons/                  ← home-screen icons
├── vendor/                 ← Supabase + xlsx, vendored locally
└── supabase/
    ├── schema.sql          ← run once in Supabase SQL Editor
    ├── migration_*.sql     ← run in order when the app asks for one
    └── functions/          ← Edge Functions (deploy from Supabase dashboard)
```

## Features

- ☀️/🧹 **Two modes, one roster:** Morning Accountability and GI Party tabs
- 🔍 **Search** by name or room, live as you type
- 👆 **One-tap status:** Accounted / Not accounted / Excused, with optional note
- 🔴 **Remaining-only** view — just who's left to find
- 🔄 **Live sync** across every phone via Supabase Realtime
- 📤 **Export missing** as printable PDF or copyable text
- 🕘 **History** of every past session, saved automatically
- 📊 **Per-airman stats:** last-30-days %, current streak, 14-day strip
- 🕒 **3am America/Chicago auto-reset** — board wipes, history kept
- 🔐 **25 leader accounts + admin**, temp password → forced change in Settings
- 🛠 **Admin:** password resets, roster add/edit/remove, CSV import/export, full edit log

## Tech notes

- No build step: plain HTML/CSS/JS, Supabase via CDN, bcryptjs for passwords.
- Statuses live in `checkins` (one row per airman/mode/day); the
  `rollover_if_needed()` Postgres function archives to `history_sessions`
  + `checkin_history` and wipes current rows at 3am CT. Advisory lock makes
  concurrent phone wake-ups safe.
- Row Level Security is enabled with open anon policies — the leader login
  in the app is the access gate, so keep the link within the flight.
