# Deploying the Airmen Accountability Tracker

> **Hosting moved to GitHub Pages — Dec 1, 2026.** The app now lives at
> https://josephvand-del.github.io/airmen-tracker/ and publishes itself on
> every push to `main` — no more Netlify drag-and-drop, no more deploy
> credits. The rest of this guide (Supabase setup, first sign-in, daily
> cycle) is unchanged. The old Netlify link (https://315th.netlify.app)
> still works for now; leaders should switch to the new link.
> After the move, redeploy the two Edge Functions
> (`supabase/functions/send-report`, `supabase/functions/admin-user`) from
> the Supabase dashboard so email reports and admin actions work from the
> new address — their CORS list was updated for it.

Everything is free. You do this once (~15 minutes, no coding), then share
one link with your leaders.

## What you're setting up

- **Supabase** (free): the shared database — every phone reads/writes the
  same roster, live. 500 MB free is years of headroom for 100 people.
- **Netlify Drop** (free): hosts the app itself and gives you the link.

## Step 1 — Create the database (5 min)

1. Go to https://supabase.com and sign up (free).
2. **New project** → name it `airmen-tracker`, pick a region near Texas,
   set a database password (save it somewhere), **Create**.
3. Wait ~2 minutes for it to spin up.
4. Left sidebar → **SQL Editor** → **New query**.
5. Open the file `supabase/schema.sql` from this package, copy the whole
   thing, paste it into the SQL editor, press **Run**.
   - This creates all tables, the 3am-reset logic, the 100-person roster,
     and 25 leader accounts + 1 admin account.
6. Left sidebar → **Project Settings** (gear) → **API**.
   - Copy the **Project URL** (looks like `https://xyzcompany.supabase.co`)
   - Copy the **anon public** key (long string starting with `eyJ`).

## Step 2 — Point the app at your database (2 min)

1. Open `frontend/config.js` in any text editor.
2. Replace `https://YOUR-PROJECT.supabase.co` with your Project URL.
3. Replace `YOUR-ANON-KEY` with your anon key.
4. Save. That's the only code change.

## Step 3 — Put it on the web (GitHub Pages)

Push to the `main` branch of the `airmen-tracker` repo and GitHub Pages
publishes it automatically at https://josephvand-del.github.io/airmen-tracker/.
(Enable Pages once in repo Settings → Pages → Deploy from branch → `main`,
`/ (root)`.) The old Netlify Drop flow still works as a fallback, but the app
files now live at the repo root, not in a `frontend/` folder.

## Step 4 — First sign-in (5 min)

1. Open your new link on your phone.
2. Sign in as **Admin**, password: **`deltaflight`**
   (that's the temp password every account starts with).
3. It will force you to set your own password — do that.
4. Go to the **Admin tab → Leader passwords**: rename `Leader 01`…
   `Leader 25` to your actual leaders' names. (Add/remove accounts there too.)
5. Tell each leader: the link + their account name + temp password
   **`deltaflight`**. On first sign-in the app forces them to pick their own.

## Phones: "install" it

- **iPhone (Safari):** open the link → Share button → **Add to Home Screen**.
- **Android (Chrome):** open the link → ⋮ menu → **Add to Home screen** (or Install app).

It then opens full-screen like a real app.

## How the daily cycle works

- Leaders tap names → ✅ Accounted / ❌ Not accounted / ⚠️ Excused.
- Every phone updates live — no refresh needed.
- At **3:00 AM San Angelo time (America/Chicago)** the board wipes clean
  and yesterday's results are saved to **History** automatically.
  (The reset triggers the first time anyone opens the app after 3am —
  nothing for you to run.)
- **Export missing**: on the Check-in tab → Export → Print/Save as PDF
  (use the phone's "Save as PDF" print option) or Copy as text to paste
  into a message.

## Admin powers

- Reset any leader's password back to the temp password (Admin tab).
- See **who marked whom and when** in the Edit log.
- Add/remove airmen, move rooms, export/import the roster as CSV.
- Tap any airman's stats (📊 in their sheet) for their last-30-days record.

## Good to know

- **Keep the link inside the flight.** Anyone with the link can reach the
  sign-in screen; only people with a leader password can get in or see data.
- The temp password is `deltaflight` — leaders are forced to change it on
  first sign-in, so it stops working for them immediately.
- If someone loses their password, Admin resets it to the temp password.
- Free-tier limits are generous here; if you ever outgrow them, Supabase
  will tell you long before anything breaks.

## Update 2026-09-30 — flights, roles, excused reasons

After the initial deploy, run the new migration once, then redeploy:

1. In Supabase → **SQL Editor** → **New query**: paste the whole
   `supabase/migration_20260930.sql` file and press **Run**.
   - Adds excused-reason notes (survive the 3am reset), the `flight`
     column on the roster, and leader `role`s (owner > mtl > leader).
   - Sets your Admin account's role to `owner`.
2. In Netlify → your site → **Deploys** tab: drag the new
   `frontend-deploy.zip` onto it (or the unzipped `frontend` folder).
3. On each phone: reload the page twice (service-worker cache).

What's new in the app:
- **Flights (Alpha/Bravo/Charlie/Delta)**: assign per airman in the Admin
  tab → Roster (dropdown on each row). In Morning mode a flight filter
  appears above the list; stats and the missing-person export follow the
  filter. Export header names the flight.
- **Roles**: Owner (you, ★) > MTL (◆) > Leader. You promote leaders to
  MTL in Admin → Leaders & roles (dropdown appears only for you).
  MTLs get full access — everything except changing roles. Regular
  leaders never see the Admin tab.
- **Excused reasons**: tapping Excused now asks for a reason (required).
  It shows on the person's sheet, in the export, in history dots, and is
  kept by the 3am archive.

## v5 (2026-09-30) — AL tab
New: 🎖️ AL bottom tab with Hierarchy (rope assignments + duty positions, editable by
owner/MTL/red/yellow ropes; everyone else views) and Weekly schedule (per-slot dropdowns,
auto-generate with rotation, PDF + image export). Sections mirror the BAND weekly schedule:
red/yellow/green rope positions, flight & bay distribution, PT & open ranks.
Deploy steps: (1) run supabase/migration_20260930_al.sql in the Supabase SQL Editor,
(2) upload airmen-tracker-v5-20260930.zip via the Netlify Deploys tab, (3) confirm
Settings shows "App build 2026-09-30-v5".

## v6 (2026-09-30) — rope options: Red/Yellow/Green/OJIT/MTL + color-coded rows
- Rope dropdown (Admin → Leaders & roles AND AL tab → Hierarchy) now offers: Red, Yellow,
  Green, OJIT (rope in training), MTL, Unassigned. Each leader's row gets a rope-colored
  bar + tint that updates instantly on change.
- Auto-generate skips OJIT/MTL ropes (manual placement only); dropdowns still list them.
- No DB migration needed (rope is still a text column). Deploy airmen-tracker-v6-20260930.zip
  via Netlify Deploys tab; confirm "App build 2026-09-30-v6" in Settings.

## v7 (2026-09-30) — mode-specific roster views + managed locations
- Morning tab: rows show name + flight only (no building/room, no group headers).
  Tapping a person shows their flight in the sheet.
- GI party: building filter dropdown (incl. Off Base Housing); rows show building-room,
  no flight. Export scope label follows the building filter.
- Admin → 📍 Locations: add/disable locations; they feed the GI dropdown and the roster
  add form's building select. Roster Edit still accepts free text for building.
- RUN FIRST: supabase/migration_20260930_locations.sql (creates locations table; seeds
  existing buildings + 'Off Base Housing').
- Deploy airmen-tracker-v7-20260930.zip via Netlify Deploys tab; confirm
  "App build 2026-09-30-v7" in Settings.

## v8 (2026-09-30) — FIX: service worker was pinning phones to v4
- Root cause of "stuck on v4": index.html registers ./sw.js, but deploy zips only
  contained 4 files (no sw.js). An old SW from an earlier deploy stayed registered
  on phones, cache-first, cache name never bumped -> served v4 app.js forever.
- Fix: sw.js rewritten with CACHE name tied to the build stamp (bump on every
  deploy alongside BUILD in app.js) + network-first for / and app.js (fresh code
  on every load, cache fallback offline). Old caches are deleted on activate.
- Zips now contain the FULL frontend dir (sw.js, manifest, icons included).
- Deploy airmen-tracker-v8-20260930.zip via Netlify Deploys tab. On the phone:
  open the app once (browser picks up the new SW in background), fully close,
  reopen -> Settings should read "App build 2026-09-30-v8".

## v9 (2026-09-30) — darker rope row tints for readability
- ROPE_TINT darkened (red-200/amber-200/green-200/orange-200/blue-200); dark text stays readable.
- CACHE bumped to atk-shell-2026-09-30-v9. Deploy via Deploys tab; confirm v9 in Settings.

## v10 (2026-09-30) — darker red tint + black text on rope rows
- Red rope rows now #f87171; all rope-tinted rows force black text for readability.
- CACHE bumped to atk-shell-2026-09-30-v10. Deploy via Deploys tab; confirm v10.

## v11 (2026-09-30) — removed Leader/MTL role dropdown from Admin leaders rows
- Admin → Leaders rows now show only the rope dropdown (Red/Yellow/Green/OJIT/MTL/
  Unassigned). Role system untouched underneath; MTL admin grants via DB on request.
- CACHE bumped to atk-shell-2026-09-30-v11. Deploy via Deploys tab; confirm v11.

## v12 (2026-09-30) — fake demo airmen + history PDF export
- DB (already applied): 10 fake airmen (Fake Airman 001-010) across Alpha/Bravo/Charlie/
  Delta/unassigned and 238/239/Off Base Housing; 10 days (9/20-9/29) x morning+gi example
  history in checkin_history + history_sessions aggregates.
- History tab: new "Export PDF" button -> print-doc PDF of the session log
  (date, session, accounted, missing, excused, rate).
- CACHE bumped to atk-shell-2026-09-30-v12. Deploy via Deploys tab; confirm v12.
- To remove the fakes later: Admin -> Roster -> Remove each "Fake Airman 0xx".

## v13 (2026-09-30) — save-session button + per-session history export
- Accountability toolbar: new "Save session" button archives the current mode's
  markings to history (checkin_history + history_sessions for today), then resets
  the roster to unmarked. Confirms first; overwrites if already saved today.
- History tab: every saved session row now has its own PDF export button (per-airman
  detail for that date+mode) alongside the whole-log Export PDF.
- DB (already applied): 2 fake past AL schedule weeks (2026-09-07, 2026-09-14, 45 slots
  each, rope-based assignments). Left the user's real weeks (9/21 empty, 9/28 filled) alone.
- CACHE bumped to atk-shell-2026-09-30-v13. Deploy via Deploys tab; confirm v13.

## v14 (2026-09-30) — missing-first exports, admin jump bar, yellow save btn, email reports
- Session PDF export now lists MISSING first, then excused, then accounted.
- Admin tab: sticky "Jump to section" dropdown pinned under the header; jumps to and
  opens Leaders / Roster / Locations / Email reports / Edit log.
- Save session button is now yellow with black text.
- New Admin card "Session email reports": set an address + auto-send toggle (stored in
  meta). On every save, the session report is emailed automatically (missing first).
  Uses formsubmit.co ajax (no API key); the owner must click the one-time activation
  email after saving the address. No migration needed (meta table exists).
- CACHE bumped to atk-shell-2026-09-30-v14. Deploy via Deploys tab; confirm v14.

## v15 (2026-09-30) — auto-growing duty position fields + marked sink to bottom
- AL hierarchy duty position is now an auto-growing textarea (expands as you type);
  still saves on blur, syncs live.
- Accountability roster: accounted/excused airmen sink to the bottom of the list
  (stable order within groups); unmarked + missing stay on top.
- CACHE bumped to atk-shell-2026-09-30-v15. Deploy via Deploys tab; confirm v15.

## v16 (2026-09-30) — leader card layout rework
- AL tab hierarchy rows: name centered on top; duty position textarea + rope dropdown
  share the row below (description grows from the left, rope select on the right).
- Admin -> Leaders rows: name centered on top; actions (rope, Rename, Reset pw,
  Disable/Enable) in a centered wrap row below. Removed the do-nothing "Leader" tag
  (kept Star Owner / diamond MTL tags).
- CACHE bumped to atk-shell-2026-09-30-v16. Deploy via Deploys tab; confirm v16.

## v17 (2026-09-30) — Invite a future AL (share button on AL tab)
- New "Invite AL" button at the top of the AL tab (owner/MTL only). Opens a modal:
  enter the new AL's display name, then either (a) Email invite: creates the starter
  account (temp password, must-change) and opens a prefilled email draft with the app
  link + sign-in steps, or (b) QR code: creates the account and shows a scannable QR
  (bundled qrcodejs, offline-safe, cached in the PWA shell).
- Invite links look like <site>/?u=DisplayName — the login screen auto-selects their
  name and shows a welcome note; the temp password is given by the inviting leader
  (never embedded in the link/QR).
- CACHE bumped to atk-shell-2026-09-30-v17. Deploy via Deploys tab; confirm v17.

## v18 (2026-09-30) — history cleanup, audit CSV export, multi-email reports, location disable/remove, GI Unassigned
- History tab: Morning/GI Party toggle buttons hidden (like Admin/Settings/AL).
- Admin -> Edit log: "Export all (CSV)" plus from/to date range + "Export range (CSV)"
  (up to 5000 entries, opens as a downloaded CSV).
- Admin -> Session email reports: multiple addresses supported. Type an address, tap Add,
  it lists below with its own Remove button. Auto-send checkbox saved separately.
  First run seeds two removable demo addresses (demo.mtl@example.com,
  demo.redrope@example.com); a legacy single address migrates automatically.
  New addresses get the one-time formsubmit activation ping when auto-send is on.
- Admin -> Locations: each row now has Disable/Enable AND Remove. Disabling (or
  removing) asks for confirmation and moves that location's airmen to Unassigned
  (building="Unassigned", room cleared). Helper text updated.
- GI party tab: airmen with no building appear under an "Unassigned" section at the
  bottom; building dropdown gained an "Unassigned" filter option.
- CACHE bumped to atk-shell-2026-09-30-v18. Deploy via Deploys tab; confirm v18.

## One-time setup: enable Supabase Realtime on the tables (2026-09-30)
Live sync (no-refresh updates) needs each table added to the supabase_realtime
publication — normal DB access does NOT turn this on. Run once in SQL Editor:
  alter publication supabase_realtime add table checkins;
  alter publication supabase_realtime add table airmen;
  alter publication supabase_realtime add table leaders;
  alter publication supabase_realtime add table al_schedule_slots;
  alter publication supabase_realtime add table locations;
("already a member" errors are fine — that table was already on.)
The dot next to your name in the app header is the live indicator: green =
subscribed to the live channel, red = not connected.

## 2026-09-30 — Netlify "operational credits" pause
Netlify's free plan runs on credits and every production deploy spends them.
~20 version uploads burned through the allowance, so Netlify paused production
deploys ("running on operational credits"). The already-published site keeps
working; only new uploads are blocked. Fixes: wait for the monthly credit reset
(date on Usage & billing page), ask Netlify support to reset the stuck flag
(known free-plan issue, Sept 2026), upgrade, or move hosting to Cloudflare
Pages (free, no credits — but new URL for everyone). Lesson: batch tweaks into
fewer deploys instead of one deploy per change.

## v21 (2026-09-30) — permissions, Excel everywhere, flight-aware schedule, admin cleanup
Zip: `~/workspace/your_files/airmen-tracker/airmen-tracker-v21-20260930.zip` (12 files, BUILD + CACHE v21).
**Run this migration first** (Supabase SQL Editor): `supabase/migration_20260930_v21.sql`
adds `leaders.flight` (per-leader flight assignment). Without it, setting a leader's
flight shows "Run the v21 migration SQL first" and PT/Flight-Bay schedule slots stay empty.
Then deploy via Netlify Deploys tab **when credits allow** (see operational-credits note above).
Confirm "App build 2026-09-30-v21" in Admin → Settings → Session.

What changed:
- Single shared MTL login confirmed: owner at top of login, one "MTL" account (temp pw `deltaflight`), then airman leaders. Multiple devices can sign in as MTL.
- Admin tab access: owner, MTL, and red ropes. Yellow/green ropes: hierarchy + schedule are view-only; schedule sub-tab visible to owner/MTL/red/yellow (not green).
- Admin leaders list sorts: owner, MTL, then red → yellow → green → OJIT → unassigned, then name.
- Leaders auto-added to the airmen roster on creation (Unassigned building); "Add all leaders to roster" backfills existing ones. MTL/owner never added.
- Remove leader button (keeps their airman row). Disable keeps them listed but greyed out, blocks sign-in; Enable restores with the old password.
- Rename is now inline (tap Rename → edit → Save) instead of a popup prompt.
- Roster rows show Name first, then flight/building/room.
- All exports are styled Excel (.xlsx): roster, audit log (all/range), history log, per-session. Import accepts .xlsx/.xls/.csv. No CSV exporting anywhere.
- Reset button next to Save session clears the board without archiving. Save session still archives then clears.
- Admin sections, rope groups, and schedule sections all start collapsed; jump-to-section removed.
- Settings tab absorbed into Admin → Settings (password, session, build). About/statuses card moved to top of History.
- AL hierarchy has a per-leader flight dropdown; PT/Open Ranks and Flight & Bay schedule slots only list leaders assigned to that flight (auto-generate respects this too).
- Deep audit: all 43 static buttons wired; every dynamic button/handler verified.

## v22 (2026-09-30) — late status, history fix, login combobox, user menu, remove-leader fix
**Run this migration first** (Supabase SQL Editor): `supabase/migration_20260930_v22.sql`
(it's cumulative — includes v21's `leaders.flight`, so it covers v21-only databases too).
It: (1) adds `leaders.flight` if missing; (2) allows `'late'` on live check-ins;
(3) adds `history_sessions.late`; (4) lets leaders with schedule assignments be removed
(`ON DELETE SET NULL`); (5) replaces `rollover_if_needed()` so the 3am archive stores
every active airman per session (untapped airmen become `'missing'` — they used to vanish
from history) and counts `late` separately.

Then deploy the new zip and reload each phone twice (service-worker cache).
Confirm "App build 2026-09-30-v22" in Admin → Settings → Session.

What changed:
- **🕒 Late status**: new button on the person sheet. Late airmen get a blue "LATE" tag,
  sink to the bottom with the accounted, count separately everywhere, and their export
  note shows the time they were marked ("Late 08:15").
- **History bug fixed (the real one)**: anyone you never tapped now shows up as
  *missing* in per-person history and session exports instead of vanishing entirely.
  This also applies to the 3am auto-archive. Session summaries show late counts.
- **Export order**: missing first, then excused/late/noted, then accounted (PDF, text,
  and the new Excel version of the missing report). "Remaining only" is now "Missing only".
- **Login combobox**: one box — type to filter your name, or tap to drop down the whole
  list (owner ★ → MTL ◆ → red → yellow → green → OJIT → unassigned → A–Z, rope dots).
- **Top-right user menu** (tap your name): Change password + Sign out — available to
  every role, including green/yellow ropes who have no Admin tab.
- **Remove leader fixed**: a leader with schedule assignments can now be removed
  (references are cleared first); it used to fail silently.
- **AL hierarchy**: MTL is hidden from the hierarchy (they're not in the rope chain but
  still appear in schedule pickers); rope groups stay open after you edit someone;
  the duty-position + rope + flight row is stacked so nothing is cramped.
- **Schedule**: PDF and image exports now include every section and slot (empty ones
  show "—"); every leader (including green ropes) can view the schedule sub-tab.
- **Admin**: per-airman 📊 stats button on each roster row; stats are all-time now
  ("All time" label); the roster add form is Name → Flight → Building → Room;
  editing an airman uses a real modal (no popup prompts).
- **Invites**: the email button now says "📧 Open email draft" and the label says it
  opens a draft in your mail app — the app never sent emails directly, it just
  pre-fills the draft for you to send.
- **Email reports**: no more demo addresses seeded; the report only goes to addresses
  the admin adds. Note: file attachments can't ride along via the free email service —
  the email is a rich text report and notes that Excel/PDF exports live in History.

## v23 — 2026-09-30 (reset-bug fix release)
Fixes found by the automated live-site test sweep (2026-09-30 ~18:35):
1. **Reset button root cause FIXED** — v22's new verify-first logic queried
   `checkins.id`, but that table has no `id` column (composite PK), so every tap
   showed "Load failed: column checkins.id does not exist" and returned early.
   Now selects `airman_id`. This was the real reason reset "didn't work again".
2. Schedule image export now downloads via Blob + object URL instead of a data-URL
   href (far more reliable on mobile browsers).
3. Login combobox items now also listen for `click` as a backup to `mousedown`.
No migration needed (DB already on v22). Deploy the v23 zip, reload phones twice,
confirm "App build 2026-09-30-v23" in Admin → Settings → Session.

## v24 — 2026-09-30 (user-notes release)
Built from the user's own test notes (they were written for v23, which shipped
before they arrived — everything below is new in v24):
1. **No more overwrite** — saving a morning/GI session twice in one day now keeps
   BOTH saves. History lists each session separately with its save time, and each
   session's PDF/Excel export pulls exactly that session's detail rows.
   ⚠️ RUN `supabase/migration_20260930_v24.sql` in the Supabase SQL Editor FIRST —
   it drops the one-session-per-day DB rule, links archived rows to their session,
   and rewrites the 3am rollover to match.
2. **Admin → Leadership & roles ordering** — MTLs (role OR rope set to MTL) now sit
   right under the owner, above the red ropes.
3. **AL hierarchy** — no MTL group at all anymore (role=mtl and rope=mtl both
   excluded); MTLs live only in Admin → Leaders.
4. **Invite modal** — the email-draft button and email field are gone. Now:
   📋 Copy invite text (copies the full invite message to paste anywhere) + 🔳 QR code.
5. **Clearer failure toasts** — "Save failed" / "Reset failed" now include the real
   error message so a phone-side failure can actually be diagnosed.
6. Reset fix from v23 carried over (was the "failed again" bug in the notes).
Deploy the v24 zip, reload phones twice, confirm "App build 2026-09-30-v24" in
Admin → Settings → Session.

## v25 — 2026-09-30 (Web3Forms email release)
FormSubmit is out — its activation emails never arrived and its API returned
server errors. Session email reports now go through Web3Forms (free, no
activation click, no backend). The access key is in `config.js` (public form
key by design — it can only deliver to the inbox it was registered with).
1. **Admin → Session email reports** simplified: Web3Forms delivers to exactly
   one inbox (shown in the card), so the add/remove address list is gone.
   Kept: the "Auto-send on save" toggle, plus a new "✉️ Send test email" button
   to verify delivery on demand.
2. **Invite modal**: the email option is back — 📧 Email invite (opens a draft in
   the user's own mail app, the correct way to email a specific recruit since
   Web3Forms can only send to our own inbox), 📋 Copy invite text, 🔳 QR code.
3. Delivery verified: a live test email was accepted by the Web3Forms API
   (`{"success":true}`) during the build.
No migration needed (DB already on v24). Deploy the v25 zip, reload phones
twice, confirm "App build 2026-09-30-v25" in Admin → Settings → Session.

## v26 — 2026-09-30 (stale-config fix)
Bug: "Send test email" failed with "no key" on a phone that had v25's page but a
stale cached `config.js` (grabbed mid-deploy). The service worker treated
`config.js` as cache-first, so the old copy stuck. Fix: `config.js` is now
network-first like `index.html`/`app.js` — it always pulls fresh when online.
The new cache name also busts any poisoned v25 cache on phones.
No migration needed. Deploy the v26 zip, CLOSE ALL TABS of the site, reopen,
reload, confirm "App build 2026-09-30-v26", then hit "Send test email".

## v27 — 2026-09-30 (multi-recipient email reports)
Web3Forms delivers to exactly one inbox per key, so multi-recipient reports now
work via one key per recipient: each person does the free 2-minute signup at
web3forms.com and hands their key to the admin. Admin → Email reports is an
add/remove list again — label (e.g. their name) + pasted key per inbox. Saved in
`meta.report_targets`; seeded once from the config.js key (the admin's inbox).
The "Send test email" button is gone per request. On save, the report POSTs to
each key in turn; the toast reports how many inboxes got it.
No migration needed. Deploy the v27 zip, reload twice, confirm
"App build 2026-09-30-v27".

## v28 — 2026-09-30 (flight animals + invite cleanup)
- Flight symbols: Alpha 🐶 dog, Bravo 🦆 duck, Charlie 🐐 goat, Delta 🐬 dolphin.
  The ✈ airplane is gone everywhere: the flight filter dropdown, the airman edit
  modal's flight picker, and every airman row / profile sheet showing an assigned
  flight (via a new `flightIcon()` helper).
- Invite modal: the email option is removed — invite is now 📋 Copy invite text
  + 🔳 QR code only.
No migration needed. Deploy the v28 zip, reload twice, confirm
"App build 2026-09-30-v28".

## v29 — 2026-09-30 (permissions + temp password)
1. MTL = full admin: staff rights now recognize MTL by role OR rope
   (`isMTL()`), so rope-MTLs get the admin tab and everything in it.
   (Role-MTLs already had it; this was the gap.)
2. Yellow ropes can now edit the weekly schedule (new `canEditSchedule()`:
   owner/MTL/red/yellow). The rope hierarchy editor stays owner/MTL/red.
3. Admin → Settings has a new "Temp password" card: shows the current temp
   password for new/reset leader accounts, with a field to change it. Stored in
   `meta.temp_password` (seeded from the old `deltaflight` default); config.js
   is now only the fallback default.
No migration needed. Deploy the v29 zip, reload twice, confirm
"App build 2026-09-30-v29".
