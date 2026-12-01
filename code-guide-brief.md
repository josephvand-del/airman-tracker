# Builder brief: "Airmen Tracker Code Guide" PDF

A learn-how-it-works code walkthrough of a real app: the Airmen Accountability
Tracker (Delta Flight). Source files live at ~/workspace/airmen-tracker/ —
read them directly:
- frontend/app.js (1770 lines, vanilla JS in one IIFE, "use strict", no framework)
- frontend/index.html (377 lines)
- frontend/styles.css (268 lines)
- frontend/sw.js (65 lines)
- frontend/manifest.json, frontend/config.js
- frontend/qr.js (bundled third-party qrcodejs 1.0.0, ~20KB minified — do NOT dump it, just summarize)
- supabase/schema.sql (304 lines) + supabase/migration_20260930.sql,
  migration_20260930_al.sql, migration_20260930_locations.sql

AUDIENCE: beginner-to-intermediate learner (comfortable with pandas/SQL, newer
to JS/web). Tone: friendly teacher. Explain every piece of jargon on first use
(upsert, RLS, realtime publication, service worker, PWA, bcrypt, advisory lock,
IIFE). Prefer short annotated code excerpts over full dumps; use compact
syntax-plus-inline-comment style.

## Chapters

1. Cover + table of contents. Title: "Airmen Accountability Tracker — Code
   Guide", subtitle "How the whole app works, piece by piece". Version v20,
   Sept 2026.
2. The big picture: architecture. A static frontend (HTML/CSS/JS hosted on
   Netlify/Cloudflare Pages) + Supabase (Postgres database + Realtime). There is
   NO server code of our own — every phone talks directly to Supabase. File
   inventory with line counts and one-line job description each.
3. The database: walk every table —
   airmen (building, room, name, flight, active);
   leaders (display_name unique, password_hash, is_admin, role owner>mtl>leader,
   rope, al_position, must_change_password, active);
   checkins (PK = airman_id+mode+accountability_date; status
   accounted/missing/excused; marked_by; note);
   checkin_history (immutable past rows);
   history_sessions (per-day-per-mode totals, unique date+mode);
   audit_log (who changed what);
   meta (key/value settings incl. current_day and report_emails);
   al_schedule_weeks + al_schedule_slots (unique week+section+slot);
   locations (buildings for GI filter).
   Include the CREATE TABLE statements (compact, educational) but SUMMARIZE the
   100-row roster seed inserts in one sentence. Explain the
   rollover_if_needed() plpgsql function: advisory lock so many phones can't
   double-run it, compares meta.current_day to America/Chicago today, archives
   old checkins into history tables, wipes checkins. Explain RLS honestly:
   every table has an open_all policy for anon (using(true), with check(true))
   — access control lives in the app's leader login, so the site link must stay
   within the flight.
4. config.js + boot: window.ATK_CONFIG holds SUPABASE_URL, SUPABASE_ANON_KEY,
   TEMP_PASSWORD — show the shape with REDACTED placeholders, never real
   values. index.html loads supabase-js + bcrypt from CDNs, then config.js,
   then app.js. init(): creates the supabase client, restores atk_session from
   localStorage, wires every button (wireStatic), handles ?u= invite prefill.
5. index.html tour: three top-level views (view-login, view-forcepw, view-app);
   inside the app, bottom-tab panes (account, history, AL, admin, settings);
   modals/sheets (person action sheet, excuse modal, stats modal, export sheet,
   invite modal). showView()/switchPane() just toggle .hidden.
6. Login & roles: ensureMTLAccount() auto-creates the ONE shared MTL login
   (only if zero MTL-role rows exist); showLogin() builds the dropdown ordered
   owner → MTL → leaders A–Z via roleWeight(); doLogin() checks
   BCRYPT.compareSync against password_hash; session id in localStorage;
   must_change_password forces the Set-password screen (doForcePw).
   myRole()/isOwner()/canAdmin()/canEditAL() gate every permission.
7. Live sync: subscribeRealtime() opens sb.channel("atk-live") with
   postgres_changes listeners on
   checkins/airmen/leaders/al_schedule_slots/locations → reload + rerender; the
   header dot (live-dot) is green when SUBSCRIBED, red otherwise; critical
   detail: tables must be added to the supabase_realtime publication or events
   never arrive.
8. Marking flow — end-to-end trace "tap a name": openSheet() → markStatus()
   builds the row and upserts with onConflict
   "airman_id,mode,accountability_date" → audit() writes the audit_log row →
   optimistic UI (checkins[a.id]=row; renderAccount()) so it feels instant
   while realtime confirms. Excused requires a reason via the excuse modal.
9. Roster rendering: renderAccount(); inScope()/filteredAirmen() apply search
   text, flight filter (morning) / building filter (GI), remaining-only toggle;
   the stable sink sort pushes accounted/excused to the bottom; the stats bar
   counts accounted/missing/excused/total. Morning mode shows flight, hides
   building/room; GI mode shows building/room, hides flight; Unassigned section
   at the bottom of GI.
10. History & sessions: saveSessionToHistory() — confirm dialog with counts,
    overwrite handling, copies checkins→checkin_history, writes
    history_sessions totals, deletes today's checkins, fires the email report.
    loadHistory(); exportHistoryPdf() (whole log, missing first) and
    exportSessionPdf() (one session) via the print trick: build a print-only
    DOM, window.print(), phone saves as PDF. openStats(): per-airman 14-day dot
    strip + by-mode breakdown from checkin_history.
11. Email reports: settings live in meta (report_emails JSON array,
    report_email_on flag; legacy single report_email auto-migrates);
    addReportEmail()/removeReportEmail(); pingReportActivation() —
    formsubmit.co needs one activation click per new address;
    emailSessionReport() POSTs to https://formsubmit.co/ajax/<address> with
    subject/body built by buildSessionReport().
12. AL tab: renderALHierarchy() groups leaders by rope (ROPE_ORDER = red,
    yellow, green, ojit, mtl, unassigned), duty-position textarea with
    autogrow, rope dropdown; setLeaderRope()/setLeaderPosition(). Schedule:
    SCHEDULE_SECTIONS constant mirrors the paper schedule post;
    al_schedule_weeks/al_schedule_slots storage;
    ensureSchedWeek()/loadSchedWeek()/renderSchedule() with per-slot dropdowns
    (eligibleFor filters by rope); setSlot(); autoGenerate() — per-section
    pool, avoids last week's holder, avoids double-booking;
    exportSchedulePdf() and exportScheduleImage() (canvas-drawn PNG download).
13. Admin tab: leaders (roleTag ★/◆, rename / reset-pw / disable; add + invite
    create role='leader' only), invite-a-future-AL (ensureInviteAccount →
    inviteByEmail mailto draft or inviteByQR using qr.js; inviteUrl() encodes
    ?u=Name; param stripped with history.replaceState after prefill), roster
    (add/edit/flight, CSV export/import with building,room,name,flight header),
    locations (add/disable/remove; disable/remove reassigns those airmen to
    Unassigned after confirm), audit log viewer + CSV export (all or date
    range, up to 5000 rows; csvCell() quoting).
14. styles.css: CSS variables, dark theme, bottom tab bar, card layout, rope
    colors as dark saturated backgrounds with black text, print stylesheet for
    PDF exports.
15. Offline/PWA: manifest.json (standalone, portrait, icons); sw.js —
    versioned CACHE name, SHELL asset list, install→skipWaiting,
    activate→delete old caches→clients.claim, fetch handler: network-first for
    /,/index.html,/app.js, cache-first for the rest, never caches supabase.co.
    THE GOLDEN RULE: bump BUILD in app.js AND CACHE in sw.js on every deploy or
    phones stay stuck on old code.
16. Two full traces: (a) a leader marks an airman and a second phone updates
    with no refresh; (b) the 3am rollover.
17. "Where to change things" cheat sheet: temp password → config.js; flights →
    FLIGHTS; rope colors → ROPE_COLOR/ROPE_TINT; rollover time →
    rollover_if_needed(); adding a table → schema + RLS policy + realtime
    listener + publication.
18. Glossary.

## Format rules

Fixed-layout PDF with page numbers, a real table of contents, chapter
headings, monospace code blocks. Long but scannable. NEVER include real API
keys, passwords, emails, or personal data — redact all secrets; use placeholder
names like "Doe, Jane" if an example name is needed. Keep real roster member
names out entirely.
