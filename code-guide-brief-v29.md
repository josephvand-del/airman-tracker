# Builder brief: "Airmen Tracker Code Guide" PDF — v29 edition

A complete, respectful, informative walkthrough of the real production code of
the Airmen Accountability Tracker (Delta Flight), version v29 (September 2026).
Source files live at ~/workspace/airmen-tracker/ — READ THEM DIRECTLY, do not
work from memory:
- frontend/app.js (2273 lines, vanilla JS in one IIFE, "use strict", no framework)
- frontend/index.html (426 lines)
- frontend/styles.css (310 lines)
- frontend/sw.js (66 lines)
- frontend/config.js (20 lines), frontend/manifest.json
- frontend/qr.js (bundled third-party qrcodejs 1.0.0, ~20KB minified — do NOT dump it, just summarize)
- supabase/schema.sql (304 lines) + supabase/migration_20260930.sql,
  migration_20260930_al.sql, migration_20260930_locations.sql,
  migration_20260930_v21.sql, migration_20260930_v22.sql,
  migration_20260930_v24.sql (75 lines)

AUDIENCE: everyone from non-coders to seasoned coders. Layer every
explanation: first a plain-language sentence saying what the code does and why
it exists, then the code itself, then the mechanics for experienced readers.
Explain every piece of jargon on first use (upsert, RLS, realtime publication,
service worker, PWA, bcrypt, advisory lock, IIFE, composite primary key, CDN).

TONE: clear, respectful, concise, informative. Do NOT address the booklet to
anyone — no dedication, no "dear reader", no second-person coaching voice.
Neutral, steady explainer tone throughout.

CODE EXAMPLE RULES (the top priority):
- Every code example must be READABLE and MAKE SENSE on its own. Never paste a
  raw dump. Use short excerpts (5–20 lines) taken from the real source, trimmed
  to the essential lines, with inline comments explaining each step in plain
  words.
- Every code block gets three parts, in this order: (1) a plain-language title
  saying what it does, (2) the annotated code, (3) two to four sentences on WHY
  it is written that way — the reason behind the design, not just what it does.
- Prefer the compact syntax-plus-inline-comment style:
  `df.loc[boolean_mask]  # rows where a condition is True`
- If a function is long, show its skeleton with the key lines, and describe the
  omitted parts in words.
- All identifiers, table names, and values must match the real code exactly.

## Chapters

1. Cover + table of contents. Title: "Airmen Accountability Tracker — Code
   Guide", subtitle "How the whole app works, piece by piece". Version v29,
   September 2026.
2. The big picture: architecture. A static frontend (HTML/CSS/JS hosted on
   Netlify) + Supabase (Postgres database + Realtime). There is NO server code
   of our own — every phone talks directly to Supabase. File inventory with
   real line counts and one-line job description each.
3. The database, table by table. For EACH table: what it stores, in plain
   words, then the compact CREATE TABLE, then why the keys/constraints are
   shaped that way:
   - airmen (name, building, room, flight, active)
   - leaders (display_name unique, password_hash, is_admin, role
     owner/mtl/leader, rope, al_position, must_change_password, active)
   - checkins (composite PK = airman_id + mode + accountability_date; status
     accounted/missing/excused/late; marked_by; note; marked_at)
   - checkin_history (immutable archive of past check-ins; session_id links
     each row to its save session — added in v24)
   - history_sessions (one row per saved session: date, mode, totals, late
     count, saved_at timestamp — multiple sessions per day allowed since v24)
   - audit_log (who changed what, when)
   - meta (key/value settings: current_day, report_email_on, report_targets,
     temp_password)
   - al_schedule_weeks + al_schedule_slots (unique week+section+slot)
   - locations (buildings for the GI filter)
   Summarize the 100-row roster seed inserts in one sentence, never list names.
   Explain rollover_if_needed() (plpgsql): advisory lock so many phones can't
   double-run it, compares meta.current_day to America/Chicago today, archives
   old checkins into history tables, wipes checkins. Explain RLS honestly:
   every table has an open_all policy for anon (using(true), with check(true))
   — access control lives in the app's leader login, so the site link must stay
   within the flight.
4. config.js + boot: window.ATK_CONFIG holds SUPABASE_URL, SUPABASE_ANON_KEY,
   WEB3FORMS_KEY, REPORT_INBOX, TEMP_PASSWORD — show the shape with REDACTED
   placeholders, never real values. index.html loads supabase-js + bcrypt from
   CDNs, then config.js, then app.js. init(): creates the supabase client,
   restores atk_session from localStorage, wires every button, handles the ?u=
   invite prefill. The BUILD constant and how Settings shows it.
5. index.html tour: the three top-level views (view-login, view-forcepw,
   view-app); inside the app the bottom-tab panes (account, history, AL,
   admin); the settings cards; every modal/sheet (person action sheet, excuse
   modal, stats modal, export sheet, invite modal, airman edit modal).
   showView()/switchPane() just toggle .hidden — show that tiny mechanism.
6. Login & roles & permissions: the login combobox (type-to-filter,
   rope-ordered); ensureMTLAccount(); doLogin() with BCRYPT.compareSync;
   session id in localStorage; must_change_password forces the set-password
   screen. The permission helpers, each with code + why: myRole(), isOwner(),
   isMTL() (role OR rope — the v29 fix that un-locked rope-MTLs), isRedRope(),
   canAdmin() (owner/MTL/red → admin tab), canEditAL() (owner/MTL/red →
   hierarchy editing), canEditSchedule() (adds yellow ropes → schedule
   editing). roleWeight() ordering owner → MTL → red → yellow → green → A–Z.
7. Live sync: subscribeRealtime() opens sb.channel("atk-live") with
   postgres_changes listeners on checkins/airmen/leaders/al_schedule_slots/
   locations → reload + rerender; the header dot is green when SUBSCRIBED, red
   otherwise; critical detail: tables must be added to the supabase_realtime
   publication or events never arrive.
8. Marking flow — full end-to-end trace of "tap a name": openSheet() →
   markStatus() builds the row and upserts with onConflict
   "airman_id,mode,accountability_date" → audit() writes the audit_log row →
   optimistic UI (checkins[a.id]=row; renderAccount()) so it feels instant
   while realtime confirms. Excused requires a reason via the excuse modal.
   Late status: blue LATE tag, timestamped in exports.
9. Roster rendering: renderAccount(); inScope()/filteredAirmen() apply search
   text, flight filter (morning) / building filter (GI), remaining-only
   toggle; the stable sink sort pushes accounted/excused to the bottom; the
   stats bar counts accounted/missing/excused/late/total. Morning mode shows
   the flight animal + name, hides building/room; GI mode shows building/room,
   hides flight; Unassigned section at the bottom of GI. flightIcon():
   Alpha 🐶, Bravo 🦆, Charlie 🐐, Delta 🐬 — show the map and where it is used
   (dropdown, edit picker, rows, profile sheet).
10. History & sessions: saveSessionToHistory() — confirm dialog with counts,
    copies checkins→checkin_history (untapped airmen archived as 'missing' —
    the v22 history fix), writes history_sessions totals, deletes today's
    checkins, fires the email report. v24 no-overwrite: multiple saves per
    day per mode are kept, each with its saved_at time; per-session PDF/Excel
    exports pull that session's rows via checkin_history.session_id.
    loadHistory(); exportHistoryPdf() and exportSessionPdf() via the print
    trick (build a print-only DOM, window.print(), phone saves as PDF).
    openStats(): per-airman dot strip + by-mode breakdown from
    checkin_history; stats are all-time.
11. Email reports: settings live in meta (report_targets JSON array of
    {label,key}, report_email_on flag); Web3Forms delivers to exactly one
    inbox per key, so each recipient does the free signup and hands the admin
    their key; web3Send() POSTs to https://api.web3forms.com/submit;
    emailSessionReport() loops the targets; buildSessionReport() composes the
    subject/body. The "Send test email" button existed in v25–v26 and was
    removed in v27 — mention it only as history in one sentence.
12. AL tab: renderALHierarchy() groups leaders by rope (MTLs excluded entirely
    — they live in Admin → Leaders), duty-position textarea with autogrow,
    rope dropdown; setLeaderRope()/setLeaderPosition(). Schedule:
    SCHEDULE_SECTIONS constant mirrors the paper schedule post;
    ensureSchedWeek()/loadSchedWeek()/renderSchedule() with per-slot dropdowns
    (eligibleFor filters by rope; MTLs and trainees are manual-placement
    only); setSlot(); autoGenerate() — per-section pool, avoids last week's
    holder, avoids double-booking; exportSchedulePdf() and
    exportScheduleImage() (canvas-drawn PNG download via Blob + object URL).
13. Admin tab: leaders list (MTLs sorted right under owner via roleWeight;
    roleTag ★/◆; rename / reset-pw / disable / remove), invite-a-future-AL
    (ensureInviteAccount → inviteByText copies invite text, inviteByQR using
    qr.js; inviteUrl() encodes ?u=Name; param stripped with
    history.replaceState after prefill), roster (add/edit modal, flight
    picker with animals, CSV export/import with building,room,name,flight
    header), locations (add/disable; disables reassign those airmen to
    Unassigned after confirm), audit log viewer + CSV export (up to 5000
    rows; csvCell() quoting), Settings cards (change own password, temp
    password viewer + changer writing meta.temp_password, session info with
    build stamp, sign out).
14. styles.css: CSS variables, dark theme, bottom tab bar, card layout, rope
    colors as dark saturated backgrounds with black text, print stylesheet for
    PDF exports.
15. Offline/PWA: manifest.json (standalone, portrait, icons); sw.js —
    versioned CACHE name, SHELL asset list, install→skipWaiting,
    activate→delete old caches→clients.claim, fetch handler: network-first
    for /,/index.html,/app.js,/config.js (config.js became network-first in
    v26 after a stale-cache incident), cache-first for the rest, never caches
    supabase.co. THE GOLDEN RULE: bump BUILD in app.js AND CACHE in sw.js on
    every deploy or phones stay stuck on old code.
16. Two full traces: (a) a leader marks an airman and a second phone updates
    with no refresh; (b) the 3am rollover.
17. "Where to change things" cheat sheet: temp password → Admin → Settings
    (meta.temp_password); flights → FLIGHTS + FLIGHT_ICON; rope colors →
    ROPE_COLOR/ROPE_TINT; rollover time → rollover_if_needed(); adding a
    table → schema + RLS policy + realtime listener + publication.
18. Glossary of every jargon term used.

## Format rules

Fixed-layout PDF with page numbers, a real table of contents, chapter
headings, monospace code blocks with light annotation. Long but scannable —
completeness matters ("everything in the code"), but stay concise per section:
plain sentence first, code second, why third. NEVER include real API keys,
passwords, emails, or personal data — redact all secrets; use placeholder
names like "Doe, Jane" if an example name is needed. Keep real roster member
names out entirely.
