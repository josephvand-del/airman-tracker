/* ============================================================
   Airmen Accountability Tracker — app logic (vanilla JS)
   Backend: Supabase (Postgres + Realtime). See DEPLOY.md.
   ============================================================ */
(function () {
  "use strict";
  var BUILD = "2026-10-03-v82"; // bump on every deploy so we can verify what's live
  // REMEMBER: also bump CACHE in sw.js on every deploy, or phones keep old code

  var cfg = window.ATK_CONFIG || {};
  var sb = null;
  // Auth is Supabase Auth now: leaders sign in with a real password, the session
  // is a JWT, and every permission is enforced by RLS + RPCs in the database.
  // There is no shared/temp password anywhere in this codebase.

  // ---------- state ----------
  var me = null;                 // logged-in leader row
  var today = null;              // 'YYYY-MM-DD' (America/Chicago) from rollover RPC
  var mode = "nightly";           // single unified accountability screen (old sessions keep their mode labels)
  var airmen = [];               // active airmen
  var leadersById = {};
  var checkins = {};             // airman_id -> {status, marked_by, marked_at, note}
  var q = "";
  var remainingOnly = false; // legacy name kept; now one of null/'missing'/'late'/'excused'
  var statFilter = null; // tapping a stat box filters the roster to that status
  function setStatFilter(v) {
    statFilter = (statFilter === v) ? null : v; // tap again to clear
    remainingOnly = statFilter === "missing";
    paintStatFilter();
    renderRoster();
  }
  function paintStatFilter() {
    document.querySelectorAll("#stats-row .stat.clickable").forEach(function (el) {
      el.classList.toggle("active", el.getAttribute("data-stat") === statFilter);
    });
    var b = $("btn-remaining");
    if (b) b.classList.toggle("on", statFilter === "missing");
  }
  var exportWhat = "custom"; // 'custom' | 'missing' | 'accounted' | 'all' — chosen in the save popup
  var flightFilter = "";             // '' | 'Alpha' | 'Bravo' | 'Charlie' | 'Delta' | '__none'
  var buildingFilter = "";           // '' | location name (GI party mode)
  var HOUSING_ON = true;             // housing (building/room) toggle from meta
  var GRAD_ON = true;                // grad date tracking toggle from meta
  var phaseFilter = "";             // '' | '1' | '2' | '3' | '__none' (phase mode)
  var locations = [];                // active location rows {id, name}
  var sheetAirman = null;
  var auditCache = [];

  var MODES = { morning: "Morning Accountability", gi: "GI Party", phase: "Phase Accountability", nightly: "Nightly Accountability" };
  // Nightly phase deadlines (24h "HH:MM", America/Chicago). Shown in military time, e.g. 2200.
  var PHASE_DEADLINES = { "1": "22:00", "2": "00:00", "3": "02:00" };
  function milTime(hhmm) { return hhmm.replace(":", ""); } // "22:00" -> "2200"
  // minutes since midnight for a deadline; post-midnight times roll past 1440
  // so they stay inside the same accountability day (rollover is at 3am)
  function deadlineMin(hhmm) {
    var p = hhmm.split(":"), v = (+p[0]) * 60 + (+p[1]);
    return v < 180 ? v + 1440 : v;
  }
  // current time in America/Chicago as minutes-since-midnight, same rollover convention
  function chicagoNowMin() {
    var h = 0, m = 0;
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "numeric", hour12: false })
      .formatToParts(new Date()).forEach(function (p) {
        if (p.type === "hour") h = +p.value; if (p.type === "minute") m = +p.value;
      });
    var mins = h * 60 + m;
    return mins < 180 ? mins + 1440 : mins;
  }
  var PHASES = ["1", "2", "3"];
  function phaseLabel(p) { return "Phase " + p; }
  var STATUS_LABEL = { accounted: "Accounted", missing: "Not accounted", excused: "Excused", late: "Late" };
  var FLIGHTS = ["Alpha", "Bravo", "Charlie", "Delta"];
  var FLIGHT_ICON = { Alpha: "🐶", Bravo: "🦆", Charlie: "🐐", Delta: "🐬" };
  function flightIcon(f) { return FLIGHT_ICON[f] || ""; }
  var ROLE_LABEL = { owner: "Owner", mtl: "MTL", leader: "Leader" };

  // ---------- permissions: owner > mtl > red rope > leader ----------
  // role is authoritative (owner/mtl/leader); rope is cosmetic except for
  // the working-rope gates below. The database enforces all of this again.
  function myRole() { return (me && me.role) || "leader"; }
  function isOwner() { return myRole() === "owner"; }
  function isMTL() { return myRole() === "mtl"; }
  function isRedRope() { return myRole() === "leader" && me && me.rope === "red"; }
  function canAdmin() { var r = myRole(); return r === "owner" || r === "mtl"; } // matches admin-user edge fn + admin RPCs: red ropes see staff UI, not account mgmt
  // red ropes get the Admin tab back (leaders/rope management) but can never
  // touch MTL/owner accounts — enforced row-by-row in renderAdminLeaders and
  // by the backend (edge fn + RLS) regardless of what the UI shows
  function canSeeAdmin() { return canAdmin() || (myRole() === "leader" && me && me.rope === "red"); }
  // OJIT is training: sees the board read-only, can't tap it.
  function canMark() {
    if (!me) return false;
    var r = myRole();
    if (r === "owner" || r === "mtl") return true;
    return r === "leader" && me.rope && (me.rope === "red" || me.rope === "yellow" || me.rope === "green");
  }
  // Saving / resetting a session: owner, MTL, red and yellow ropes only.
  // Green ropes mark the board; they don't archive it.
  function canSave() {
    if (!me) return false;
    var r = myRole();
    if (r === "owner" || r === "mtl") return true;
    return r === "leader" && me.rope && (me.rope === "red" || me.rope === "yellow");
  }
  function isStaff() {
    if (!me) return false;
    var r = myRole();
    return r === "owner" || r === "mtl" || (r === "leader" && me.rope === "red");
  }

  // ---------- helpers ----------
  function $(id) { return document.getElementById(id); }
  function esc(s) {    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  // ouroboros rattlesnake spinner — blue & gold like the 315th Rattlers poster
  function ouroSVG() {
    return '<svg class="ouro" viewBox="0 0 120 120" aria-hidden="true">' +
      // coiled body (1.25 turns, tapering)
      '<path d="M 60 18 A 42 42 0 1 1 38 24" fill="none" stroke="#1e3a8a" stroke-width="16" stroke-linecap="round"/>' +
      '<path d="M 60 18 A 42 42 0 1 1 38 24" fill="none" stroke="#2f5fd0" stroke-width="16" stroke-dasharray="10 7" opacity="0.7"/>' +
      // gold scale highlights
      '<path d="M 60 18 A 42 42 0 1 1 38 24" fill="none" stroke="#f5c04a" stroke-width="16" stroke-dasharray="3 14" opacity="0.9"/>' +
      // inner coil shadow for depth
      '<path d="M 60 34 A 26 26 0 1 0 74 40" fill="none" stroke="#172f6e" stroke-width="10" stroke-linecap="round" opacity="0.85"/>' +
      // tail rattle at the end
      '<g transform="translate(38,24) rotate(-30)">' +
      '<rect x="-4" y="-14" width="8" height="6" rx="2" fill="#d9a441"/>' +
      '<rect x="-4" y="-8" width="8" height="6" rx="2" fill="#f5c04a"/>' +
      '<rect x="-4" y="-2" width="8" height="6" rx="2" fill="#d9a441"/>' +
      "</g>" +
      // rattlesnake head (angular, mouth open, biting tail)
      '<g transform="translate(60,18)">' +
      '<path d="M -14 -6 L 2 -10 L 14 -2 L 10 8 L -8 10 L -16 2 Z" fill="#2f5fd0"/>' +
      '<path d="M -14 -6 L 2 -10 L 14 -2 L 6 0 L -8 2 Z" fill="#f5c04a" opacity="0.85"/>' +
      // eyes
      '<ellipse cx="-4" cy="-3" rx="3.2" ry="2.6" fill="#f5c04a"/>' +
      '<ellipse cx="6" cy="-4" rx="3.2" ry="2.6" fill="#f5c04a"/>' +
      '<circle cx="-4" cy="-3" r="1.4" fill="#0d1626"/>' +
      '<circle cx="6" cy="-4" r="1.4" fill="#0d1626"/>' +
      // fangs
      '<path d="M -2 6 L 0 12 L 2 6 Z" fill="#fff"/>' +
      '<path d="M 6 5 L 8 11 L 10 5 Z" fill="#fff"/>' +
      // forked tongue
      '<path d="M 12 4 L 20 6 L 24 3 M 20 6 L 24 9" stroke="#c0392b" stroke-width="2" fill="none" stroke-linecap="round"/>' +
      "</g></svg>";
  }
  function spinnerHTML(label) {
    return '<span class="inline-spin">' + ouroSVG() + '<span class="muted">' + esc(label || "Loading…") + "</span></span>";
  }
  // password strength: 8+ chars, one capital, one special symbol.
  // returns null when strong, otherwise the reason string.
  function pwStrong(pw) {
    pw = String(pw || "");
    if (pw.length < 8) return "Use at least 8 characters.";
    if (!/[A-Z]/.test(pw)) return "Include at least one CAPITAL letter.";
    if (!/[^A-Za-z0-9]/.test(pw)) return "Include at least one special symbol (e.g. !@#).";
    return null;
  }
  // paged read that walks past the server's 1000-row cap — pass the built query, get everything.
  // throws (instead of silently truncating) past 20000 rows so an export never
  // quietly drops people — the caller tells the user to narrow the range.
  async function fetchAll(query, pageSize) {    pageSize = pageSize || 1000;
    var out = [], from = 0;
    for (;;) {
      var r = await query.range(from, from + pageSize - 1);
      if (r.error) throw r.error;
      out = out.concat(r.data || []);
      if (!r.data || r.data.length < pageSize) break;
      from += pageSize;
      if (from > 20000) throw new Error("truncated at 20000 rows");
    }
    return out;
  }
  var MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  function fmtDate(ymd) {
    if (!ymd) return "";
    var p = ymd.split("-");
    return MONTHS[parseInt(p[1], 10) - 1] + " " + parseInt(p[2], 10) + ", " + p[0];
  }
  function fmtTime(ts) {
    if (!ts) return "";
    // America/Chicago — the phone's timezone is never trusted for accountability times
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Chicago", hour: "numeric", minute: "2-digit", hour12: true,
      }).format(new Date(ts));
    } catch (e) {
      var d = new Date(ts);
      var h = d.getHours(), m = d.getMinutes();
      var ap = h >= 12 ? "PM" : "AM";
      h = h % 12; if (h === 0) h = 12;
      return h + ":" + (m < 10 ? "0" + m : m) + " " + ap;
    }
  }
  // accountability "today" in JS: Chicago time minus 3h (the 3 AM day boundary)
  function acctTodayStr() {
    try {
      var d = new Date(Date.now() - 3 * 3600 * 1000);
      var p = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(d);
      var m = {};
      p.forEach(function (x) { m[x.type] = x.value; });
      return m.year + "-" + m.month + "-" + m.day;
    } catch (e) {
      return new Date().toISOString().slice(0, 10);
    }
  }
  var toastTimer = null;
  var inviteName = null; // ?u=Name from an invite link/QR
  function toast(msg, isErr) {
    var t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    t.classList.toggle("err", !!isErr);
    clearTimeout(toastTimer);
    // errors stick around; info toasts fade
    toastTimer = setTimeout(function () { t.classList.add("hidden"); }, isErr ? 8000 : 2200);
  }
  function showView(id) {
    ["view-boot", "view-login", "view-app"].forEach(function (v) {
      $(v).classList.toggle("hidden", v !== id);
    });
  }

  // ---------- modal manager ----------
  // Every popup goes through trapOpen/trapClose so that:
  //  - the phone back button closes the popup instead of leaving the site
  //  - Escape closes the topmost popup
  //  - clicking the dimmed area outside a popup closes it
  var modalStack = [];
  var closingViaButton = null;
  function hideEl(id) {
    var el = $(id);
    if (el) el.classList.add("hidden");
    if (id === "person-sheet") { var b = $("sheet-backdrop"); if (b) b.classList.add("hidden"); }
  }
  function trapOpen(id) {
    if (modalStack.indexOf(id) === -1) {
      modalStack.push(id);
      try { history.pushState({ atkModal: id }, ""); } catch (e) {}
    }
    var el = $(id);
    if (el) el.classList.remove("hidden");
    if (id === "person-sheet") { var b = $("sheet-backdrop"); if (b) b.classList.remove("hidden"); }
    // move focus into the popup for keyboard users
    setTimeout(function () {
      var m = $(id);
      if (!m) return;
      var f = m.querySelector("input, select, textarea, button:not([disabled])");
      if (f) { try { f.focus({ preventScroll: true }); } catch (e2) { try { f.focus(); } catch (e3) {} } }
    }, 60);
  }
  function trapClose(id) {
    var i = modalStack.lastIndexOf(id);
    if (i !== -1) modalStack.splice(i, 1);
    hideEl(id);
    // unwind the history entry we pushed — the popstate this triggers is ignored
    try {
      if (history.state && history.state.atkModal === id) {
        closingViaButton = id;
        history.back();
      }
    } catch (e) {}
  }
  window.addEventListener("popstate", function () {
    if (closingViaButton) { closingViaButton = null; return; }
    var topId = modalStack[modalStack.length - 1];
    var topEl = topId && $(topId);
    if (topEl && topEl.hasAttribute("data-forced")) {
      // forced password screen: re-push so the back button can't escape it
      try { history.pushState({ atkModal: topId }, ""); } catch (e) {}
      return;
    }
    var id = modalStack.pop();
    if (id) hideEl(id);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && modalStack.length) {
      var topId2 = modalStack[modalStack.length - 1];
      var topEl2 = topId2 && $(topId2);
      if (topEl2 && topEl2.hasAttribute("data-forced")) return;
      trapClose(modalStack[modalStack.length - 1]);
    }
  });
  // click the dimmed area outside any popup card to close it
  document.addEventListener("click", function (e) {
    var t = e.target;
    if (t && t.classList && t.classList.contains("modal") && t.id && modalStack.indexOf(t.id) !== -1) {
      if (t.hasAttribute("data-forced")) return;
      trapClose(t.id);
    }
  });
  // in-app confirm dialog (replaces native confirm(), which headless/automated
  // browsers auto-dismiss and which gives no styling control)
  var confirmSettle = null;
  function askConfirm(title, msg, yesLabel, cb) {
    $("confirm-title").textContent = title || "Are you sure?";
    $("confirm-msg").textContent = msg || "";
    $("confirm-yes").textContent = yesLabel || "Yes";
    $("confirm-no").classList.remove("hidden");
    confirmSettle = function (v) { if (v && cb) cb(); };
    trapOpen("confirm-modal");
  }
  function askConfirmP(title, msg, yesLabel) {
    return new Promise(function (resolve) {
      askConfirm(title, msg, yesLabel, null);
      confirmSettle = resolve;
    });
  }
  // one-button info popup (reuses the confirm modal shell)
  function showInfo(title, msg) {
    $("confirm-title").textContent = title || "Done";
    $("confirm-msg").textContent = msg || "";
    $("confirm-yes").textContent = "OK";
    $("confirm-no").classList.add("hidden");
    confirmSettle = function () {
      $("confirm-no").classList.remove("hidden");
    };
    trapOpen("confirm-modal");
  }

  // ---------- boot ----------
  document.addEventListener("DOMContentLoaded", init);

  async function init() {
    var bs = $("boot-snake"); if (bs) bs.innerHTML = ouroSVG();
    if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.indexOf("YOUR-PROJECT") !== -1) {
      document.body.innerHTML =
        '<div style="padding:40px;font-family:sans-serif;color:#fff;background:#0b1628;min-height:100vh">' +
        "<h2>Setup needed</h2><p>Open <b>config.js</b> and paste your Supabase URL and anon key. See DEPLOY.md.</p></div>";
      return;
    }
    sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

    wireStatic();

    // service worker (moved here from the inline script so CSP can stay strict)
    try {
      if ("serviceWorker" in navigator) {
        window.addEventListener("load", function () {
          navigator.serviceWorker.register("./sw.js").catch(function () {});
        });
      }
    } catch (e) {}

    // invite link / QR (?u=DisplayName): prefill on the login screen
    try {
      var q = new URLSearchParams(location.search);
      inviteName = q.get("u");
      if (inviteName) history.replaceState(null, "", location.pathname);
    } catch (e) {}

    // restore Supabase Auth session (real JWT, auto-refreshed by the client)
    try {
      var sess = await sb.auth.getSession();
      if (sess.data.session) {
        var meR = await sb.from("leaders").select("*")
          .eq("auth_user_id", sess.data.session.user.id).eq("active", true).maybeSingle();
        if (meR.data) { return enterApp(meR.data); }
        await sb.auth.signOut();
      }
    } catch (e) {}
    // if the token dies while the app is open, drop back to the login screen
    sb.auth.onAuthStateChange(function (ev) {
      if (ev === "SIGNED_OUT" && me) { me = null; showLogin(); }
    });
    await showLogin();
  }

  function wireStatic() {
    $("login-btn").addEventListener("click", doLogin);
    $("al-share-btn").addEventListener("click", openInvite);
    $("al-export-btn").addEventListener("click", openALExport);
    $("al-export-close").addEventListener("click", function () { trapClose("al-export-modal"); });
    $("al-export-pdf-btn").addEventListener("click", function () { trapClose("al-export-modal"); exportALPdf(alExportRowsCache); });
    $("al-export-xlsx-btn").addEventListener("click", function () { trapClose("al-export-modal"); exportALExcel(alExportRowsCache); });
    $("invite-close").addEventListener("click", closeInvite);
    $("invite-text-btn").addEventListener("click", inviteByText);
    $("invite-modal").addEventListener("click", function (e) { if (e.target === $("invite-modal")) closeInvite(); });
    $("login-password").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
    $("login-username").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
    // admin accordion: opening one section closes the others
    document.querySelectorAll("#pane-admin details.card").forEach(function (d) {
      d.addEventListener("toggle", function () {
        if (d.open) {
          document.querySelectorAll("#pane-admin details.card").forEach(function (o) {
            if (o !== d && o.open) o.open = false;
          });
          setTimeout(function () { d.scrollIntoView({ block: "start", behavior: "smooth" }); }, 60);
        }
      });
    });
    // phone / computer view toggle (auto-detects wide screens; manual override sticks)
    var viewMode = null;
    try { viewMode = localStorage.getItem("atk-view-mode"); } catch (e) {}
    function applyViewMode() {
      var isDesktop;
      if (viewMode === "desktop") isDesktop = true;
      else if (viewMode === "phone") isDesktop = false;
      else isDesktop = window.innerWidth >= 900;
      document.body.classList.toggle("desktop", isDesktop);
      var b = $("user-menu-view");
      if (b) b.textContent = isDesktop ? "📱 Phone view" : "💻 Computer view";
    }
    $("user-menu-view").addEventListener("click", function (e) {
      e.stopPropagation();
      var isDesktop = document.body.classList.contains("desktop");
      viewMode = isDesktop ? "phone" : "desktop";
      try { localStorage.setItem("atk-view-mode", viewMode); } catch (e2) {}
      applyViewMode();
      $("user-menu").classList.add("hidden");
      toast(viewMode === "desktop" ? "Computer view" : "Phone view");
      if (me) renderRoster(); // re-split the two-column board immediately
    });
    window.addEventListener("resize", function () {
      if (!viewMode) { applyViewMode(); if (me) renderRoster(); } // only auto-switch when the user hasn't picked
    });
    applyViewMode();
    $("hdr-user").addEventListener("click", function (e) { e.stopPropagation(); $("user-menu").classList.toggle("hidden"); });
    $("hdr-user").addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); $("user-menu").classList.toggle("hidden"); }
    });
    document.addEventListener("click", function (e) {
      var m = $("user-menu");
      if (m && !m.classList.contains("hidden") && !e.target.closest(".user-wrap")) m.classList.add("hidden");
    });
    $("user-menu-pw").addEventListener("click", function () { $("user-menu").classList.add("hidden"); openPwSelfModal(); });
    $("user-menu-download").addEventListener("click", function () { $("user-menu").classList.add("hidden"); maybeA2HS(true); });
    $("user-menu-help").addEventListener("click", function () { $("user-menu").classList.add("hidden"); openHelp(); });
    $("user-menu-signout").addEventListener("click", function () { signOut(); });
    $("pw-self-save").addEventListener("click", doPwSelfSave);
    $("pw-self-cancel").addEventListener("click", function () { trapClose("pw-self-modal"); });
    $("pw-reset-save").addEventListener("click", doPwResetSave);
    $("pw-reset-cancel").addEventListener("click", function () { trapClose("pw-reset-modal"); pwResetTargetId = null; });
    // in-app confirm dialog buttons
    $("confirm-yes").addEventListener("click", function () {
      trapClose("confirm-modal");
      var s = confirmSettle; confirmSettle = null;
      if (s) s(true);
    });
    $("confirm-no").addEventListener("click", function () {
      trapClose("confirm-modal");
      var s = confirmSettle; confirmSettle = null;
      if (s) s(false);
    });
    // add-to-home-screen prompt
    $("a2hs-yes").addEventListener("click", a2hsAccept);
    $("a2hs-no").addEventListener("click", function () { trapClose("a2hs-modal"); });
    // roster import preview
    $("import-confirm").addEventListener("click", doImportConfirm);
    $("import-cancel").addEventListener("click", function () { trapClose("import-modal"); importPreview = null; });
    // airman edit modal
    $("am-save").addEventListener("click", saveAirmanModal);
    $("am-cancel").addEventListener("click", function () { trapClose("airman-modal"); });
    // leader edit modal
    $("lm-save").addEventListener("click", saveLeaderModal);
    $("lm-cancel").addEventListener("click", function () { trapClose("leader-modal"); });
    $("phase-filter").addEventListener("change", function (e) { phaseFilter = e.target.value; renderAccount(); });
    var searchTimer = null;
    $("search").addEventListener("input", function (e) {
      clearTimeout(searchTimer);
      var v = e.target.value;
      searchTimer = setTimeout(function () { q = v.trim().toLowerCase(); renderRoster(); }, 250);
    });
    $("flight-filter").addEventListener("change", function (e) { flightFilter = e.target.value; renderRoster(); });
    $("building-filter").addEventListener("change", function (e) { buildingFilter = e.target.value; renderRoster(); });
    $("btn-remaining").addEventListener("click", function () {
      setStatFilter("missing");
    });
    // tapping a stat box filters the roster (tap again to clear)
    document.querySelectorAll("#stats-row .stat.clickable").forEach(function (el) {
      var go = function () { setStatFilter(el.getAttribute("data-stat")); };
      el.addEventListener("click", go);
      el.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
    });
    $("btn-save-session").addEventListener("click", openSavePopup);
    $("btn-reset-session").addEventListener("click", resetSession);
    $("hist-export-pdf").addEventListener("click", exportHistoryPdf);
    $("hist-export-xlsx").addEventListener("click", exportHistoryExcel);
    $("history-list").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest(".sess-exp") : null;
      if (b) {
        if (b.getAttribute("data-fmt") === "xlsx") exportSessionExcel(b.getAttribute("data-s"));
        else exportSessionPdf(b.getAttribute("data-s"));
        return;
      }
      var d = e.target.closest ? e.target.closest(".sess-del") : null;
      if (d) deleteSession(d.getAttribute("data-s"));
    });
    $("report-target-add").addEventListener("click", addReportTarget);
    $("report-email-on").addEventListener("change", toggleReportOn);
    $("help-close").addEventListener("click", function () { trapClose("help-modal"); });
    // little ? buttons — stopPropagation so the ones inside <summary> don't toggle the section
    document.addEventListener("click", function (e) {
      var b = e.target && e.target.closest ? e.target.closest(".help-q") : null;
      if (!b) return;
      e.preventDefault(); e.stopPropagation();
      showHelpQ(b.getAttribute("data-help"));
    });
    $("hist-from").addEventListener("change", renderHistoryList);
    $("hist-to").addEventListener("change", renderHistoryList);
    $("hist-range-clear").addEventListener("click", function () {
      $("hist-from").value = ""; $("hist-to").value = ""; renderHistoryList();
    });
    $("sc-prev").addEventListener("click", function () { scWeekOffset--; renderScorecard(); });
    $("sc-next").addEventListener("click", function () { if (scWeekOffset < 0) { scWeekOffset++; renderScorecard(); } });
    $("export-close").addEventListener("click", function () { trapClose("export-modal"); });
    $("export-what").addEventListener("change", function (e) { exportWhat = e.target.value; openSavePopup(); });
    $("export-pdf").addEventListener("click", function () { saveWithExport("pdf"); });
    $("export-xlsx").addEventListener("click", function () { saveWithExport("xlsx"); });
    $("export-copy").addEventListener("click", function () { saveWithExport("text"); });
    $("save-just").addEventListener("click", function () { saveWithExport("just"); });
    document.querySelectorAll(".bottom-tab").forEach(function (b) {
      b.addEventListener("click", function () { switchPane(b.getAttribute("data-pane")); });
    });
    // 341 tab
    $("f341-last").addEventListener("input", function (e) { f341Airman = null; f341Search(e.target.value); });
    $("f341-last").addEventListener("blur", function () { setTimeout(f341SyncManual, 150); });
    $("f341-kind-disc").addEventListener("click", function () { f341SetKind("discrepancy"); });
    $("f341-kind-exc").addEventListener("click", function () { f341SetKind("excellence"); });
    $("f341-save").addEventListener("click", f341Save);
    $("f341-close").addEventListener("click", function () { trapClose("f341-modal"); });
    $("f341-stats-close").addEventListener("click", function () { trapClose("f341-stats-modal"); });
    $("f341-stats-print").addEventListener("click", f341PrintStats);
    // AL tab
    $("al-tab-hierarchy").addEventListener("click", function () { showALView("hierarchy"); });
    $("al-tab-schedule").addEventListener("click", function () { showALView("schedule"); });
    $("al-tab-removals").addEventListener("click", function () { showALView("removals"); });
    $("sched-prev").addEventListener("click", function () {
      schedWeekStart.setDate(schedWeekStart.getDate() - 7); schedWeekId = null;
      loadSchedWeek().then(renderSchedule);
    });
    $("sched-next").addEventListener("click", function () {
      schedWeekStart.setDate(schedWeekStart.getDate() + 7); schedWeekId = null;
      loadSchedWeek().then(renderSchedule);
    });
    $("sched-today").addEventListener("click", function () {
      schedWeekStart = mondayOf(new Date()); schedWeekId = null;
      loadSchedWeek().then(renderSchedule);
    });
    $("sched-autogen").addEventListener("click", autoGenerate);
    $("sched-export-pdf").addEventListener("click", exportSchedulePdf);
    $("sched-export-img").addEventListener("click", exportScheduleImage);
    // person sheet
    $("sheet-close").addEventListener("click", closeSheet);
    $("sheet-backdrop").addEventListener("click", closeSheet);
    $("sheet-ok").addEventListener("click", function () { markStatus("accounted"); });
    $("sheet-late").addEventListener("click", function () { markStatus("late"); });
    $("sheet-excused").addEventListener("click", openExcuseModal);
    $("sheet-undo").addEventListener("click", undoMark);
    $("excuse-confirm").addEventListener("click", confirmExcuse);
    $("excuse-cancel").addEventListener("click", closeExcuseModal);
    $("sheet-stats").addEventListener("click", function () { if (sheetAirman) openStats(sheetAirman); });
    $("sheet-remove").addEventListener("click", requestRemoval);
    $("stats-close").addEventListener("click", function () { trapClose("stats-modal"); });
    $("stats-pdf").addEventListener("click", exportAirmanPdf);
    // settings
    $("set-save").addEventListener("click", changePassword);
    $("set-temppw-save").addEventListener("click", async function () {
      var pw = $("set-temppw").value;
      var err = $("set-temppw-error");
      err.classList.add("hidden");
      var pwErr = pwStrong(pw);
      if (pwErr) { err.textContent = pwErr; err.classList.remove("hidden"); return; }
      var jr = await callAdminUser({ action: "set_temp_password", password: pw });
      if (!jr.ok) { err.textContent = "Save failed: " + (jr.error || ""); err.classList.remove("hidden"); return; }
      $("set-temppw").value = "";
      toast("Temp password updated");
    });
    // housing + grad-date segmented buttons (pretty toggles)
    $("housing-on").addEventListener("click", function () { setHousing(true); });
    $("housing-off").addEventListener("click", function () { setHousing(false); });
    $("graddate-on").addEventListener("click", function () { setGradOn(true); });
    $("graddate-off").addEventListener("click", function () { setGradOn(false); });
    // scheduled email keys
    $("sched-key-save").addEventListener("click", saveSchedKeys);
    // backup download (private storage bucket, owner/MTL only)
    $("dl-backup").addEventListener("click", async function () {
      var err = $("dl-backup-error");
      err.classList.add("hidden");
      var btn = $("dl-backup");
      btn.disabled = true; btn.textContent = "Preparing…";
      try {
        // list files in the backups bucket
        var list = await sb.storage.from("backups").list();
        if (list.error) throw new Error(list.error.message);
        if (!list.data || !list.data.length) throw new Error("No backup file found in storage.");
        // pick the most recent zip
        var zips = list.data.filter(function (f) { return f.name.endsWith(".zip"); });
        if (!zips.length) throw new Error("No backup zip found in storage.");
        zips.sort(function (a, b) { return (b.created_at || "") < (a.created_at || "") ? -1 : 1; });
        var fileName = zips[0].name;
        // generate a signed URL (expires in 60 seconds)
        var signed = await sb.storage.from("backups").createSignedUrl(fileName, 60);
        if (signed.error) throw new Error(signed.error.message);
        // trigger download
        var a = document.createElement("a");
        a.href = signed.data.signedUrl;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        toast("Backup downloading");
      } catch (e) {
        err.textContent = "Download failed: " + (e.message || e);
        err.classList.remove("hidden");
      }
      btn.disabled = false; btn.textContent = "⬇ Download backup";
    });
    $("btn-signout").addEventListener("click", signOut);
    // admin
    $("admin-sync-roster").addEventListener("click", syncLeadersToRoster);
    $("roster-add").addEventListener("click", rosterAdd);
    $("roster-export").addEventListener("click", rosterExportExcel);
    $("roster-import").addEventListener("change", rosterImportFile);
    $("loc-add").addEventListener("click", addLocation);
    $("audit-filter").addEventListener("change", renderAudit);
    $("audit-export-all").addEventListener("click", function () { exportAuditExcel("", ""); });
    $("audit-export-range").addEventListener("click", function () { exportAuditExcel($("audit-from").value, $("audit-to").value); });
    // rollover when the phone wakes back up
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && me) rolloverCheck();
    });
  }

  // ---------- login (Supabase Auth) ----------
  function roleWeight(l) {
    var r = l.role || "leader";
    if (r === "owner") return 0;
    if (r === "mtl") return 1; // MTLs sit right under the owner, above red ropes
    return 2;
  }
  // login combobox: one box — type to filter, or tap to drop down everyone.
  // ordered: owner, MTL, then red → yellow → green → ojit → unassigned, then A–Z.
  async function showLogin() {
    showView("view-login");
    $("login-username").value = "";
    $("login-password").value = "";
    $("login-error").classList.add("hidden");
    var lv = $("login-ver"); if (lv) lv.textContent = BUILD;
    if (inviteName) {
      var note = $("login-invite");
      note.innerHTML = "👋 Welcome aboard, <b>" + esc(inviteName) + "</b>! Sign in with the username and password your leader gave you.";
      note.classList.remove("hidden");
    }
  }

  async function doLogin() {
    var username = $("login-username").value.trim();
    var pw = $("login-password").value;
    $("login-error").classList.add("hidden");
    if (!username) { $("login-error").textContent = "Enter your username."; $("login-error").classList.remove("hidden"); return; }
    if (!pw) { $("login-error").textContent = "Enter your password."; $("login-error").classList.remove("hidden"); return; }
    $("login-btn").disabled = true;
    try {
      // resolve the typed username -> leader id via the public RPC, then
      // authenticate: Supabase Auth verifies the password server-side.
      // the email is synthetic (<leader-uuid>@delta.local) — leaders just
      // type their username and password.
      var r = await sb.rpc("get_login_id", { p_username: username });
      // single generic error on purpose — the screen never says which half was wrong
      if (r.error || !r.data) { $("login-error").textContent = "Username or password is wrong."; $("login-error").classList.remove("hidden"); return; }
      var id = r.data;
      var lr = await sb.auth.signInWithPassword({ email: id + "@delta.local", password: pw });
      if (lr.error) { $("login-error").textContent = "Username or password is wrong."; $("login-error").classList.remove("hidden"); return; }
      var mr = await sb.from("leaders").select("*").eq("auth_user_id", lr.data.user.id).eq("active", true).maybeSingle();
      if (mr.error || !mr.data) {
        await sb.auth.signOut();
        $("login-error").textContent = "Account not linked. Ask your MTL."; $("login-error").classList.remove("hidden"); return;
      }
      if (mr.data.must_change_password) {
        // temp-password login: they must set their own password before entering
        me = mr.data;
        openPwForcedModal();
        return;
      }
      enterApp(mr.data);
    } finally {
      $("login-btn").disabled = false;
    }
  }

  async function enterApp(leader) {
    me = leader;
    finishEnter();
  }

  // show/hide all housing (building/room) UI based on the toggle
  function applyHousingVisibility() {
    var disp = HOUSING_ON ? "" : "none";
    // check-in building filter dropdown
    var bf = $("building-filter"); if (bf) bf.style.display = disp;
    // admin Locations section (manages buildings)
    var loc = $("admin-sec-locations"); if (loc) loc.style.display = disp;
    // roster add form building/room inputs
    var rb = $("roster-bldg"); if (rb && rb.closest(".row")) rb.closest(".row").style.display = disp;
    // airman edit modal building/room inputs
    var amB = $("am-building");
    if (amB && amB.closest(".row")) amB.closest(".row").style.display = disp;
    paintSeg();
    // re-render lists to pick up the change
    if (typeof renderRoster === "function") { try { renderRoster(); } catch (e) {} }
  }
  // pretty segmented buttons for the two display toggles
  function paintSeg() {
    var hon = $("housing-on"), hoff = $("housing-off");
    if (hon) hon.classList.toggle("on", HOUSING_ON);
    if (hoff) hoff.classList.toggle("on", !HOUSING_ON);
    var gon = $("graddate-on"), goff = $("graddate-off");
    if (gon) gon.classList.toggle("on", GRAD_ON);
    if (goff) goff.classList.toggle("on", !GRAD_ON);
  }
  async function setHousing(on) {
    HOUSING_ON = on;
    try {
      await sb.from("meta").upsert({ key: "housing_enabled", value: HOUSING_ON ? "1" : "0" }, { onConflict: "key" });
    } catch (e) { toast("Couldn't save setting", true); return; }
    applyHousingVisibility();
    toast(HOUSING_ON ? "Housing shown" : "Housing hidden");
  }
  async function setGradOn(on) {
    GRAD_ON = on;
    try {
      await sb.from("meta").upsert({ key: "grad_date_enabled", value: GRAD_ON ? "1" : "0" }, { onConflict: "key" });
    } catch (e) { toast("Couldn't save setting", true); return; }
    paintSeg();
    if (typeof renderRoster === "function") { try { renderRoster(); } catch (e2) {} }
    toast(GRAD_ON ? "Grad dates on" : "Grad dates off");
  }

  async function finishEnter() {
    showView("view-app");
    $("hdr-user").textContent = me.display_name + (isOwner() ? " ★" : isMTL() ? " ◆" : "");
    $("set-who").textContent = me.display_name + " (" + ROLE_LABEL[myRole()] + ")";
    $("build-ver").textContent = BUILD;
    if (canSeeAdmin()) $("bottom-admin").classList.remove("hidden");
    var bc = $("backup-card"); if (bc) bc.classList.toggle("hidden", !canAdmin());
    else $("bottom-admin").classList.add("hidden");
    // save / reset is owner/MTL/red/yellow only — green marks, doesn't archive
    $("btn-save-session").classList.toggle("hidden", !canSave());
    $("btn-reset-session").classList.toggle("hidden", !canSave());
    var bv = $("backup-ver"); if (bv) bv.textContent = "· " + BUILD;
    var lv = $("login-ver"); if (lv) lv.textContent = BUILD;
    $("al-share-btn").classList.toggle("hidden", !canAdmin());
    // phase filter options carry the nightly deadline in military time
    $("phase-filter").innerHTML = '<option value="">🎖️ All phases</option>' +
      PHASES.map(function (p) {
        return '<option value="' + p + '">🎖️ ' + phaseLabel(p) + " — " + milTime(PHASE_DEADLINES[p]) + "</option>";
      }).join("") +
      '<option value="__none">Unassigned</option>';
    // load display toggles (default ON) — via the public app_config RPC
    // (meta is admin-only now; the RPC exposes just these two safe keys)
    try {
      var cr = await sb.rpc("app_config");
      if (!cr.error && cr.data) {
        HOUSING_ON = cr.data.housing_enabled !== "0";
        GRAD_ON = cr.data.grad_date_enabled !== "0";
      }
    } catch (e) { HOUSING_ON = true; GRAD_ON = true; }
    applyHousingVisibility();
    await rolloverCheck();
    await loadLeaders();
    await loadLocations();
    await loadAirmen();
    await loadCheckins();
    renderAll();
    loadReportSettings();
    loadDeliveries();
    loadSchedMail();
    subscribeRealtime();
    paintOnline();
    flushQueue(); // replay any marks queued while offline
    // live phase-deadline countdown (ticks every minute while on Check-in)
    if (!window._dlTimer) {
      window._dlTimer = setInterval(function () {
        if (phaseFilter && me && !$("pane-account").classList.contains("hidden")) renderDeadlines();
      }, 60000);
    }
  }

  async function signOut() {
    try { await sb.auth.signOut(); } catch (e) {}
    location.reload();
  }

  // ---------- rollover (3am America/Chicago) ----------
  async function rolloverCheck() {
    var r = await sb.rpc("rollover_if_needed");
    if (r.error) { toast("Rollover check failed"); return; }
    var newDay = r.data;
    if (today && newDay !== today) {
      // day rolled while we watched — refresh everything
      await loadCheckins();
      renderAll();
      toast("New day — statuses reset, yesterday saved to History");
    }
    today = newDay;
    $("hdr-date").textContent = fmtDate(today) + " · San Angelo, TX";
  }

  // ---------- data ----------
  async function loadLeaders() {
    var r = await sb.from("leaders").select("*").order("display_name");
    leadersById = {};
    (r.data || []).forEach(function (l) { leadersById[l.id] = l; });
    window._leadersAll = r.data || [];
    // disabled or removed mid-session? kick to the login screen immediately
    if (me && (!leadersById[me.id] || !leadersById[me.id].active)) {
      signOut();
      return;
    }
    if (me && leadersById[me.id]) {
      me = leadersById[me.id];
      $("hdr-user").textContent = me.display_name + (isOwner() ? " ★" : isMTL() ? " ◆" : "");
      $("bottom-admin").classList.toggle("hidden", !canSeeAdmin());
      $("al-share-btn").classList.toggle("hidden", !canAdmin());
    }
  }
  async function loadAirmen() {
    var r = await sb.from("airmen").select("*").eq("active", true).order("building").order("room").order("name");
    if (r.error) {
      // never silently render an empty roster — that's how airmen get "lost"
      $("roster").innerHTML = '<div class="empty-note">Couldn\'t load the roster. Check connection and pull to refresh.</div>';
      return;
    }
    airmen = r.data || [];
    // grad-date auto-flag is server-side now (flag_grad_due, Chicago date) —
    // the client never flips removal flags on its own.
  }
  async function loadLocations() {
    var r = await sb.from("locations").select("id,name,active").eq("active", true).order("name");
    if (r.error) { locations = []; return; } // pre-migration: locations table missing
    locations = r.data || [];
    // GI party building dropdown
    var keep = buildingFilter;
    var bf = $("building-filter");
    bf.innerHTML = '<option value="">🏢 All buildings</option>' +
      locations.map(function (l) { return '<option value="' + esc(l.name) + '">🏢 ' + esc(l.name) + "</option>"; }).join("") +
      '<option value="__unassigned">Unassigned</option>';
    buildingFilter = (keep === "__unassigned" || locations.some(function (l) { return l.name === keep; })) ? keep : "";
    bf.value = buildingFilter;
    // roster add form building select
    var rb = $("roster-bldg");
    if (rb) rb.innerHTML = locations.map(function (l) { return '<option value="' + esc(l.name) + '">🏢 ' + esc(l.name) + "</option>"; }).join("");
  }
  var checkinsFailed = false;
  async function loadCheckins() {
    checkins = {};
    checkinsFailed = false;
    if (!today) return;
    var r = await sb.from("checkins").select("*").eq("accountability_date", today).eq("mode", mode);
    if (r.error) {
      // a blank board and a failed load look identical — flag it so nobody
      // "marks" airmen against a board that never loaded
      checkinsFailed = true;
      $("roster").innerHTML = '<div class="empty-note">Couldn\'t load tonight\'s marks. Check connection and pull to refresh.</div>';
      return;
    }
    (r.data || []).forEach(function (c) { checkins[c.airman_id] = c; });
  }

  // realtime events arrive in bursts (a 100-row save = 100 events) — debounce
  // so a burst collapses into a single reload instead of a reload storm
  var rtTimers = {};
  function rtDebounced(key, ms, fn) {
    if (rtTimers[key]) clearTimeout(rtTimers[key]);
    rtTimers[key] = setTimeout(function () { rtTimers[key] = null; fn(); }, ms);
  }
  function subscribeRealtime() {
    var dot = $("live-dot");
    sb.channel("atk-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "checkins" }, function () {
        rtDebounced("checkins", 400, function () { loadCheckins().then(renderAccount); });
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "airmen" }, function () {
        rtDebounced("airmen", 400, function () {
          loadAirmen().then(function () { renderAccount(); if (canAdmin()) renderAdminRoster(); });
        });
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "leaders" }, function () {
        rtDebounced("leaders", 400, function () {
          loadLeaders().then(function () {
            if (canAdmin() && !$("pane-admin").classList.contains("hidden")) renderAdminLeaders();
            if (!$("pane-al").classList.contains("hidden")) renderALHierarchy();
          });
        });
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "al_schedule_slots" }, function () {
        rtDebounced("slots", 400, function () {
          if (!$("pane-al").classList.contains("hidden") && !$("al-view-schedule").classList.contains("hidden"))
            loadSchedWeek().then(renderSchedule);
        });
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "locations" }, function () {
        rtDebounced("locations", 400, function () {
          loadLocations().then(function () {
            if (canAdmin() && !$("pane-admin").classList.contains("hidden")) renderAdminLocations();
          });
        });
      })
      .subscribe(function (status) { dot.classList.toggle("off", status !== "SUBSCRIBED"); });
  }

  // ---------- offline mark queue (IndexedDB) ----------
  // No signal in the dorm? Taps apply on screen instantly AND are stored on the
  // phone; when signal returns they replay to the server in order (last write wins).
  var DBP = null;
  function idb() {
    if (DBP) return DBP;
    DBP = new Promise(function (resolve, reject) {
      try {
        var rq = indexedDB.open("atk-offline", 1);
        rq.onupgradeneeded = function () { rq.result.createObjectStore("marks", { keyPath: "id", autoIncrement: true }); };
        rq.onsuccess = function () { resolve(rq.result); };
        rq.onerror = function () { reject(rq.error); };
      } catch (e) { reject(e); }
    });
    return DBP;
  }
  async function queueMark(item) {
    try {
      var db = await idb();
      await new Promise(function (res, rej) {
        var tx = db.transaction("marks", "readwrite");
        tx.objectStore("marks").add(item);
        tx.oncomplete = res; tx.onerror = function () { rej(tx.error); };
      });
    } catch (e) {}
  }
  async function dropQueued(airman_id, modeStr) {
    try {
      var db = await idb();
      var items = await new Promise(function (res, rej) {
        var rq = db.transaction("marks", "readonly").objectStore("marks").getAll();
        rq.onsuccess = function () { res(rq.result || []); };
        rq.onerror = function () { rej(rq.error); };
      });
      var stale = items.filter(function (x) { return x.airman_id === airman_id && x.mode === modeStr; });
      for (var i = 0; i < stale.length; i++) {
        await new Promise(function (res) {
          var tx = db.transaction("marks", "readwrite");
          tx.objectStore("marks").delete(stale[i].id);
          tx.oncomplete = res; tx.onerror = res;
        });
      }
    } catch (e) {}
  }
  async function flushQueue() {
    if (!me || !navigator.onLine) return;
    try {
      var db = await idb();
      var items = await new Promise(function (res, rej) {
        var rq = db.transaction("marks", "readonly").objectStore("marks").getAll();
        rq.onsuccess = function () { res(rq.result || []); };
        rq.onerror = function () { rej(rq.error); };
      });
      if (!items.length) return;
      items.sort(function (a, b) { return a.ts - b.ts; });
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var r = await sb.from("checkins").upsert(
          { airman_id: it.airman_id, mode: it.mode, status: it.status, note: it.note || null },
          { onConflict: "airman_id,mode,accountability_date" });
        if (r.error) return; // stop on first failure — retry on the next flush
        await new Promise(function (res) {
          var tx = db.transaction("marks", "readwrite");
          tx.objectStore("marks").delete(it.id);
          tx.oncomplete = res; tx.onerror = res;
        });
      }
      await loadCheckins(); renderAccount();
      toast("Offline marks synced");
    } catch (e) {}
  }
  function paintOnline() {
    var b = $("offline-badge");
    if (b) b.classList.toggle("hidden", navigator.onLine);
  }
  window.addEventListener("online", function () { paintOnline(); flushQueue(); });
  window.addEventListener("offline", paintOnline);

  // ---------- marking ----------
  var STATUS_BTN = {
    accounted: ["✅ ACCOUNTED", "ok"],
    late: ["🕒 LATE", "late"],
    excused: ["⚠️ EXCUSED / OTHER", "warn"],
  };
  function openSheet(a) {
    sheetAirman = a;
    var bits = [];
    if (a.flight) bits.push(flightIcon(a.flight) + " " + esc(a.flight));
    if (a.phase) bits.push("P" + esc(a.phase));
    if (HOUSING_ON && a.building && a.building !== "Unassigned") bits.push("🏢 " + esc(a.building) + (a.room ? "-" + esc(a.room) : ""));
    $("sheet-sub").textContent = "";
    $("sheet-sub").innerHTML = bits.join(" · ");
    var c = checkins[a.id];
    var marked = !!(c && c.status);
    var canM = canMark();
    // marked? show ONLY the current status as a dead button + Undo underneath.
    // unmarked? show the three status buttons. (No NOT ACCOUNTED button —
    // unmarked IS the missing count, shown in the stat bar.)
    $("sheet-mark-btns").classList.toggle("hidden", marked || !canM);
    $("sheet-marked-btns").classList.toggle("hidden", !marked || !canM);
    if (marked) {
      var cur = $("sheet-current");
      var lbl = STATUS_BTN[c.status] || [STATUS_LABEL[c.status] || c.status, ""];
      cur.textContent = lbl[0] + " ✓";
      cur.className = "btn status big " + lbl[1];
      $("sheet-last").textContent = "Now: " + (STATUS_LABEL[c.status] || c.status) +
        " · " + fmtTime(c.marked_at) + " by " + leaderName(c.marked_by) + (c.note ? " — " + c.note : "");
    } else {
      $("sheet-last").textContent = canM ? "Not marked yet" : "OJIT is training mode — marking is read-only for you.";
    }
    $("sheet-name").textContent = a.name;
    $("sheet-note").value = (c && c.note) ? c.note : "";
    var noteField = $("sheet-note").closest(".field");
    if (noteField) noteField.style.display = (marked || !canM) ? "none" : "";
    // removal requests are staff-only (red ropes + admins)
    $("sheet-remove").style.display = isStaff() ? "" : "none";
    trapOpen("person-sheet");
  }
  function closeSheet() {
    trapClose("person-sheet");
    sheetAirman = null;
  }
  function leaderName(id) { return (leadersById[id] && leadersById[id].display_name) || "?"; }

  // ---------- excused with required reason ----------
  function openExcuseModal() {
    if (!sheetAirman) return;
    var a = sheetAirman;
    $("excuse-sub").textContent = a.name + " · Building " + a.building + " · Room " + a.room;
    $("excuse-reason").value = $("sheet-note").value.trim();
    trapOpen("excuse-modal");
  }
  function closeExcuseModal() { trapClose("excuse-modal"); }
  function confirmExcuse() {
    var reason = $("excuse-reason").value.trim();
    if (!reason) { toast("Add a reason first"); return; }
    closeExcuseModal();
    markStatus("excused", reason);
  }

  var NEED_MIG_MSG = "Database needs the v36 update — run migration_20261001_v36.sql in Supabase → SQL Editor, then retry";
  function isCheckViolation(err) {
    return err && (err.code === "23514" || (err.message || "").indexOf("check constraint") !== -1);
  }

  // request removal from roster (pending until approved in AL tab) — staff only
  async function requestRemoval() {
    if (!sheetAirman) return;
    var a = sheetAirman;
    askConfirm("Request removal",
      "Request to remove " + a.name + " from the roster? They'll show as PENDING until a red rope or MTL approves it.",
      "Request", async function () {
        var r = await sb.rpc("request_removal", { p_airman_id: a.id });
        if (r.error) { toast("Request failed: " + (r.error.message || ""), true); return; }
        // the RPC writes the audit row server-side
        closeSheet();
        await loadAirmen(); renderAccount();
        toast(a.name + " flagged as pending removal");
      });
  }

  // undo a mark: the Undo button under the dead status button
  async function undoMark() {
    if (!sheetAirman) return;
    var a = sheetAirman;
    var r = await sb.rpc("unmark_airman", { p_airman_id: a.id, p_mode: mode });
    if (r.error) { toast("Undo failed: " + (r.error.message || ""), true); return; }
    delete checkins[a.id];
    await dropQueued(a.id, mode);
    // the RPC writes the audit row server-side
    closeSheet();
    renderAccount();
    toast("Mark undone");
  }

  async function markStatus(status, noteOverride) {
    if (!sheetAirman) return;
    if (checkinsFailed) { toast("Marks didn't load — reconnect before marking anyone.", true); return; }
    if (!canMark()) { toast("OJIT is training mode — marking is read-only for you.", true); return; }
    var a = sheetAirman;
    var note = noteOverride !== undefined ? noteOverride : $("sheet-note").value.trim();
    // optimistic UI: the tap lands instantly, even with no signal
    checkins[a.id] = { status: status, note: note || null, marked_by: me.id, marked_at: new Date().toISOString() };
    closeSheet();
    renderAccount();
    // marked_by / marked_at / accountability_date are stamped by the database
    // trigger — the phone clock is never trusted for accountability timestamps.
    // the server trigger also writes the audit row, so no client audit call here.
    var row = { airman_id: a.id, mode: mode, status: status, note: note || null };
    var r = await sb.from("checkins").upsert(row, { onConflict: "airman_id,mode,accountability_date" });
    if (r.error) {
      var netFail = !navigator.onLine || /network|fetch|failed|timeout/i.test(r.error.message || "");
      if (netFail) {
        // offline: keep it on the phone, replay when signal returns
        await queueMark({ airman_id: a.id, mode: mode, status: status, note: note || null, ts: Date.now() });
        toast("Offline — mark kept, will sync");
        return;
      }
      toast(isCheckViolation(r.error) ? NEED_MIG_MSG : "Save failed: " + (r.error.message || "unknown error"), true);
      await loadCheckins(); renderAccount();
      return;
    }
    await dropQueued(a.id, mode);
    // realtime will correct marked_by/marked_at from the server stamp
  }

  async function audit(action, airman_id, airman_name, old_status, new_status, note) {
    // never throws: a logging failure must not break the action being logged
    try {
      await sb.from("audit_log").insert({
        leader_id: me.id, leader_name: me.display_name, action: action,
        airman_id: airman_id, airman_name: airman_name, mode: mode,
        old_status: old_status, new_status: new_status, note: note || null,
      });
    } catch (e) {}
  }

  // ---------- render: accountability ----------
  function inScope(a) {
    if (flightFilter) {
      if (flightFilter === "__none") { if (a.flight) return false; }
      else if (a.flight !== flightFilter) return false;
    }
    if (buildingFilter) {
      if (buildingFilter === "__unassigned") { if (a.building && a.building !== "Unassigned") return false; }
      else if (a.building !== buildingFilter) return false;
    }
    if (phaseFilter) {
      if (phaseFilter === "__none") { if (a.phase) return false; }
      else if (a.phase !== phaseFilter) return false;
    }
    return true;
  }
  function filteredAirmen() {
    return airmen.filter(function (a) {
      if (!inScope(a)) return false;
      if (q) {
        var hay = (a.name + " " + a.room + " " + a.building + " " + a.building + a.room).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      if (statFilter) {
        var s = checkins[a.id] ? checkins[a.id].status : null;
        if (statFilter === "missing") { if (s === "accounted" || s === "excused" || s === "late") return false; }
        else if (s !== statFilter) return false;
      }
      return true;
    });
  }
  // export covers the current flight/building selection, ignoring search text
  function exportScope() { return airmen.filter(inScope); }

  function renderAll() { renderAccount(); }
  function renderRoster() { renderAccount(); }
  // "239 / Alpha / All phases" — the current filter combo as a save/export option label
  function filterComboLabel() {
    var b = !buildingFilter ? "All buildings" : buildingFilter === "__unassigned" ? "Unassigned" : buildingFilter;
    var f = !flightFilter ? "All flights" : flightFilter === "__none" ? "Unassigned" : flightFilter;
    var p = !phaseFilter ? "All phases" : phaseFilter === "__none" ? "Unassigned" : phaseLabel(phaseFilter);
    return b + " / " + f + " / " + p;
  }
  function renderDeadlines() {
    var el = $("phase-deadlines");
    if (!phaseFilter || phaseFilter === "__none") { el.innerHTML = ""; return; }
    var p = phaseFilter;
    var total = 0, done = 0;
    airmen.forEach(function (a) {
      if (a.phase !== p) return;
      total++;
      var s = checkins[a.id] ? checkins[a.id].status : null;
      if (s === "accounted" || s === "excused" || s === "late") done++;
    });
    var nowMin = chicagoNowMin();
    var dl = deadlineMin(PHASE_DEADLINES[p]);
    var left = dl - nowMin;
    var state, cls;
    if (done >= total && total > 0) { state = "✅ done"; cls = "done"; }
    else if (left < 0) { state = "🔴 OVERDUE"; cls = "over"; }
    else {
      var hh = Math.floor(left / 60), mm = left % 60;
      state = "⏳ " + (hh ? hh + "h " : "") + mm + "m left"; cls = "";
    }
    el.innerHTML = '<span class="dl ' + cls + '">🎖️ ' + phaseLabel(p) + " — " + milTime(PHASE_DEADLINES[p]) +
      " · " + done + "/" + total + " " + state + "</span>";
  }

  function renderAccount() {
    var list = filteredAirmen();
    // marked = accounted / excused / late (unmarked counts as missing)
    var marked = function (a) {
      var s = checkins[a.id] ? checkins[a.id].status : null;
      return (s === "accounted" || s === "excused" || s === "late") ? 1 : 0;
    };
    var isDesktop = document.body.classList.contains("desktop");
    // phone: names NEVER move — always alphabetical. The Missing-only chip is the filter.
    // computer: marked people slide to the right column, unmarked stay left.
    list = list.slice().sort(function (x, y) { return x.name.localeCompare(y.name); });
    var ok = 0, miss = 0, exc = 0, late = 0;
    // the stat bar follows the dropdown filters (flight / phase / building) so the
    // numbers always describe what's on screen — never the whole roster behind a filter
    var statScope = airmen.filter(inScope);
    statScope.forEach(function (a) {
      var s = checkins[a.id] ? checkins[a.id].status : null;
      if (s === "accounted") ok++;
      else if (s === "excused") exc++;
      else if (s === "late") late++;
      else miss++;
    });
    $("stat-ok").textContent = ok + " / " + statScope.length;
    $("stat-missing").textContent = miss;
    $("stat-late").textContent = late;
    $("stat-excused").textContent = exc;
    paintStatFilter();
    var scoped = statScope.length !== airmen.length;
    $("stats-scope").textContent = scoped ? "Stats for: " + filterComboLabel() : "";
    renderDeadlines();

    function personHTML(a) {
      var c = checkins[a.id];
      var pill;
      if (a.removal_pending) {
        pill = '<span class="pill" style="background:#facc15;color:#000">pending</span>';
      } else {
        pill = c ? '<span class="pill ' + c.status + '">' + STATUS_LABEL[c.status] + "</span>"
                     : '<span class="pill none">—</span>';
      }
      var bits = [];
      if (a.flight) bits.push(flightIcon(a.flight) + " " + esc(a.flight));
      if (a.phase) bits.push("P" + esc(a.phase));
      if (HOUSING_ON && a.building && a.building !== "Unassigned") bits.push("🏢 " + esc(a.building) + (a.room ? "-" + esc(a.room) : ""));
      if (GRAD_ON && a.grad_date) bits.push("🎓 " + esc(a.grad_date));
      var sub = bits.join(" · ");
      return '<button class="person" data-id="' + a.id + '"><span class="pname">' + esc(a.name) +
              '</span><span class="proom">' + sub + "</span>" + pill + "</button>";
    }
    var isDesktopView = document.body.classList.contains("desktop");
    if (isDesktopView) {
      // computer view: nothing marked yet = one centered column;
      // once someone is marked, two columns (to-check left, checked right).
      // Undo sends them back to the left.
      var todo = list.filter(function (a) { return !marked(a); });
      var done = list.filter(function (a) { return marked(a); });
      var wrap = $("roster-wrap");
      if (done.length) {
        wrap.classList.add("split");
        $("roster").innerHTML = todo.length ? todo.map(personHTML).join("") : '<div class="empty-note">All checked! 🎉</div>';
        var rc = $("roster-checked");
        rc.classList.remove("hidden");
        rc.innerHTML = '<div class="roster-checked-head">✅ Checked (' + done.length + ")</div>" + done.map(personHTML).join("");
      } else {
        wrap.classList.remove("split");
        var html = "";
        if (!list.length) html = '<div class="empty-note">No matches.</div>';
        list.forEach(function (a) { html += personHTML(a); });
        $("roster").innerHTML = html;
        $("roster-checked").classList.add("hidden");
        $("roster-checked").innerHTML = "";
      }
    } else {
      var html = "";
      if (!list.length) html = '<div class="empty-note">No matches.</div>';
      list.forEach(function (a) { html += personHTML(a); });
      $("roster").innerHTML = html;
      $("roster-checked").classList.add("hidden");
      $("roster-checked").innerHTML = "";
    }
    wirePersonButtons($("roster"));
    wirePersonButtons($("roster-checked"));
  }
  function wirePersonButtons(root) {
    var btns = root.querySelectorAll(".person");
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener("click", function () {
          var a = null;
          for (var j = 0; j < airmen.length; j++) if (airmen[j].id === b.getAttribute("data-id")) a = airmen[j];
          if (a) openSheet(a);
        });
      })(btns[i]);
    }
  }

  function switchPane(id) {
    ["pane-account", "pane-history", "pane-341", "pane-al", "pane-admin"].forEach(function (p) {
      $(p).classList.toggle("hidden", p !== id);
    });
    document.querySelectorAll(".bottom-tab").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-pane") === id);
    });
    if (id === "pane-history") loadHistory();
    if (id === "pane-341") { f341Reset(); load341Recent(); }
    if (id === "pane-al") renderAL();
    if (id === "pane-admin" && canSeeAdmin()) { applyAdminVisibility(); initAddLeaderBox(); renderAdminLeaders(); renderAdminRoster(); renderAdminLocations(); loadAudit(); loadSchedMail(); }
  }

  // ---------- AETC Form 341 ----------
  var f341Airman = null, f341Kind = "discrepancy";
  function f341ParseName(full) {
    var s = (full || "").trim();
    if (!s) return { last: "", first: "" };
    var ci = s.indexOf(",");
    if (ci >= 0) return { last: s.slice(0, ci).trim(), first: s.slice(ci + 1).trim() };
    var parts = s.split(/\s+/);
    if (parts.length === 1) return { last: parts[0], first: "" };
    return { last: parts[parts.length - 1], first: parts.slice(0, -1).join(" ") };
  }
  function f341Now() {
    var d = new Date(), p = function (n) { return String(n).padStart(2, "0"); };
    return {
      date: d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()),
      time: p(d.getHours()) + ":" + p(d.getMinutes())
    };
  }
  function f341SetKind(k) {
    f341Kind = k;
    $("f341-kind-disc").classList.toggle("on", k === "discrepancy");
    $("f341-kind-exc").classList.toggle("on", k === "excellence");
  }
  function f341Reset() {
    f341Airman = null;
    ["f341-last", "f341-first", "f341-flight", "f341-place"].forEach(function (id) { $(id).value = ""; });
    $("f341-desc").value = "";
    $("f341-name-results").classList.add("hidden");
    $("f341-name-results").innerHTML = "";
    var t = f341Now();
    $("f341-date").value = t.date;
    $("f341-time").value = t.time;
    $("f341-org").value = "315th TRS";
    $("f341-by").value = (me && me.display_name) || "";
    // the reporting name is locked to the login — the server trigger enforces it too
    $("f341-by").readOnly = true;
    f341SetKind("discrepancy");
  }
  // live roster search inside the LAST NAME field; picking fills the rest.
  // typing a name not on the roster and moving on just closes the list —
  // manual entry is allowed (airman_id saved as null).
  function f341Search(q) {
    var box = $("f341-name-results");
    q = (q || "").trim().toLowerCase();
    if (q.length < 2) { box.classList.add("hidden"); box.innerHTML = ""; return; }
    var hits = airmen.filter(function (a) { return (a.name || "").toLowerCase().indexOf(q) >= 0; }).slice(0, 8);
    if (!hits.length) {
      box.innerHTML = '<div class="combo-empty">No matching airman — keep typing for manual entry</div>';
      box.classList.remove("hidden");
      return;
    }
    box.innerHTML = hits.map(function (a) {
      return '<div class="combo-item f341-hit" data-id="' + a.id + '">' + esc(a.name) +
        ' <span class="muted tiny">' + esc(a.flight || "") +
        (a.building ? " · Bldg " + esc(a.building) : "") + "</span></div>";
    }).join("");
    box.classList.remove("hidden");
    box.querySelectorAll(".f341-hit").forEach(function (b) {
      var pick = function () { f341Pick(b.getAttribute("data-id")); };
      b.addEventListener("mousedown", function (e) { e.preventDefault(); pick(); });
      b.addEventListener("click", pick);
    });
  }
  function f341Pick(id) {
    var a = null;
    airmen.forEach(function (x) { if (String(x.id) === String(id)) a = x; });
    if (!a) return;
    f341Airman = a;
    var nm = f341ParseName(a.name);
    $("f341-last").value = nm.last;
    $("f341-first").value = nm.first;
    $("f341-flight").value = a.flight || "";   // stored without emoji
    $("f341-name-results").classList.add("hidden");
    $("f341-desc").focus();
  }
  function f341SyncManual() {
    // if the typed last name doesn't match the picked airman, treat as manual entry
    var typed = $("f341-last").value.trim().toLowerCase();
    if (f341Airman) {
      var nm = f341ParseName(f341Airman.name);
      if (nm.last.toLowerCase() !== typed) f341Airman = null;
    }
    $("f341-name-results").classList.add("hidden");
  }
  var f341Busy = false;
  async function f341Save() {
    if (f341Busy) { toast("Already saving…"); return; }
    if (!canMark()) { toast("OJIT is training mode — 341 filing is disabled for you."); return; }
    f341SyncManual();
    var last = $("f341-last").value.trim();
    if (!last) { toast("Enter the airman's last name"); $("f341-last").focus(); return; }
    var desc = $("f341-desc").value.trim();
    if (!desc) { toast("Describe the excellence / discrepancy"); $("f341-desc").focus(); return; }
    // time must be real military time: 4 digits, 0000–2359
    var tRaw = $("f341-time").value.trim().replace(":", "");
    if (tRaw && !/^([01][0-9]|2[0-3])[0-5][0-9]$/.test(tRaw)) {
      toast("Time must be military HHMM (0000–2359)", true);
      $("f341-time").focus();
      return;
    }
    f341Busy = true;
    try {
    var r = await sb.from("form341").insert({
      airman_id: f341Airman ? f341Airman.id : null,
      last_name: last,
      first_name: $("f341-first").value.trim(),
      flight: $("f341-flight").value.trim(),
      organization: $("f341-org").value.trim() || "315th TRS",
      kind: f341Kind,
      incident_date: $("f341-date").value || null,
      incident_time: tRaw,
      place: $("f341-place").value.trim(),
      description: desc,
      reported_by: (me && me.display_name) || ""
    });
    if (r.error) { toast("Save failed: " + r.error.message); return; }
    toast("341 saved");
    f341Reset();
    load341Recent();
    } finally { f341Busy = false; }
  }
  async function load341Recent() {
    var box = $("f341-recent");
    if (!box) return;
    var r = await sb.from("form341")
      .select("id,last_name,first_name,flight,kind,incident_date,created_at")
      .order("created_at", { ascending: false }).limit(40);
    if (r.error) {
      box.innerHTML = '<p class="muted tiny">Run the v57 migration SQL first, then 341s will save here.</p>';
      return;
    }
    var rows = r.data || [];
    box.innerHTML = rows.map(function (x) {
      var nm = ((x.last_name || "") + (x.first_name ? ", " + x.first_name : "")).trim() || "?";
      return '<div class="f341-row"><span class="grow"><b>' + esc(nm) + "</b>" +
        '<span class="f341-tag ' + (x.kind === "excellence" ? "ok" : "bad") + '">' +
        (x.kind === "excellence" ? "Excellence" : "Discrepancy") + "</span><br>" +
        '<span class="muted tiny">' + esc(x.flight || "") +
        (x.incident_date ? " · " + esc(x.incident_date) : "") + "</span></span>" +
        '<button class="btn small" data-view341="' + x.id + '">👁 View</button>' +
        '<button class="btn small" data-stats341="' + x.id + '" title="341 stats for this airman">📊</button></div>';
    }).join("") || '<p class="muted">No 341s yet.</p>';
    box.querySelectorAll("[data-view341]").forEach(function (b) {
      b.addEventListener("click", function () { f341View(b.getAttribute("data-view341")); });
    });
    box.querySelectorAll("[data-stats341]").forEach(function (b) {
      b.addEventListener("click", function () { f341Stats(b.getAttribute("data-stats341")); });
    });
  }
  var _f341StatsRows = [], _f341StatsName = "";
  async function f341Stats(id) {
    var r = await sb.from("form341").select("id,airman_id,last_name,first_name").eq("id", id).maybeSingle();
    if (r.error || !r.data) { toast("Couldn't load stats"); return; }
    var d = r.data;
    var nm = ((d.last_name || "") + (d.first_name ? ", " + d.first_name : "")).trim() || "?";
    var q = sb.from("form341").select("id,kind,incident_date,created_at,place,description,reported_by")
      .order("created_at", { ascending: false }).limit(200);
    if (d.airman_id) q = q.eq("airman_id", d.airman_id);
    else q = q.eq("last_name", d.last_name || "").eq("first_name", d.first_name || "");
    var rr = await q;
    if (rr.error) { toast("Couldn't load stats"); return; }
    var rows = rr.data || [];
    _f341StatsRows = rows; _f341StatsName = nm;
    var disc = rows.filter(function (x) { return x.kind !== "excellence"; }).length;
    var exc = rows.filter(function (x) { return x.kind === "excellence"; }).length;
    // monthly breakdown
    var byMonth = {};
    rows.forEach(function (x) {
      var dt = x.incident_date || (x.created_at || "").slice(0, 10);
      var m = (dt || "").slice(0, 7);
      if (!m) return;
      byMonth[m] = byMonth[m] || { d: 0, e: 0 };
      if (x.kind === "excellence") byMonth[m].e++; else byMonth[m].d++;
    });
    var months = Object.keys(byMonth).sort().reverse();
    $("f341-stats-name").textContent = "📊 " + nm;
    $("f341-stats-sub").textContent = rows.length + " Form 341" + (rows.length === 1 ? "" : "s") + " on file";
    $("f341-stats-disc").textContent = disc;
    $("f341-stats-exc").textContent = exc;
    $("f341-stats-total").textContent = rows.length;
    var html = "";
    if (months.length) {
      html += '<h3 style="margin:12px 0 6px">By month</h3>' + months.map(function (m) {
        return '<div class="f341-row"><span class="grow"><b>' + esc(m) + "</b></span>" +
          '<span class="muted tiny">🔴 ' + byMonth[m].d + " · 🟢 " + byMonth[m].e + "</span></div>";
      }).join("");
    }
    html += '<h3 style="margin:12px 0 6px">All 341s</h3>' + rows.map(function (x) {
      return '<div class="f341-row"><span class="grow"><b>' +
        (x.kind === "excellence" ? "🟢 Excellence" : "🔴 Discrepancy") + "</b><br>" +
        '<span class="muted tiny">' + esc(x.incident_date || "") +
        (x.place ? " · " + esc(x.place) : "") +
        (x.reported_by ? " · by " + esc(x.reported_by) : "") + "</span><br>" +
        '<span class="tiny">' + esc((x.description || "").slice(0, 120)) + "</span></span></div>";
    }).join("");
    $("f341-stats-list").innerHTML = html || '<p class="muted">No 341s.</p>';
    trapOpen("f341-stats-modal");
  }
  function f341PrintStats() {
    var rows = _f341StatsRows, nm = _f341StatsName;
    var disc = rows.filter(function (x) { return x.kind !== "excellence"; }).length;
    var exc = rows.filter(function (x) { return x.kind === "excellence"; }).length;
    var body = rows.map(function (x, i) {
      return "<tr><td>" + (i + 1) + "</td><td>" + esc(x.incident_date || "") + "</td><td>" +
        (x.kind === "excellence" ? "Excellence" : "Discrepancy") + "</td><td>" + esc(x.place || "") + "</td><td>" +
        esc(x.description || "") + "</td><td>" + esc(x.reported_by || "") + "</td></tr>";
    }).join("");
    $("print-doc").innerHTML =
      "<h1>📊 Form 341 Stats — " + esc(nm) + "</h1>" +
      "<p>315th TRS · " + esc(fmtDate(today)) + " · Exported by " + esc(me.display_name) + "</p>" +
      "<p><b>Total: " + rows.length + "</b> · 🔴 Discrepancies: " + disc + " · 🟢 Excellence: " + exc + "</p>" +
      '<table><tr><th>#</th><th>Date</th><th>Type</th><th>Place</th><th>Description</th><th>Reported by</th></tr>' +
      body + "</table>";
    setTimeout(function () { window.print(); }, 60);
  }
  async function f341View(id) {
    var r = await sb.from("form341").select("*").eq("id", id).single();
    if (r.error || !r.data) { toast("Couldn't load that 341"); return; }
    var x = r.data;
    $("v341-last").textContent = x.last_name || "";
    $("v341-first").textContent = x.first_name || "";
    $("v341-org").textContent = x.organization || "315th TRS";
    $("v341-flight").textContent = x.flight || "";
    $("v341-kind").innerHTML = (x.kind === "excellence" ? "EXCELLENCE" : "DISCREPANCY") +
      ' <span class="f341-hint">(be specific)</span>';
    $("v341-desc").textContent = x.description || "";
    $("v341-time").textContent = x.incident_time || "";
    $("v341-date").textContent = x.incident_date || "";
    $("v341-place").textContent = x.place || "";
    $("v341-by").textContent = x.reported_by || "";
    trapOpen("f341-modal");
  }

  // ---------- little ? help popups (reuse the guide modal) ----------
  var HELP_Q = {

    checkin: { title: "✅ Check-in",
      html: "<p>Tap a name to mark them: ✅ Accounted · 🕒 Late · ⚠️ Excused. Tap the name again to see what you picked — the button can't be pressed twice, and <b>↩ Undo</b> clears it so you can re-mark.</p><ul>" +
      "<li>Names stay in alphabetical order — nothing jumps around. Use the 🏢 Building, flight, and 🎖️ Phase dropdowns to narrow the list. Pick a phase to see its deadline and live countdown.</li>" +
      "<li><b>🔴 Missing only</b> — shows just the unmarked people so you can track them down. Anyone unmarked counts as missing on the stat bar and the report.</li>" +
      "<li><b>💾 Save session</b> (yellow/red ropes and admins) — archives the results to History (and emails them if auto-send is on). Marks stay on the board after saving.</li>" +
      "<li><b>🧹 Reset</b> — clears the marks on screen WITHOUT saving. Only the airmen currently shown are cleared.</li></ul>" +
      "<p class=\"muted tiny\">On a computer, marked people slide to the right column — Undo slides them back. The board clears itself every night at 3 AM.</p>" },
    history: { title: "🕘 History",
      html: "<p>Every saved session lands here, grouped by day, newest first. Nothing here ever changes — each save freezes names, rooms, and flights as they were that night.</p><ul>" +
      "<li><b>📄 / 📊</b> on a session re-exports just that session as PDF or Excel. 🗑 (owner only) deletes a bad session.</li>" +
      "<li><b>📄 Export PDF</b> / <b>📊 Export Excel</b> up top export the sessions in the current date range.</li>" +
      "<li>The 🏆 scorecard scores each flight for the week: each day's accounted ÷ the full flight roster, ÷ 7.</li>" +
      "<li>Sessions save automatically at 3 AM, and the board resets at the same time.</li></ul>" },
    al: { title: "🎖️ Airman Leaders",
      html: "<p>The chain of leadership, top to bottom:</p><ul>" +
      "<li><b>Owner / MTL</b> — full admin, can do everything.</li>" +
      "<li><b>🔴 Red rope</b> — runs accountability, manages the roster, leaders, buildings, schedule, and removals.</li>" +
      "<li><b>🟡 Yellow rope</b> — runs accountability, saves sessions, and can edit the weekly schedule.</li>" +
      "<li><b>🟢 Green rope</b> — runs accountability (marks the board) and views everything. Saving is for yellow/red and up.</li>" +
      "<li><b>OJIT</b> — rope in training, read-only.</li></ul>" +
      "<p><b>📤 Invite AL</b> — copies an invite text plus a QR code so a new leader can open the app and sign in.</p>" +
      "<p class=\"muted tiny\">The <b>Weekly schedule</b> tab is the duty roster — tap a slot to assign a leader, 🎲 Auto-generate fills empty slots, 🖨/🖼 export the week for posting. <b>Approve removal</b> is where pending roster removals wait for a red rope or MTL.</p>" },
    leaders: { title: "👥 Leaders & roles",
      html: "<p>Everyone who can log in to the app. <b>➕ Add new leader</b> opens the form: pick the role (red ropes can't create MTLs), type a name — pick from the roster dropdown or type a new name — and the username auto-fills. New leaders sign in with the temp password, then set their own.</p><ul>" +
      "<li>Each row: name, editable username box, rope dropdown. <b>Reset PW</b> resets them to the temp password in one tap and pops up a confirmation. <b>Disable</b> blocks sign-in instantly (even mid-session); <b>Remove</b> deletes the login for good (owner/MTL can also remove MTLs — never themselves, never an owner unless you're the owner). Removing a leader keeps their airman record on the roster.</li>" +
      "<li>Red ropes see this tab too but can only change ropes on fellow leaders — MTL and owner accounts are hands-off for them, and they can't reset passwords, disable, or remove anyone.</li>" +
      "<li>Only the owner can touch owner accounts — an MTL can't change or remove one.</li>" +
      "<li><b>➕ Add all leaders to roster</b> adds any leader missing from the airman roster (never duplicates).</li></ul>" },
    roster: { title: "🏠 Roster",
      html: "<p>The full airman roster.</p><ul>" +
      "<li>Add airmen, or edit name, flight, building, room, phase, and grad date. Adding checks for duplicates first — same name won't be added twice.</li>" +
      "<li><b>Import</b> reads Excel/CSV with smart column detection, shows you a preview with duplicates listed, and only imports when you confirm.</li>" +
      "<li>📊 on an airman shows their all-time stats and full history export.</li>" +
      "<li>When housing is turned off in Settings, building/room are hidden everywhere and can't be tracked.</li></ul>" },
    locations: { title: "📍 Locations",
      html: "<p>Buildings that appear in the check-in dropdown.</p><ul>" +
      "<li>Add a building when the flight moves.</li>" +
      "<li>Disabling hides it and moves its airmen to Unassigned. Removing deletes it for good.</li></ul>" },
    f341: { title: "📋 AETC Form 341",
      html: "<p>Write Excellence / Discrepancy reports, paper-form style.</p><ul>" +
      "<li>Type a name in the <b>LAST NAME</b> field and tap the match — the form auto-fills their name, organization, and flight.</li>" +
      "<li>Pick <b>Discrepancy</b> or <b>Excellence</b>, type where it happened, then describe what happened. Time is HHMM (military, e.g. 2215).</li>" +
      "<li>The reporting name is locked to your login — it can't be typed over.</li>" +
      "<li><b>💾 Save 341</b> files it — recent 341s list below, tap 👁 to view the full form.</li>" +
      "<li>341s count on each airman's 📊 stats, sit at the top of their full-history PDF export, and go out in the daily 📋 341 digest email (~7 AM).</li></ul>" },
    mail: { title: "📧 Session email reports",      html: "<p>Inboxes that automatically get each saved session by email, with Excel and PDF attached. Tick <b>Monday Mayhem</b> next to who should get the weekend report, <b>341 digest</b> for the daily 341 email.</p><ul>" +
      "<li>The <b>📅 Monday Mayhem Report</b> box tracks anyone who missed their phase check-in over the weekend — auto-emailed Monday ~7 AM.</li><li>The <b>341 digest</b> box emails one PDF with every 341 written in the last day, daily ~7 AM — only sent when there's at least one.</li>" +
      "<li><b>⏰ Scheduled emails</b> shows whether the timers are actually running, when they last ran, and when they last sent. Paste each key once (same value as the edge-function secret) and the timers just work.</li></ul>" },
    log: { title: "🧾 Edit log",
      html: "<p>A running record of who changed what, and when — marks (with old → new status), saves, resets, roster edits, and leader changes. Written by the database itself, so it can't be skipped.</p><ul>" +
      "<li>Entries older than <b>1 year are automatically deleted</b> — the log keeps the last year, not forever.</li>" +
      "<li>Use the date boxes + Export range for a slice of time.</li></ul>" },
    settings: { title: "⚙️ Settings",
      html: "<p>App settings.</p><ul>" +
      "<li><b>Change your password</b> — after setting a real password on a phone, you'll be asked if you want to add the app to your home screen (Android installs it; iPhones get the 3-tap steps).</li>" +
      "<li><b>🏠 Housing</b> — show or hide building/room everywhere. Off means housing isn't tracked at all.</li>" +
      "<li><b>🎓 Graduation date</b> — track grad dates or don't. When a grad date arrives, the airman auto-flags for removal approval.</li>" +
      "<li><b>Temp password</b> — the password new/reset accounts start with. The current value is never shown.</li>" +
      "<li><b>💾 Backup</b> — download the full backup zip (website, database scripts, edge functions, docs, logins). Owner/MTL only.</li></ul>" },
  };
  function showHelpQ(key) {
    var h = HELP_Q[key];
    if (!h) return;
    $("help-title").textContent = h.title;
    $("help-body").innerHTML = h.html;
    trapOpen("help-modal");
  }

  // ---------- help / guide (role-aware) ----------
  function myLevel() {
    if (isOwner()) return "owner";
    if (isMTL()) return "mtl";
    if (isRedRope()) return "red";
    if (me && me.rope === "yellow") return "yellow";
    return "green";
  }
  var LEVEL_BLURB = {
    owner: "<b>Owner.</b> Full access to everything, including managing leader accounts and roles.",
    mtl: "<b>MTL.</b> Full access — everything in this guide works for you.",
    red: "<b>Red rope.</b> You can run accountability, save sessions, manage the roster, leaders, buildings, and email reports, and edit the hierarchy and schedule.",
    yellow: "<b>Yellow rope.</b> You can run accountability, save sessions, and edit the weekly schedule.",
    green: "<b>Green rope.</b> You can run accountability (mark the board) and view the hierarchy, schedule, and history. Saving is for yellow/red and up."
  };
  function openHelp() {
    var lvl = myLevel();
    var admin = canAdmin();
    var html = "";
    $("help-title").textContent = "📖 User Guide";
    html += '<div class="help-level">Your access: ' + LEVEL_BLURB[lvl] + "</div>";
    html += "<h3>1. What this app does</h3>" +
      "<p>One shared accountability board for the 315th. Every leader marks on the same live list — when you tap a name, every other phone updates instantly. Each night you mark who's accounted for, then save the session to history. The board resets itself at 3 AM.</p>";

    // ---- nightly accountability (everyone) ----
    html += "<h3>2. Nightly accountability (Check-in tab)</h3><ol>" +
      "<li>Use the dropdowns (🏢 Building, flight, 🎖️ Phase) to narrow the list. Pick a phase to see its deadline and live countdown — phases turn red and say OVERDUE past their time.</li>" +
      "<li>Tap a name, then pick a status: ✅ Accounted · 🕒 Late · ⚠️ Excused. Names stay in alphabetical order — nothing jumps around. Anyone you don't mark counts as missing.</li>" +
      "<li>Tap the name again to see what you picked — the button can't be pressed twice. <b>↩ Undo</b> clears it so you can re-mark.</li>" +
      "<li>Tap <b>🔴 Missing only</b> to show just the unmarked people so you can track them down.</li>" +
      "<li><b>💾 Save session</b> (yellow/red ropes and admins) opens a popup: choose <i>what</i> to save (your current filter / Missing only / Accounted only / Everyone), then <b>PDF</b>, <b>Excel</b>, <b>Text</b>, or <b>Just save</b>. Saving files the session to History and, if turned on, emails it. Marks stay on the board after saving.</li>" +
      "<li><b>🧹 Reset</b> clears the marks on screen WITHOUT saving — only for when you marked the wrong thing.</li></ol>" +
      "<p class=\"muted tiny\">Saving twice is fine — earlier saves are kept, never overwritten. No signal? Marks are kept on your phone and sync when you're back online. After an app update, reload the page twice.</p>";

    // ---- the tabs ----
    html += "<h3>3. The bottom tabs</h3><ul>" +
      "<li><b>✅ Check-in</b> — the accountability board above.</li>" +
      "<li><b>🕘 History</b> — every saved session, grouped by day, newest first. Tap 📄 / 📊 on a session to re-export it. Use the date boxes to look at a range (same day in both = that one day). The 🏆 scorecard shows each flight's weekly %.</li>" +
      "<li><b>📋 341</b> — write AETC Form 341s. Type a name in the LAST NAME field and tap the match — name, org, and flight auto-fill. Pick Discrepancy or Excellence, type where it happened, describe it, <b>💾 Save 341</b>. Tap 👁 on a recent 341 to view the full form, 📊 for that airman's 341 stats.</li>" +
      "<li><b>🎖️ AL</b> — the leader hierarchy and the weekly duty schedule. Tap a slot to assign a leader; 🎲 Auto-generate fills empty slots; 🖨 / 🖼 export the week for posting.</li>" +
      (admin ? "<li><b>🛠 Admin</b> — manage the roster, leaders, and everything else (section 5).</li>" : "") + "</ul>";

    // ---- role-specific ----
    if (lvl === "yellow") {
      html += "<h3>4. Your tools as a Yellow Rope</h3><ul>" +
        "<li>You can run accountability, <b>save sessions</b>, and edit the <b>weekly schedule</b>: AL tab → Schedule, tap a slot, pick a leader.</li>" +
        "<li>You can view the hierarchy, history, and 341s, and write 341s.</li>" +
        "<li>If someone needs a login or a roster change, ask a red rope or MTL.</li></ul>";
    } else if (lvl === "green") {
      html += "<h3>4. Your tools as a Green Rope / OJIT</h3><ul>" +
        "<li>You can run accountability: mark statuses, add notes, undo a mis-tap.</li>" +
        "<li>You can view the hierarchy, schedule, history, and 341s, and write 341s.</li>" +
        "<li>Saving sessions is for yellow/red ropes and admins. OJIT is training mode — marking is read-only until you're signed off. If something needs changing, ask your rope lead.</li></ul>";
    } else {
      // red / mtl / owner
      html += "<h3>4. Approving roster removals</h3>" +
        "<p>On Check-in there's a <b>request removal</b> option. Using it flags the airman as <span class=\"pill\" style=\"background:#facc15;color:#000\">pending</span> — they stay visible but are excluded from saves. " +
        "Open AL → <b>Approve removal</b> (the tab shows how many are waiting), then <b>Remove</b> to take them off the roster or <b>Keep</b> to clear the flag.</p>";
      html += "<h3>5. 🛠 Admin tab</h3><ul>" +
        "<li><b>➕ Add new leader</b> — pick the role (red ropes can't create MTLs), type a name (pick from the roster dropdown or type a new name), the username auto-fills. New leaders sign in with the temp password, then set their own.</li>" +
        "<li><b>👥 Leaders &amp; roles</b> — every login in one line: name, username box (editable, asks before changing), rope dropdown. <b>Reset PW</b> resets them to the temp password in one tap (with a confirmation popup). <b>Disable</b> blocks sign-in instantly; <b>Remove</b> deletes the login — owner/MTL can also remove MTLs. Removing a leader keeps their airman record.</li>" +
        "<li><b>🏠 Roster</b> — add airmen (duplicates are blocked), edit name / flight / building / room / phase / grad date. <b>Import</b> reads Excel/CSV, shows a preview with duplicates listed, and only imports on confirm. 📊 on an airman shows all-time stats + full history export.</li>" +
        "<li><b>📍 Locations</b> — buildings in the check-in dropdown. Disabling hides it and moves its airmen to Unassigned.</li>" +
        "<li><b>📧 Session email reports</b> — inboxes that get every saved session with Excel + PDF attached. Tick Monday Mayhem / 341 digest per person.</li>" +
        "<li><b>🧾 Edit log</b> — who changed what and when, written by the database itself. Entries older than 1 year are deleted automatically. Use the date boxes + Export range for a slice of time.</li>" +
        "<li><b>⚙️ Settings</b> — change your password, housing and grad-date toggles, the temp password for new accounts, <b>⏰ Scheduled emails</b> (timer status + keys), and the <b>💾 Backup</b> download (full snapshot: code, database scripts, logins).</li></ul>";
      if (lvl === "red")
        html += "<p class=\"muted tiny\">As a red rope you see the <b>👥 Leaders</b> section: you can change ropes on fellow leaders, but MTL and owner accounts are hands-off, and you can't reset passwords, disable, or remove anyone.</p>";
    }

    html += "<h3>6. Good habits</h3><ul>" +
      "<li>Mark as you go — don't wait until the deadline to start.</li>" +
      "<li>Put a note on anyone unusual (late, excused, pending) so the report explains itself.</li>" +
      "<li>Save the session when the phase is done, even if a couple people are still missing — you can save again later.</li>" +
      "<li>On a computer, use 💻 Computer view from the top-right menu for the wide layout.</li></ul>";
    $("help-body").innerHTML = html;
    trapOpen("help-modal");
  }

  // ---------- export ----------
  // export order: missing first, then excused / late / anyone with a note,
  // then the plain accounted-for
  function statusNote(a) {
    var c = checkins[a.id];
    if (!c) return "";
    var bits = [];
    if (c.status === "late") bits.push("Late " + fmtTime(c.marked_at));
    if (c.note) bits.push(c.note);
    return bits.join(" — ");
  }
  function exportGroups(list) {
    var miss = [], noted = [], ok = [];
    list.forEach(function (a) {
      var c = checkins[a.id];
      var s = c ? c.status : null;
      if (!c || s === "missing") miss.push(a);
      else if (s === "excused" || s === "late" || statusNote(a)) noted.push(a);
      else ok.push(a);
    });
    var byPlace = function (x, y) {
      return (x.building || "").localeCompare(y.building || "") ||
        (x.room || "").localeCompare(y.room || "") || x.name.localeCompare(y.name);
    };
    miss.sort(byPlace); noted.sort(byPlace); ok.sort(byPlace);
    return { miss: miss, noted: noted, ok: ok };
  }
  function scopeLabel() {
    var bits = [];
    if (phaseFilter) bits.push(phaseFilter === "__none" ? "unassigned phase" : phaseLabel(phaseFilter));
    if (buildingFilter) bits.push(buildingFilter === "__unassigned" ? "unassigned building" : "🏢 " + buildingFilter);
    if (flightFilter) bits.push(flightFilter === "__none" ? "unassigned flight" : "Flight " + flightFilter);
    return bits.length ? " · " + bits.join(" · ") : "";
  }
  function notedLine(a) {
    var c = checkins[a.id];
    var extra = c.status === "late" ? " at " + fmtTime(c.marked_at) : "";
    return (a.building || "") + "-" + (a.room || "") + "  " + a.name + " — " + STATUS_LABEL[c.status] + extra +
      (c.note ? " (" + c.note + ")" : "") + "  (by " + leaderName(c.marked_by) + ")";
  }
  // sections for the export popup's "what" choice; each section: {title, list, textFn, noteFn}
  function exportSections() {
    var g = exportGroups(exportScope());
    var missNote = function (a) { var c = checkins[a.id]; return c && c.note ? c.note : ""; };
    var notedNote = function (a) {
      var c = checkins[a.id];
      return STATUS_LABEL[c.status] + (c.status === "late" ? " at " + fmtTime(c.marked_at) : "") + (c.note ? " — " + c.note : "");
    };
    var all = [
      { title: "Missing", list: g.miss, noteFn: missNote },
      { title: "Excused / noted", list: g.noted, noteFn: notedNote },
      { title: "Accounted", list: g.ok, noteFn: function () { return ""; } },
    ];
    if (exportWhat === "missing") return [all[0]];
    if (exportWhat === "accounted") return [all[2]]; // accounted ONLY — excused/noted are not accounted
    return all; // "all" and "custom" both export everyone in scope
  }
  function exportText() {
    var scope = exportScope();
    var g = exportGroups(scope);
    var secs = exportSections();
    var lines = [];
    lines.push("315 ACCOUNTABILITY — " + MODES[mode].toUpperCase());
    lines.push(fmtDate(today) + " · San Angelo, TX" + scopeLabel());
    lines.push("Accounted: " + g.ok.length + "/" + scope.length +
      " · Missing: " + g.miss.length + " · Excused/noted: " + g.noted.length);
    lines.push("");
    var anyRows = secs.some(function (s) { return s.list.length; });
    if (!anyRows) lines.push(exportWhat === "missing" ? "No one missing. ✅" : "Nothing to export.");
    secs.forEach(function (sec) {
      if (!sec.list.length) return;
      lines.push(sec.title.toUpperCase() + " (" + sec.list.length + "):");
      sec.list.forEach(function (a) {
        if (sec.title === "Excused / noted") { lines.push(notedLine(a)); return; }
        var note = sec.noteFn(a);
        lines.push((a.building || "") + "-" + (a.room || "") + "  " + a.name + (note ? "  (" + note + ")" : ""));
      });
      lines.push("");
    });
    lines.push("Exported by " + me.display_name);
    return lines.join("\n");
  }
  var EXPORT_WHAT_LABEL = { missing: "missing", accounted: "accounted", all: "everyone", custom: "in scope" };
  function openSavePopup() {
    var scope = exportScope();
    var g = exportGroups(scope);
    var combo = filterComboLabel();
    var n = exportWhat === "missing" ? g.miss.length : exportWhat === "accounted" ? g.ok.length : scope.length;
    $("export-what").innerHTML =
      '<option value="custom">' + esc(combo) + "</option>" +
      '<option value="missing">Missing only</option>' +
      '<option value="accounted">Accounted only</option>' +
      '<option value="all">Everyone</option>';
    $("export-what").value = exportWhat;
    $("export-sub").textContent = "Save tonight's session · " + n + " " + EXPORT_WHAT_LABEL[exportWhat] +
      (exportWhat === "custom" ? " (" + combo + ")" : " in scope" + scopeLabel()) + " · " + fmtDate(today);
    trapOpen("export-modal");
  }
  // save the session to history, then deliver the chosen file (built BEFORE the save clears the board)
  async function saveWithExport(kind) {
    trapClose("export-modal");
    var payload = null;
    if (kind === "pdf") payload = buildPrintHtml();
    else if (kind === "xlsx") payload = buildExcelPayload();
    else if (kind === "text") payload = exportText();
    var scope = exportWhat === "custom" ? exportScope() : null;
    var ok = await saveSessionToHistory(true, scope);
    if (!ok) return; // save shows its own message; export cancelled
    if (kind === "pdf") {
      $("print-doc").innerHTML = payload;
      setTimeout(function () { window.print(); }, 60);
    } else if (kind === "xlsx") {
      if (!payload.rows.length) { toast("Nothing to export"); return; }
      excelExport(payload.filename, "Accountability",
        ["Section", "Airman", "Room", "Status", "Note"], payload.rows,
        [{ wch: 16 }, { wch: 28 }, { wch: 12 }, { wch: 16 }, { wch: 44 }]);
      toast("Excel exported (" + payload.rows.length + ")");
    } else if (kind === "text") {
      var t = payload;
      var done = function () { toast("Copied to clipboard"); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(t).then(done, function () { fallbackCopy(t); done(); });
      } else { fallbackCopy(t); done(); }
    }
  }
  function fallbackCopy(t) {
    var ta = document.createElement("textarea");
    ta.value = t; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(ta);
  }
  function buildPrintHtml() {
    var scope = exportScope();
    var g = exportGroups(scope);
    var secs = exportSections();
    var tbl = function (title, list, noteFn) {
      if (!list.length) return "";
      var rows = list.map(function (a, i) {
        return "<tr><td>" + (i + 1) + "</td><td>" + esc((a.building || "") + "-" + (a.room || "")) + "</td><td>" +
          esc(a.name) + "</td><td>" + esc(noteFn(a)) + "</td></tr>";
      }).join("");
      return "<h2>" + esc(title) + " (" + list.length + ")</h2>" +
        "<table><tr><th>#</th><th>Room</th><th>Name</th><th>Note</th></tr>" + rows + "</table>";
    };
    var body = secs.map(function (sec) { return tbl(sec.title, sec.list, sec.noteFn); }).join("");
    return "<h1>315th — " + esc(MODES[mode]) + "</h1>" +
      "<p>" + esc(fmtDate(today)) + " · San Angelo, TX" + esc(scopeLabel()) + " · Exported by " + esc(me.display_name) + "</p>" +
      "<p><b>Accounted: " + g.ok.length + "/" + scope.length + "</b> · Missing: " + g.miss.length +
      " · Excused/noted: " + g.noted.length + "</p>" + body +
      (!body ? "<p>Nothing to export.</p>" : "");
  }
  // Excel payload for the save popup's "what" choice (built BEFORE the save clears the board)
  function buildExcelPayload() {
    var secs = exportSections();
    var rows = [];
    secs.forEach(function (sec) {
      sec.list.forEach(function (a) {
        var c = checkins[a.id];
        rows.push([sec.title, a.name, (a.building || "") + "-" + (a.room || ""),
          c ? (STATUS_LABEL[c.status] || c.status) : "Not accounted", sec.noteFn(a)]);
      });
    });
    var tag = (flightFilter && flightFilter !== "__none" ? "-" + flightFilter : "") +
      (buildingFilter && buildingFilter !== "__unassigned" ? "-" + buildingFilter.replace(/\s+/g, "") : "") +
      (phaseFilter && phaseFilter !== "__none" ? "-phase" + phaseFilter : "") + "-" + exportWhat;
    var stamp = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
    return { filename: "accountability-" + today + tag + "-" + stamp + ".xlsx", rows: rows };
  }

  // ---------- AL tab: hierarchy + weekly schedule ----------
  var ROPE_ORDER = ["red", "yellow", "green", "ojit", ""];
  var ROPE_LABEL = { red: "🔴 Red Rope", yellow: "🟡 Yellow Rope", green: "🟢 Green Rope", ojit: "🟠 OJIT — Rope in Training", mtl: "🔵 MTL", "": "⚪ Unassigned" };
  var ROPE_COLOR = { red: "#b91c1c", yellow: "#b45309", green: "#15803d", ojit: "#ea580c", mtl: "#1d4ed8", "": "#6b7280" };
  var ROPE_TINT = { red: "#f87171", yellow: "#fde68a", green: "#bbf7d0", ojit: "#fed7aa", mtl: "#bfdbfe", "": "transparent" };
  // colored name box: tinted row with a solid rope-color bar, black text for readability
  function ropeRowStyle(l) {
    var r = (l && l.rope) || "";
    if (!r) return "";
    return ' style="border-left:4px solid ' + ROPE_COLOR[r] + ';background:' + ROPE_TINT[r] + ';color:#000"';
  }

  function canEditAL() {
    // hierarchy editing: owner, MTL, red ropes only.
    if (!me) return false;
    var r = myRole();
    if (r === "owner" || isMTL()) return true;
    return me.rope === "red";
  }
  function canEditSchedule() {
    // schedule editing: everyone above plus yellow ropes.
    // yellow/green ropes see the hierarchy read-only; green sees schedule read-only.
    if (canEditAL()) return true;
    return me && myRole() === "leader" && me.rope === "yellow";
  }
  function canViewSchedule() {
    // weekly schedule sub-tab: every signed-in leader can look;
    // only owner/MTL/red ropes can edit (canEditAL)
    return !!me;
  }
  function alLeaders() {
    return (window._leadersAll || []).filter(function (l) { return l.active && l.role !== "owner"; });
  }
  function leaderNameById(id) {
    return (leadersById[id] && leadersById[id].display_name) || "—";
  }

  // schedule layout mirrors the weekly AL schedule post (sections → slots)
  var SCHEDULE_SECTIONS = [
    { key: "red", title: "Red Rope Positions", icon: "🔴", color: "#b91c1c", ropes: ["red"], slots: [
      { key: "program_trainer", label: "Program Assignment / Trainer", desc: "Oversees accountability, scheduling, formations, AL operations" },
      { key: "sched_event", label: "Scheduling / Event Planning", desc: "Oversees OJT, Open Ranks, mentorship, standards" },
      { key: "morale", label: "Morale & Special Projects Lead", desc: "Morale initiatives, recruiting events, special projects" }
    ]},
    { key: "yellow", title: "Yellow Rope Positions", icon: "🟡", color: "#b45309", ropes: ["yellow"], slots: [
      { key: "sched_acct", label: "Scheduling & Accountability Lead", desc: "Weekly AL schedule assignments" },
      { key: "ojt", label: "OJT & Training Lead", desc: "Peer training, drill prep, Open Ranks practice" },
      { key: "events", label: "Event Planning Lead", desc: "Morale events, Booster Club, volunteer coordination" },
      { key: "recruiting", label: "Recruiting Lead", desc: "Future rope mentorship and onboarding" },
      { key: "inpro", label: "Inpro Lead", desc: "Teach Inpros base rules, resources, Rope programs" }
    ]},
    { key: "green", title: "Green Rope Assignments", icon: "🟢", color: "#15803d", ropes: ["green"], slots: [
      { key: "shadow_sched", label: "Shadow: Scheduling & Accountability", desc: "Assist with weekly AL schedule assignments" },
      { key: "shadow_ojt", label: "Shadow: OJT & Training", desc: "Assist with drill prep and practices" },
      { key: "shadow_events", label: "Shadow: Event Planning", desc: "Assist morale events and projects" },
      { key: "shadow_recruiting", label: "Shadow: Recruiting", desc: "Assist incoming students and mentorship" },
      { key: "shadow_inpro", label: "Shadow: Inpros", desc: "Assist Inpros with base rules, resources, Rope programs" }
    ]},
    { key: "flights", title: "Flight & Bay Distribution", icon: "🏠", color: "#1d4ed8", ropes: null, slots: [] },
    { key: "pt", title: "PT & Open Ranks", icon: "💪", color: "#6d28d9", ropes: null, slots: [] }
  ];
  FLIGHTS.forEach(function (f) {
    SCHEDULE_SECTIONS[3].slots.push({ key: "cmd_" + f, label: f + " Flight Commander", desc: "GI party accountability conducted by bay AL" });
    SCHEDULE_SECTIONS[3].slots.push({ key: "west_" + f, label: f + " — West Bay" });
    SCHEDULE_SECTIONS[3].slots.push({ key: "south_" + f, label: f + " — South Bay" });
    SCHEDULE_SECTIONS[3].slots.push({ key: "east_" + f, label: f + " — East Bay" });
    SCHEDULE_SECTIONS[4].slots.push({ key: "ptlead_" + f, label: f + " — PT Lead" });
    SCHEDULE_SECTIONS[4].slots.push({ key: "ptacct_" + f, label: f + " — PT Accountability" });
    SCHEDULE_SECTIONS[4].slots.push({ key: "or1_" + f, label: f + " — Open Ranks Primary" });
    SCHEDULE_SECTIONS[4].slots.push({ key: "or2_" + f, label: f + " — Open Ranks Secondary" });
  });

  var schedWeekStart = mondayOf(new Date()); // Date (Monday)
  var schedWeekId = null;
  var schedSlots = {};   // "section|slot" -> leader_id
  var alTablesOk = true;

  function mondayOf(d) {
    var x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x;
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function isoDay(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }
  function fmtWeekLabel() {
    var end = new Date(schedWeekStart); end.setDate(end.getDate() + 6);
    var o = { month: "short", day: "numeric" };
    return "Week of " + schedWeekStart.toLocaleDateString("en-US", o) + " – " +
      end.toLocaleDateString("en-US", o) + ", " + end.getFullYear();
  }

  function showALView(which) {
    $("al-tab-hierarchy").classList.toggle("active", which === "hierarchy");
    $("al-tab-schedule").classList.toggle("active", which === "schedule");
    $("al-tab-removals").classList.toggle("active", which === "removals");
    $("al-view-hierarchy").classList.toggle("hidden", which !== "hierarchy");
    $("al-view-schedule").classList.toggle("hidden", which !== "schedule");
    $("al-view-removals").classList.toggle("hidden", which !== "removals");
    if (which === "schedule") loadSchedWeek().then(renderSchedule);
    if (which === "removals") renderRemovals();
  }

  function renderAL() {
    var vs = canViewSchedule();
    $("al-tab-schedule").classList.toggle("hidden", !vs);
    var vr = canEditAL();
    $("al-tab-removals").classList.toggle("hidden", !vr);
    updateRemovalCount();
    if (!vs) showALView("hierarchy");
    renderALHierarchy();
    if (!$("al-view-schedule").classList.contains("hidden")) loadSchedWeek().then(renderSchedule);
  }
  function updateRemovalCount() {
    var n = airmen.filter(function (a) { return a.removal_pending; }).length;
    var b = $("al-removal-count");
    b.textContent = n;
    b.classList.toggle("hidden", !n);
  }
  function renderRemovals() {
    var list = airmen.filter(function (a) { return a.removal_pending; })
      .sort(function (a, b) { return a.name.localeCompare(b.name); });
    var html = list.length ? "" : '<p class="muted">No pending removal requests.</p>';
    list.forEach(function (a) {
      html += '<div class="lrow"><span class="grow"><b>' + esc(a.name) + "</b><br/>" +
        '<span class="muted tiny">' + esc(a.building || "") + (a.room ? "-" + esc(a.room) : "") +
        (a.flight ? " \u00b7 " + esc(a.flight) : "") + '</span></span>' +
        '<button class="btn small danger" data-rm="' + a.id + '">Remove</button>' +
        '<button class="btn small" data-keep="' + a.id + '">Keep</button></div>';
    });
    $("al-removals").innerHTML = html;
    $("al-removals").querySelectorAll("[data-rm]").forEach(function (b) {
      b.addEventListener("click", function () { decideRemoval(b.getAttribute("data-rm"), true); });
    });
    $("al-removals").querySelectorAll("[data-keep]").forEach(function (b) {
      b.addEventListener("click", function () { decideRemoval(b.getAttribute("data-keep"), false); });
    });
  }
  async function decideRemoval(id, remove) {
    var a = null;
    for (var i = 0; i < airmen.length; i++) if (airmen[i].id === id) a = airmen[i];
    if (!a) return;
    if (remove) {
      askConfirm("Remove airman",
        "Remove " + a.name + " from the roster? This cannot be undone.",
        "Remove", async function () {
          var r = await sb.from("airmen").update({ active: false, removal_pending: false }).eq("id", id);
          if (r.error) { toast("Remove failed", true); return; }
          await audit("roster_remove", id, a.name, null, null, "approved removal");
          toast(a.name + " removed from roster");
          await loadAirmen(); renderAccount(); renderRemovals(); updateRemovalCount();
        });
    } else {
      var r2 = await sb.from("airmen").update({ removal_pending: false }).eq("id", id);
      if (r2.error) { toast("Failed", true); return; }
      await audit("removal_keep", id, a.name, null, null, "kept on roster");
      toast(a.name + " kept on roster");
      await loadAirmen(); renderAccount(); renderRemovals(); updateRemovalCount();
    }
  }

  // owner-only: delete a bad saved session entirely
  async function deleteSession(sessId) {
    var s = null;
    for (var i = 0; i < histSessions.length; i++) if (histSessions[i].id === sessId) s = histSessions[i];
    var label = s ? (s.label || MODES[s.mode] || s.mode) + " (" + s.accountability_date + ")" : "this session";
    askConfirm("Delete session",
      "Permanently delete " + label + " from history? This cannot be undone.",
      "Delete", async function () {
        var r = await sb.rpc("delete_session", { p_session_id: sessId });
        if (r.error) { toast("Delete failed: " + (r.error.message || ""), true); return; }
        toast("Session deleted");
        loadHistory();
      });
  }

  // ----- hierarchy -----
  function renderALHierarchy() {
    var edit = canEditAL();
    // remember which rope groups were open so edits don't collapse them
    var wasOpen = [];
    $("al-hierarchy").querySelectorAll("details").forEach(function (d, i) { if (d.open) wasOpen.push(i); });
    $("al-hierarchy-note").textContent = edit
      ? "Set each AL's rope, flight, and duty position — changes save instantly and sync to every phone."
      : "View only. Ropes are managed by the owner, MTLs, and red ropes.";
    var groups = { red: [], yellow: [], green: [], ojit: [], mtl: [], "": [] };
    alLeaders().forEach(function (l) {
      if (l.role === "mtl" || l.rope === "mtl") return; // MTLs live in Admin → Leaders, not the rope hierarchy
      var r = l.rope || "";
      (groups[r] || groups[""]).push(l);
    });
    var html = "";
    ROPE_ORDER.forEach(function (r) {
      var ls = groups[r].sort(function (a, b) { return a.display_name.localeCompare(b.display_name); });
      if (!ls.length) return;
      html += '<details class="card al-rope-group"><summary>' +
        ROPE_LABEL[r] + ' <span class="muted">(' + ls.length + ")</span></summary><div class=\"card-body\">";
      ls.forEach(function (l) {
        var inner = '<div class="al-name"><b>' + esc(l.display_name) + "</b>" +
          (l.flight ? ' <span class="tag">' + esc(l.flight) + "</span>" : "") + "</div>";
        if (edit) {
          inner += '<div class="al-mid">' +
            '<input class="al-pos" data-lid="' + l.id + '" placeholder="Duty position (e.g. Scheduling Lead)" value="' + esc(l.al_position || "") + '">' +
            '<div class="al-mid-row">' +
            '<select class="al-rope" data-lid="' + l.id + '" aria-label="Rope">' +
            ROPE_ORDER.map(function (o) {
              return '<option value="' + o + '"' + ((l.rope || "") === o ? " selected" : "") + ">" + ROPE_LABEL[o] + "</option>";
            }).join("") + "</select>" +
            '<select class="al-flight" data-lid="' + l.id + '" aria-label="Flight">' +
            '<option value="">— flight —</option>' +
            FLIGHTS.map(function (f) {
              return '<option value="' + f + '"' + (l.flight === f ? " selected" : "") + ">" + f + "</option>";
            }).join("") + "</select></div></div>";
        } else {
          inner += '<div class="al-pos-view"><span class="muted tiny">' + esc(l.al_position || "no position set") + "</span></div>";
        }
        html += '<div class="lrow stack"' + ropeRowStyle(l) + ">" + inner + "</div>";
      });
      html += "</div></details>";
    });
    $("al-hierarchy").innerHTML = html || '<p class="muted">No leaders yet.</p>';
    wasOpen.forEach(function (i) {
      var ds = $("al-hierarchy").querySelectorAll("details");
      if (ds[i]) ds[i].open = true;
    });
    // accordion: opening one rope group closes the others
    $("al-hierarchy").querySelectorAll("details.al-rope-group").forEach(function (d) {
      d.addEventListener("toggle", function () {
        if (!d.open) return;
        $("al-hierarchy").querySelectorAll("details.al-rope-group").forEach(function (o) {
          if (o !== d) o.open = false;
        });
        // scroll the newly opened group to the top of the view
        setTimeout(function () { d.scrollIntoView({ block: "start", behavior: "smooth" }); }, 60);
      });
    });
    if (edit) {
      $("al-hierarchy").querySelectorAll(".al-rope").forEach(function (sel) {
        sel.addEventListener("change", function () { setLeaderRope(sel.getAttribute("data-lid"), sel.value); });
      });
      $("al-hierarchy").querySelectorAll(".al-flight").forEach(function (sel) {
        sel.addEventListener("change", function () { setLeaderFlight(sel.getAttribute("data-lid"), sel.value || null); });
      });
      $("al-hierarchy").querySelectorAll(".al-pos").forEach(function (inp) {
        inp.addEventListener("change", function () { setLeaderPosition(inp.getAttribute("data-lid"), inp.value.trim()); });
      });
    }
  }

  async function setLeaderRope(id, rope) {
    var l = leadersById[id]; if (!l) return;
    if (me && id === me.id) { toast("Ask another admin to change your rope."); renderALHierarchy(); return; }
    // the database enforces this: staff only, and rope can never be 'mtl'
    // (MTL is a role now, not a rope — that's what closed the escalation hole)
    var r = await sb.rpc("set_leader_rope", { p_leader_id: id, p_rope: rope || null });
    if (r.error) { toast("Rope change failed"); renderALHierarchy(); return; }
    loadLeaders().then(function () {
      renderALHierarchy();
      if (!$("al-view-schedule").classList.contains("hidden")) renderSchedule();
      if (canAdmin() && !$("pane-admin").classList.contains("hidden")) renderAdminLeaders();
    });
  }
  async function setLeaderPosition(id, pos) {
    var l = findLeader(id); if (!l) return;
    var r = await sb.rpc("set_leader_position", { p_leader_id: id, p_position: pos || null });
    if (r.error) { toast("Position save failed: " + (r.error.message || ""), true); return; }
    loadLeaders().then(renderALHierarchy);
  }
  async function setLeaderFlight(id, flight) {
    var l = findLeader(id); if (!l) return;
    var r = await sb.rpc("set_leader_flight", { p_leader_id: id, p_flight: flight || null });
    if (r.error) { toast("Flight save failed: " + (r.error.message || ""), true); renderALHierarchy(); return; }
    loadLeaders().then(function () {
      renderALHierarchy();
      if (!$("al-view-schedule").classList.contains("hidden")) renderSchedule();
      if (canAdmin() && !$("pane-admin").classList.contains("hidden")) renderAdminLeaders();
    });
  }

  // ----- weekly schedule -----
  // slot keys like ptlead_Alpha / west_Bravo carry the flight as a suffix —
  // auto-generate prefers leaders assigned to that flight, falling back to any available AL.
  function slotFlight(slotKey) {
    for (var i = 0; i < FLIGHTS.length; i++) {
      var f = FLIGHTS[i];
      if (slotKey.length > f.length + 1 &&
          slotKey.slice(-f.length) === f &&
          slotKey.charAt(slotKey.length - f.length - 1) === "_") return f;
    }
    return null;
  }
  // everyone who can hold a schedule slot: active leaders below MTL (owner never, MTLs never)
  function schedLeaders(forAuto) {
    return alLeaders().filter(function (l) {
      if (l.role === "mtl" || (l.rope || "") === "mtl") return false;
      if (forAuto && (l.rope || "") === "ojit") return false; // trainees: manual placement only
      return true;
    }).sort(function (a, b) { return a.display_name.localeCompare(b.display_name); });
  }
  function eligibleFor(sec, slotKey, forAuto) {
    // every dropdown offers every leader below MTL — no rope or flight restriction
    return schedLeaders(!!forAuto);
  }

  async function ensureSchedWeek() {
    if (schedWeekId) return schedWeekId;
    // atomic upsert in the database — no two-phones race on week creation
    var r = await sb.rpc("schedule_ensure_week", { p_week_start: isoDay(schedWeekStart) });
    if (r.error) throw r.error;
    schedWeekId = r.data;
    return schedWeekId;
  }
  async function loadSchedWeek() {
    // viewers (green/OJIT) get a read-only path that never calls the
    // schedule_ensure_week RPC — creating weeks is an editor-only operation.
    try {
      var wid = schedWeekId;
      if (!wid) {
        var wr = await sb.from("al_schedule_weeks").select("id")
          .eq("week_start", isoDay(schedWeekStart)).maybeSingle();
        if (wr.error) throw wr.error;
        if (wr.data) wid = wr.data.id;
        else if (canEditSchedule()) wid = await ensureSchedWeek();
        else { schedWeekId = null; schedSlots = {}; alTablesOk = true; return; }
      }
      schedWeekId = wid;
      var r = await sb.from("al_schedule_slots").select("section,slot,leader_id").eq("week_id", wid);
      if (r.error) throw r.error;
      schedSlots = {};
      (r.data || []).forEach(function (s) { schedSlots[s.section + "|" + s.slot] = s.leader_id; });
      alTablesOk = true;
    } catch (e) {
      alTablesOk = false;
      schedSlots = {};
    }
  }

  function renderSchedule() {
    $("sched-week-label").textContent = fmtWeekLabel();
    var edit = canEditSchedule();
    $("sched-edit-buttons").style.display = edit ? "" : "none";
    if (!alTablesOk) {
      $("al-schedule").innerHTML = '<p class="error">Schedule tables not found — run supabase/migration_20260930_al.sql in the Supabase SQL Editor, then reload.</p>';
      return;
    }
    $("sched-note").textContent = edit
      ? "Pick a name per slot, or auto-generate the whole week and tweak it. Everything saves as you go."
      : "View only.";
    var html = "";
    SCHEDULE_SECTIONS.forEach(function (sec) {
      html += '<details class="card"><summary>' +
        sec.icon + " " + esc(sec.title) + ' <span class="muted">(' + sec.slots.length + ")</span></summary>" +
        '<div class="card-body sched-sec">';
      sec.slots.forEach(function (sl) {
        var key = sec.key + "|" + sl.key;
        var cur = schedSlots[key] || "";
        var elig = eligibleFor(sec, sl.key);
        if (cur && leadersById[cur] && !elig.some(function (l) { return l.id === cur; })) {
          elig = elig.concat([leadersById[cur]]); // keep a previously-assigned (e.g. MTL) pick visible
        }
        var opts = '<option value="">—</option>' + elig.map(function (l) {
          return '<option value="' + l.id + '"' + (cur === l.id ? " selected" : "") + ">" + esc(l.display_name) + "</option>";
        }).join("");
        html += '<div class="sched-row"><span class="grow"><b>' + esc(sl.label) + "</b>" +
          (sl.desc ? '<br/><span class="muted tiny">' + esc(sl.desc) + "</span>" : "") + "</span>" +
          (edit
            ? '<select class="sched-pick" data-key="' + esc(key) + '">' + opts + "</select>"
            : '<b>' + esc(leaderNameById(cur)) + "</b>") +
          "</div>";
      });
      html += "</div></details>";
    });
    $("al-schedule").innerHTML = html;
    if (edit) {
      $("al-schedule").querySelectorAll(".sched-pick").forEach(function (sel) {
        sel.addEventListener("change", function () { setSlot(sel.getAttribute("data-key"), sel.value || null); });
      });
    }
  }

  async function setSlot(key, leaderId) {
    if (!canEditSchedule()) { toast("View only.", true); return; }
    try {
      var wid = await ensureSchedWeek();
      var parts = key.split("|");
      if (!leaderId) {
        var dr = await sb.from("al_schedule_slots").delete().eq("week_id", wid).eq("section", parts[0]).eq("slot", parts[1]);
        if (dr.error) throw dr.error;
        delete schedSlots[key];
      } else {
        var r = await sb.from("al_schedule_slots")
          .upsert({ week_id: wid, section: parts[0], slot: parts[1], leader_id: leaderId }, { onConflict: "week_id,section,slot" });
        if (r.error) throw r.error;
        // verify the write landed before updating local state
        var vr = await sb.from("al_schedule_slots").select("leader_id")
          .eq("week_id", wid).eq("section", parts[0]).eq("slot", parts[1]).maybeSingle();
        if (vr.error || !vr.data || vr.data.leader_id !== leaderId) throw new Error("verify failed");
        schedSlots[key] = leaderId;
      }
      renderSchedule();
    } catch (e) { toast("Schedule save failed — try again", true); loadSchedWeek().then(renderSchedule); }
  }

  async function autoGenerate() {
    if (!canEditSchedule()) return;
    if (!confirm("Auto-generate the schedule for " + fmtWeekLabel() + "? This replaces the current week's picks.")) return;
    try {
      var wid = await ensureSchedWeek();
      // last week's assignments, to avoid repeating the same slot twice in a row
      var prevStart = new Date(schedWeekStart); prevStart.setDate(prevStart.getDate() - 7);
      var prevSlots = {};
      var pw = await sb.from("al_schedule_weeks").select("id").eq("week_start", isoDay(prevStart)).maybeSingle();
      if (pw.data) {
        var pr = await sb.from("al_schedule_slots").select("section,slot,leader_id").eq("week_id", pw.data.id);
        (pr.data || []).forEach(function (s) { prevSlots[s.section + "|" + s.slot] = s.leader_id; });
      }
      var picked = {};
      var rows = [];
      var skipped = 0;
      var allPool = schedLeaders(true).map(function (l) { return l.id; });
      var pickFresh = function (pool, avoid) {
        var avail = pool.filter(function (id) { return !picked[id] && id !== avoid; });
        if (!avail.length) avail = pool.filter(function (id) { return !picked[id]; });
        return avail.length ? avail[Math.floor(Math.random() * avail.length)] : null;
      };
      SCHEDULE_SECTIONS.forEach(function (sec) {
        sec.slots.forEach(function (sl) {
          var key = sec.key + "|" + sl.key;
          var avoid = prevSlots[key];
          // preferred pool: flight-matched for flight/bay/PT slots, rope-matched for rope sections
          var prefPool = null;
          var needFlight = (sec.key === "flights" || sec.key === "pt") ? slotFlight(sl.key) : null;
          if (needFlight) {
            prefPool = allPool.filter(function (id) { return leadersById[id] && leadersById[id].flight === needFlight; });
          } else if (sec.ropes) {
            prefPool = allPool.filter(function (id) { return leadersById[id] && sec.ropes.indexOf(leadersById[id].rope || "") >= 0; });
          }
          var id = (prefPool && prefPool.length ? pickFresh(prefPool, avoid) : null) ||
            pickFresh(allPool, avoid);
          if (!id && allPool.length) {
            // everyone already used somewhere — repeat someone, preferring the match pool
            var repo = (prefPool && prefPool.length ? prefPool : allPool).filter(function (x) { return x !== avoid; });
            if (!repo.length) repo = (prefPool && prefPool.length ? prefPool : allPool);
            id = repo[Math.floor(Math.random() * repo.length)];
          }
          if (!id) { skipped++; return; }
          picked[id] = true;
          rows.push({ week_id: wid, section: sec.key, slot: sl.key, leader_id: id });
          schedSlots[key] = id;
        });
      });
      // one atomic server call: the old slots are replaced in a single transaction,
      // so two phones generating at once can't leave a half-written week
      var gen = await sb.rpc("schedule_generate", {
        p_week_id: wid,
        p_slots: rows.map(function (x) { return { section: x.section, slot: x.slot, leader_id: x.leader_id }; }),
      });
      if (gen.error) throw gen.error;
      // verify the write landed before trusting local state
      await loadSchedWeek();
      renderSchedule();
      if (skipped) {
        toast(skipped + " slot" + (skipped === 1 ? "" : "s") + " left empty — no eligible leaders found.");
      } else {
        toast("Schedule generated — tweak any slot from the dropdowns.");
      }
    } catch (e) { toast("Auto-generate failed — try again", true); await loadSchedWeek(); renderSchedule(); }
  }

  function schedAssignments() {
    // every section with every slot (unassigned shows "—") — used by PDF + image exports
    return SCHEDULE_SECTIONS.map(function (sec) {
      return {
        sec: sec,
        items: sec.slots.map(function (sl) {
          var key = sec.key + "|" + sl.key;
          return { slot: sl.label, name: schedSlots[key] ? leaderNameById(schedSlots[key]) : "—" };
        }),
      };
    });
  }

  function exportSchedulePdf() {
    var secs = schedAssignments();
    var html = secs.map(function (s) {
      var rows = s.items.map(function (it, i) {
        return "<tr><td>" + (i + 1) + "</td><td>" + esc(it.slot) + "</td><td>" + esc(it.name) + "</td></tr>";
      }).join("");
      return "<h2>" + esc(s.sec.icon + " " + s.sec.title) + "</h2>" +
        "<table><tr><th>#</th><th>Slot</th><th>Assigned</th></tr>" + rows + "</table>";
    }).join("");
    $("print-doc").innerHTML =
      "<h1>🎖️ Airman Leaders — Weekly Schedule</h1>" +
      "<p>" + esc(fmtWeekLabel()) + " · 315th TRS · Exported by " + esc(me.display_name) + "</p>" + html;
    setTimeout(function () { window.print(); }, 60);
  }

  function exportScheduleImage() {
    var secs = schedAssignments();
    var W = 1200, padX = 48, y = 0;
    var cv = document.createElement("canvas");
    var x = cv.getContext("2d");
    var lineH = 46, secGap = 26;
    var totalH = 150 + secs.reduce(function (a, s) { return a + 64 + s.items.length * lineH + secGap; }, 0) + 60;
    cv.width = W; cv.height = totalH;
    x.fillStyle = "#ffffff"; x.fillRect(0, 0, W, totalH);
    y = 60;
    x.fillStyle = "#111827"; x.font = "bold 44px system-ui, sans-serif";
    x.fillText("🎖️ Airman Leaders — Weekly Schedule", padX, y); y += 52;
    x.fillStyle = "#4b5563"; x.font = "28px system-ui, sans-serif";
    x.fillText(fmtWeekLabel() + "  ·  315th TRS", padX, y); y += 40;
    secs.forEach(function (s) {
      y += secGap;
      x.fillStyle = s.sec.color; x.font = "bold 30px system-ui, sans-serif";
      x.fillText(s.sec.icon + " " + s.sec.title.toUpperCase(), padX, y); y += 14;
      x.strokeStyle = s.sec.color; x.lineWidth = 3;
      x.beginPath(); x.moveTo(padX, y); x.lineTo(W - padX, y); x.stroke(); y += 34;
      x.font = "26px system-ui, sans-serif";
      s.items.forEach(function (it) {
        x.fillStyle = "#374151";
        x.fillText(trunc(x, it.slot, W - padX - 420), padX + 8, y);
        x.fillStyle = "#111827"; x.font = "bold 26px system-ui, sans-serif";
        var nm = trunc(x, it.name, 380);
        x.fillText(nm, W - padX - x.measureText(nm).width, y);
        x.font = "26px system-ui, sans-serif";
        y += lineH;
      });
    });
    x.fillStyle = "#9ca3af"; x.font = "22px system-ui, sans-serif";
    x.fillText("Generated " + new Date().toLocaleString("en-US") + " · Delta Flight accountability tracker", padX, totalH - 30);
    var a = document.createElement("a");
    a.download = "al-schedule-" + isoDay(schedWeekStart) + ".png";
    document.body.appendChild(a);
    // Blob + object URL downloads far more reliably than a data-URL href,
    // especially on mobile browsers and in embedded web views.
    if (cv.toBlob) {
      cv.toBlob(function (blob) {
        if (!blob) { toast("Image export failed"); a.remove(); return; }
        a.href = URL.createObjectURL(blob);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
        toast("Schedule image downloaded.");
      }, "image/png");
    } else {
      a.href = cv.toDataURL("image/png");
      a.click(); a.remove();
      toast("Schedule image downloaded.");
    }
  }
  function trunc(x, s, maxW) {
    s = String(s);
    if (x.measureText(s).width <= maxW) return s;
    while (s.length > 1 && x.measureText(s + "…").width > maxW) s = s.slice(0, -1);
    return s + "…";
  }

  // ---------- history ----------
  var histSessions = [];
  async function loadHistory() {
    var el = $("history-list");
    el.innerHTML = '<p style="text-align:center;padding:24px 0">' + spinnerHTML() + "</p>";
    var r = await sb.from("history_sessions").select("*").order("accountability_date", { ascending: false }).order("archived_at", { ascending: false }).limit(80);
    if (r.error) { el.innerHTML = '<p class="error">Load failed.</p>'; return; }
    histSessions = r.data || [];
    renderHistoryList();
    renderScorecard(); // weekly flight totals at the top
  }
  var WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  function renderHistoryList() {
    var el = $("history-list");
    var from = ($("hist-from") && $("hist-from").value) || "";
    var to = ($("hist-to") && $("hist-to").value) || "";
    var ranged = !!(from || to);
    var list = histSessions.filter(function (s) {
      var d = s.accountability_date || "";
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });
    var clr = $("hist-range-clear");
    if (clr) clr.classList.toggle("hidden", !ranged);
    if (!histSessions.length) { el.innerHTML = '<div class="empty-note">No history yet.<br/>Yesterday\'s results appear here after the 3am reset.</div>'; return; }
    if (!list.length) { el.innerHTML = '<div class="empty-note">No sessions match this date range.</div>'; return; }
    var html = "";
    var lastDay = null;
    list.forEach(function (s) {
      if (s.accountability_date !== lastDay) {
        html += '<div class="bldg-head">' + fmtDate(s.accountability_date) + "</div>";
        lastDay = s.accountability_date;
      }
      var pct = s.total ? Math.round((s.accounted / s.total) * 100) : 0;
      var tm = s.archived_at ? fmtTime(s.archived_at) : "";
      html += '<div class="lrow"><span class="grow"><b>' + esc(s.label || MODES[s.mode] || s.mode) + "</b>" +
        (tm ? ' <span class="muted tiny">· saved ' + esc(tm) + "</span>" : "") + "<br/>" +
        '<span class="muted tiny">' + s.accounted + "/" + s.total + " accounted · " + s.missing + " missing · " + s.excused + " excused" +
        (s.late ? " · " + s.late + " late" : "") + '</span></span>' +
        '<span class="hist-actions' + (isOwner() ? " has-del" : "") + '">' +
        '<button class="btn chip tiny sess-exp" data-s="' + s.id + '" data-fmt="pdf" title="Export this session as PDF">📄</button>' +
        '<button class="btn chip tiny sess-exp" data-s="' + s.id + '" data-fmt="xlsx" title="Export this session as Excel">📊</button>' +
        (isOwner() ? '<button class="btn chip tiny sess-del" data-s="' + s.id + '" title="Delete this session">🗑</button>' : "") +
        '<span class="pill ' + (pct === 100 ? "accounted" : "missing") + '">' + pct + "%</span></span></div>";
    });
    el.innerHTML = html;
  }

  // ---------- weekly scorecard (top of History) ----------
  // weekly total per flight: each day adds (that day's accounted %) / 7.
  // a flight that's 100% accounted every day ends the week at 100%.
  var scWeekOffset = 0; // 0 = current week, -1 = last week, …
  function scWeekDays(offset) {
    var t = today || acctTodayStr();
    var base = new Date(t + "T12:00:00");
    var dowMon = (base.getDay() + 6) % 7; // 0 = Monday
    var mon = new Date(base); mon.setDate(base.getDate() - dowMon + (offset || 0) * 7);
    var days = [];
    for (var i = 0; i < 7; i++) {
      var d = new Date(mon); d.setDate(mon.getDate() + i);
      days.push(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"));
    }
    return days;
  }
  function scShort(ymd) { return fmtDate(ymd).replace(/, \d{4}$/, ""); } // "Sep 28"
  async function renderScorecard() {
    var box = $("sc-rows"); if (!box) return;
    var days = scWeekDays(scWeekOffset);
    var lbl = $("sc-weeklbl");
    if (lbl) lbl.textContent = scShort(days[0]) + " – " + scShort(days[6]);
    var nx = $("sc-next"); if (nx) nx.disabled = scWeekOffset >= 0;
    box.innerHTML = '<p class="muted tiny">Loading…</p>';
    try {
      var rows = [];
      try {
        rows = await fetchAll(sb.from("checkin_history")
          .select("accountability_date,status,airman_id,marked_at,flight_snap")
          .gte("accountability_date", days[0]).lte("accountability_date", days[6]));
      } catch (e) { rows = []; }
      // dedupe: ONE row per airman per day (keep the latest mark). Days with both
      // a manual save and the 3 AM rollover used to count the same airman twice.
      var seen = {};
      rows.forEach(function (x) {
        var k = x.airman_id + "|" + x.accountability_date;
        var prev = seen[k];
        if (!prev || (x.marked_at || "") > (prev.marked_at || "")) seen[k] = x;
      });
      rows = Object.keys(seen).map(function (k) { return seen[k]; });
      // flight attribution: prefer the frozen snapshot, fall back to the live roster
      var flightOf = {};
      airmen.forEach(function (a) { flightOf[a.id] = a.flight; });
      var flightOfRow = function (x) { return x.flight_snap || flightOf[x.airman_id] || ""; };
      // denominator: the FULL flight roster (every active airman in the flight),
      // not just the ones with a mark that day
      var flightTotal = {};
      FLIGHTS.forEach(function (f) {
        flightTotal[f] = airmen.filter(function (a) { return a.flight === f; }).length;
      });
      var totals = {};
      FLIGHTS.forEach(function (f) {
        var wk = 0;
        var denom = flightTotal[f] || 1;
        days.forEach(function (d) {
          var dr = rows.filter(function (x) { return x.accountability_date === d && flightOfRow(x) === f; });
          var acc = dr.filter(function (x) { return x.status === "accounted"; }).length;
          wk += (acc / denom) * 100 / 7; // days with no session add 0/7
        });
        totals[f] = Math.round(wk);
      });
      var best = Math.max(totals.Alpha, totals.Bravo, totals.Charlie, totals.Delta);
      var crowned = false;
      var SC_COLOR = { Alpha: "#69db7c", Bravo: "#ffd43b", Charlie: "#ff8787", Delta: "#66b8f5" };
      box.innerHTML = FLIGHTS.map(function (f) {
        var crown = (best > 0 && !crowned && totals[f] === best) ? " 👑" : "";
        if (crown) crowned = true;
        return '<div class="sc-row"><span class="sc-name">' + FLIGHT_ICON[f] + " " + esc(f) + crown + "</span>" +
          '<span class="sc-track"><span class="sc-fill" data-w="' + totals[f] + '" style="width:0;background:' + SC_COLOR[f] + '"></span></span>' +
          '<span class="sc-pct">' + totals[f] + "%</span></div>";
      }).join("");
      // animate the bars growing to their %
      setTimeout(function () {
        Array.prototype.forEach.call(box.querySelectorAll(".sc-fill"), function (el) {
          el.style.width = el.getAttribute("data-w") + "%";
        });
      }, 60);
    } catch (e) {
      box.innerHTML = '<p class="error">Scorecard failed to load.</p>';
    }
  }

  // textarea that grows with its content (duty position fields)
  // ---------- manual save: archive the current session to history ----------
  // customScope: null = whole roster; otherwise an array of airmen (the "custom" filter option)
  // double-tap guard: the server creates a session per call, so never fire twice
  var saveBusy = false;
  async function saveSessionToHistory(skipConfirm, customScope) {
    if (saveBusy) { toast("Already saving…"); return false; }
    if (!canSave()) { toast("Saving is for yellow/red ropes and admins.", true); return false; }
    var custom = !!customScope;
    var roster = (customScope || airmen.filter(function (a) { return a.active; }))
      .filter(function (a) { return !a.removal_pending; }); // pending removals don't go on the report
    var label = custom ? filterComboLabel() : (MODES[mode] || mode);
    // preview counts from what's on the board right now (the server recounts authoritatively)
    var chk = await sb.from("checkins").select("airman_id,status")
      .eq("accountability_date", today).eq("mode", mode);
    if (chk.error) { toast("Load failed"); return false; }
    var rows = chk.data || [];
    if (custom) {
      var ids = {};
      roster.forEach(function (a) { ids[a.id] = true; });
      rows = rows.filter(function (r) { return ids[r.airman_id]; });
    }
    if (!rows.length) { toast("Nothing logged yet for " + label); return false; }
    var acc = rows.filter(function (r) { return r.status === "accounted"; }).length;
    var exc = rows.filter(function (r) { return r.status === "excused"; }).length;
    var lateCt = rows.filter(function (r) { return r.status === "late"; }).length;
    var total = roster.length;
    var missing = total - acc - exc - lateCt;
    var msg = "Save " + label + " to history?\n" +
      acc + " accounted · " + missing + " missing · " + exc + " excused" + (lateCt ? " · " + lateCt + " late" : "") + "\n" +
      (custom ? "Only the " + total + " airmen in this filter are saved." : "The whole roster is saved.") +
      " Marks stay on the board until Reset or the 3 AM reset." +
      "\n(Earlier saves today are kept — nothing is overwritten.)";
    if (!skipConfirm && !(await askConfirmP("Save session",
        msg, "Save"))) return false;
    saveBusy = true;
    try {
      // one atomic server call: session row + snapshot details + audit row.
      // the server recounts, stamps, and snapshots — the browser sends no data rows.
      var rr = await sb.rpc("save_session", {
        p_mode: mode,
        p_label: label,
        p_airman_ids: custom ? roster.map(function (a) { return a.id; }) : null,
      });
      if (rr.error) { toast("Save failed: " + (rr.error.message || "unknown error")); return false; }
      // marks stay on the board after a save — only Reset or the 3 AM auto-reset clears them
      toast(label + " saved to history");
      emailSessionReport(rr.data.session_id);
      loadCheckins().then(renderAccount);
      loadHistory();
      return true;
    } finally {
      saveBusy = false;
    }
  }

  // ---------- reset: clear the ON-SCREEN (filtered) check-ins WITHOUT archiving ----------
  // double-tap guard: reset is destructive, never fire it twice
  var resetBusy = false;
  async function resetSession() {
    if (resetBusy) { toast("Reset already running…"); return; }
    if (!canSave()) { toast("Reset is for yellow/red ropes and admins.", true); return; }
    var scope = exportScope();
    if (!scope.length) { toast("Nothing on screen to reset"); return; }
    var ids = scope.map(function (a) { return a.id; });
    var chk = await sb.from("checkins").select("airman_id")
      .eq("accountability_date", today).eq("mode", mode).in("airman_id", ids).limit(1);
    if (chk.error) { toast("Load failed: " + (chk.error.message || ""), true); return; }
    if (!chk.data || !chk.data.length) { toast("Nothing logged yet for what's on screen"); return; }
    var label = MODES[mode] || mode;
    askConfirm("Reset board",
      "Reset the " + scope.length + " shown airmen to blank?" + scopeLabel() +
      "\nThis does NOT save to history — it just clears the board.",
      "Reset", async function () {
        resetBusy = true;
        try {
          // one atomic server call: delete + self-verification. Three outcomes:
          // verified clear → success; remaining > 0 → not clear, try again;
          // RPC error → "couldn't verify". A failed verification is NEVER success.
          var r = await sb.rpc("reset_board", { p_mode: mode, p_airman_ids: ids });
          if (r.error) { toast("Reset couldn't be verified — check connection and try again", true); return; }
          if (!r.data.verified) {
            toast("Reset didn't clear (" + r.data.remaining + " left) — try again", true);
            await loadCheckins(); renderAccount();
            return;
          }
          checkins = {};
          renderAccount();
          toast(label + " check-ins cleared");
        } finally {
          resetBusy = false;
        }
      });
  }

  // ---------- session email reports (Admin -> Email reports) ----------
  // Reports go through the "send-report" Edge Function (Brevo relay).
  // Recipients are plain email addresses — no per-person signup or keys.
  async function getReportConfig() {
    try {
      var r = await sb.from("meta").select("key,value").in("key", ["report_targets", "report_email_on"]);
      if (r.error) return { targets: [], on: false };
      var m = {};
      (r.data || []).forEach(function (x) { m[x.key] = x.value; });
      var targets = [];
      if (m.report_targets != null) {
        try { targets = JSON.parse(m.report_targets) || []; } catch (e) { targets = []; }
      }
      // old Web3Forms entries ({label, key}) carry no email address — drop them
      targets = targets.filter(function (t) { return t && t.email && t.email.indexOf("@") > 0; });
      return { targets: targets, on: m.report_email_on === "1" };
    } catch (e) { return { targets: [], on: false }; }
  }

  // ---------- scheduled emails: timer status + key boxes (Admin -> Email reports) ----------
  // The Monday Mayhem and 341 digest timers live in the database (pg_cron).
  // This shows whether they're actually scheduled, when they last ran, and
  // when they last sent — so a dead timer is visible instead of silent.
  async function loadSchedMail() {
    var el = $("sched-mail-status");
    if (!el) return;
    try {
      var r = await sb.rpc("email_cron_status");
      if (r.error) { el.innerHTML = '<p class="muted tiny">Timer status unavailable.</p>'; return; }
      var d = r.data || {};
      var jobs = {};
      (d.jobs || []).forEach(function (j) { jobs[j.name] = j; });
      var row = function (label, job, lastSent) {
        var st = job
          ? (job.active ? "✅ on" : "⏸ off") + ' <span class="muted tiny">(' + esc(job.schedule) + ")</span>"
          : "❌ not scheduled";
        var last = lastSent ? " · last sent " + esc(fmtDate(String(lastSent).slice(0, 10)) + " " + fmtTime(lastSent)) : "";
        var run = job && job.last_run ? " · last run " + esc(fmtTime(job.last_run)) : "";
        return '<p class="tiny" style="margin:4px 0">' + label + ": " + st + last + run + "</p>";
      };
      el.innerHTML =
        row("📅 Monday Mayhem", jobs["weekend-report"], (d.last_sent || {}).weekend) +
        row("📋 341 digest", jobs["digest-341"], (d.last_sent || {}).digest) +
        '<p class="tiny" style="margin:4px 0">🧹 Edit-log cleanup: ' +
        (jobs["audit-retention"] ? "✅ on" : "❌ off") +
        ' <span class="muted tiny">(entries older than 1 year are deleted)</span></p>' +
        (((d.keys_set || {}).weekend) ? "" : '<p class="tiny" style="color:#f5c04a;margin:4px 0">⚠ Mayhem key not set — paste it below.</p>') +
        (((d.keys_set || {}).digest) ? "" : '<p class="tiny" style="color:#f5c04a;margin:4px 0">⚠ Digest key not set — paste it below.</p>');
    } catch (e) {
      el.innerHTML = '<p class="muted tiny">Timer status unavailable.</p>';
    }
  }
  async function saveSchedKeys() {
    var err = $("sched-key-error");
    err.classList.add("hidden");
    var w = $("sched-key-weekend").value.trim();
    var dg = $("sched-key-digest").value.trim();
    if (!w && !dg) { err.textContent = "Paste at least one key."; err.classList.remove("hidden"); return; }
    $("sched-key-save").disabled = true;
    try {
      if (w) {
        var r1 = await sb.rpc("set_app_secret", { p_key: "weekend_key", p_value: w });
        if (r1.error) throw r1.error;
      }
      if (dg) {
        var r2 = await sb.rpc("set_app_secret", { p_key: "digest_key", p_value: dg });
        if (r2.error) throw r2.error;
      }
      $("sched-key-weekend").value = "";
      $("sched-key-digest").value = "";
      toast("Keys saved — timers are live");
      loadSchedMail();
    } catch (e) {
      err.textContent = "Save failed: " + (e.message || "");
      err.classList.remove("hidden");
    }
    $("sched-key-save").disabled = false;
  }

  // recent email delivery receipts — a failed email is a recorded fact, not a mystery
  async function loadDeliveries() {
    var el = $("report-deliveries");
    if (!el) return;
    try {
      var r = await sb.from("report_deliveries").select("created_at,kind,recipient,status,error")
        .order("created_at", { ascending: false }).limit(10);
      var rows = r.data || [];
      if (!rows.length) { el.innerHTML = '<p class="muted tiny">No emails sent yet.</p>'; return; }
      el.innerHTML = '<p class="muted tiny"><b>Recent sends</b></p>' + rows.map(function (x) {
        var when = x.created_at ? fmtDate(x.created_at.slice(0, 10)) + " " + fmtTime(x.created_at) : "";
        var badge = x.status === "sent" ? '<span class="pill accounted">sent</span>' : '<span class="pill missing">failed</span>';
        return '<div class="tiny" style="margin:2px 0">' + badge + " " + esc(x.kind) + " → " + esc(x.recipient) +
          ' <span class="muted">' + esc(when) + "</span>" +
          (x.error ? '<br><span class="muted">' + esc(x.error) + "</span>" : "") + "</div>";
      }).join("");
    } catch (e) { el.innerHTML = ""; }
  }
  async function loadReportSettings() {
    var rcfg = await getReportConfig();
    if (!$("report-email-on")) return;
    $("report-email-on").checked = rcfg.on;
    renderReportTargets(rcfg.targets);
    var n = rcfg.targets.length;
    $("report-email-status").textContent = n
      ? (rcfg.on ? "Reports will be emailed to " + n + " inbox" + (n === 1 ? "" : "es") + " on every save."
                 : "Auto-send is off — saved sessions stay in the app only.")
      : "No recipients yet — add the first inbox below.";
  }
  function renderReportTargets(targets) {
    var box = $("report-target-list");
    box.innerHTML = targets.map(function (t) {
      return '<div class="lrow"><span class="grow">' + esc(t.label || t.email) +
        ' <span class="muted tiny">' + esc(t.email) + '</span></span>' +
        '<label class="muted tiny" title="Monday Mayhem Report"><input type="checkbox" data-wk="' +
        esc(t.email) + '"' + (t.weekend ? " checked" : "") + ' style="width:auto" /> Monday Mayhem</label>' +
        '<label class="muted tiny" title="Daily 7 AM 341 digest (one PDF)"><input type="checkbox" data-d341="' +
        esc(t.email) + '"' + (t.digest341 ? " checked" : "") + ' style="width:auto" /> 341 digest</label>' +
        '<button class="btn small" data-email="' + esc(t.email) + '">Remove</button></div>';
    }).join("") || '<p class="muted tiny">No recipients yet.</p>';
    box.querySelectorAll("button").forEach(function (b) {
      b.addEventListener("click", function () { removeReportTarget(b.getAttribute("data-email")); });
    });
    box.querySelectorAll("input[data-wk]").forEach(function (cb) {
      cb.addEventListener("change", function () { toggleWeekendTarget(cb.getAttribute("data-wk"), cb.checked); });
    });
    box.querySelectorAll("input[data-d341]").forEach(function (cb) {
      cb.addEventListener("change", function () { toggleDigest341Target(cb.getAttribute("data-d341"), cb.checked); });
    });
  }
  async function toggleWeekendTarget(email, on) {
    var rcfg = await getReportConfig();
    var t = null;
    rcfg.targets.forEach(function (x) { if (x.email === email) t = x; });
    if (!t) return;
    t.weekend = !!on;
    if (!await saveReportTargets(rcfg.targets)) { toast("Save failed"); loadReportSettings(); }
  }
  async function toggleDigest341Target(email, on) {
    var rcfg = await getReportConfig();
    var t = null;
    rcfg.targets.forEach(function (x) { if (x.email === email) t = x; });
    if (!t) return;
    t.digest341 = !!on;
    if (!await saveReportTargets(rcfg.targets)) { toast("Save failed"); loadReportSettings(); }
  }
  async function saveReportTargets(targets) {
    var r = await sb.from("meta").upsert({ key: "report_targets", value: JSON.stringify(targets) }, { onConflict: "key" });
    return !r.error;
  }
  async function addReportTarget() {
    var label = $("report-target-label").value.trim();
    var email = $("report-target-email").value.trim();
    if (!label) { toast("Give this inbox a label (e.g. their name)"); return; }
    if (email.indexOf("@") < 1 || email.indexOf(".") < 0) { toast("That doesn't look like an email address"); return; }
    var rcfg = await getReportConfig();
    if (rcfg.targets.some(function (t) { return t.email.toLowerCase() === email.toLowerCase(); })) { toast("Already listed"); return; }
    rcfg.targets.push({ label: label, email: email, weekend: false, digest341: false });
    if (!await saveReportTargets(rcfg.targets)) { toast("Save failed"); return; }
    $("report-target-label").value = "";
    $("report-target-email").value = "";
    loadReportSettings();
    toast("Added — they'll get reports on every save" + (rcfg.on ? "" : " once auto-send is on"));
  }
  async function removeReportTarget(email) {
    var rcfg = await getReportConfig();
    rcfg.targets = rcfg.targets.filter(function (t) { return t.email !== email; });
    if (!await saveReportTargets(rcfg.targets)) { toast("Save failed"); return; }
    loadReportSettings();
    toast("Removed");
  }
  async function toggleReportOn() {
    var on = $("report-email-on").checked ? "1" : "0";
    var r = await sb.from("meta").upsert({ key: "report_email_on", value: on }, { onConflict: "key" });
    if (r.error) { toast("Save failed"); return; }
    loadReportSettings();
  }

  // Session email: the app only hands the session id + the leader's JWT to the
  // edge function. The function verifies the caller, builds the PDF + Excel
  // FROM THE DATABASE (with the frozen snapshots), reads the recipients
  // itself, and records one report_deliveries row per inbox. The browser
  // never supplies recipients, subjects, or content anymore.
  async function emailSessionReport(sessionId) {
    try {
      var sess = await sb.auth.getSession();
      var tok = sess.data.session && sess.data.session.access_token;
      if (!tok) return;
      var r = await fetch(cfg.SUPABASE_URL + "/functions/v1/send-report", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
        body: JSON.stringify({ session_report: true, session_id: sessionId }),
      });
      var j = await r.json().catch(function () { return {}; });
      if (j.ok) {
        if (j.sent) toast("Report emailed to " + j.sent + " inbox" + (j.sent === 1 ? "" : "es"));
      } else if (j.note !== "auto-send is off" && j.note !== "no recipients") {
        // a durable failure record lives in report_deliveries — the toast is just the heads-up
        toast("Saved — email failed: " + (j.error || "unknown"));
      }
    } catch (err) {
      toast("Saved — email failed to send");
    }
  }

  // history date range (shared by the list and the whole-log exports)
  function histRange() {
    return {
      from: ($("hist-from") && $("hist-from").value) || "",
      to: ($("hist-to") && $("hist-to").value) || "",
    };
  }
  async function exportHistoryPdf() {
    var btn = $("hist-export-pdf");
    btn.disabled = true; var old = btn.textContent; btn.textContent = "Preparing…";
    try {
      var rg = histRange();
      var q = sb.from("history_sessions").select("*")
        .order("accountability_date", { ascending: false }).order("mode");
      if (rg.from) q = q.gte("accountability_date", rg.from);
      if (rg.to) q = q.lte("accountability_date", rg.to);
      var rows;
      try { rows = await fetchAll(q); }
      catch (e) { toast("Load failed — try a smaller date range", true); return; }
      var body = (rows || []).map(function (s) {
        var pct = s.total ? Math.round((s.accounted / s.total) * 100) : 0;
        return "<tr><td>" + esc(fmtDate(s.accountability_date)) + "</td><td>" + esc(MODES[s.mode] || s.mode) +
          "</td><td>" + s.accounted + "/" + s.total + "</td><td>" + s.missing + "</td><td>" + s.excused +
          "</td><td>" + (s.late || 0) + "</td><td>" + pct + "%</td></tr>";
      }).join("");
      var rangeTxt = rg.from || rg.to ? " (" + (rg.from || "…") + " → " + (rg.to || "…") + ")" : "";
      $("print-doc").innerHTML =
        "<h1>🕘 Accountability History" + esc(rangeTxt) + "</h1>" +
        "<p>315th TRS · Exported by " + esc(me.display_name) + " · " + esc(fmtDate(today)) + "</p>" +
        (body ? "<table><tr><th>Date</th><th>Session</th><th>Accounted</th><th>Missing</th><th>Excused</th><th>Late</th><th>Rate</th></tr>" + body + "</table>"
          : "<p>No history in that range.</p>");
      setTimeout(function () { window.print(); }, 60);
    } finally {
      btn.disabled = false; btn.textContent = old;
    }
  }

  // ---------- history: whole-log Excel export ----------
  async function exportHistoryExcel() {
    var btn = $("hist-export-xlsx");
    btn.disabled = true; var old = btn.textContent; btn.textContent = "Preparing…";
    try {
      var rg = histRange();
      var q = sb.from("history_sessions").select("*")
        .order("accountability_date", { ascending: false }).order("mode");
      if (rg.from) q = q.gte("accountability_date", rg.from);
      if (rg.to) q = q.lte("accountability_date", rg.to);
      var rows;
      try { rows = await fetchAll(q); }
      catch (e) { toast("Load failed — try a smaller date range", true); return; }
      var body = (rows || []).map(function (s) {
        var pct = s.total ? Math.round((s.accounted / s.total) * 100) : 0;
        return [fmtDate(s.accountability_date), MODES[s.mode] || s.mode,
          s.accounted + "/" + s.total, s.missing, s.excused, s.late || 0, pct + "%"];
      });
      if (!body.length) { toast("No history in that range"); return; }
      var tag = rg.from || rg.to ? (rg.from || "start") + "_to_" + (rg.to || "now") : "all";
      excelExport("history-" + tag + "-" + today + ".xlsx", "History",
        ["Date", "Session", "Accounted", "Missing", "Excused", "Late", "Rate"], body,
        [{ wch: 16 }, { wch: 26 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 8 }, { wch: 8 }]);
      toast("History exported (" + body.length + " sessions)");
    } finally {
      btn.disabled = false; btn.textContent = old;
    }
  }

  // ---------- per-session Excel export ----------
  // order: missing first, then excused / late / anyone with a note, then plain accounted
  function histRowsSorted(hrows) {
    var rows = (hrows || []).map(function (x) {
      var note = x.note || "";
      if (x.status === "late") note = "Late " + fmtTime(x.marked_at) + (note ? " — " + note : "");
      // v66 rows carry name_snap already; older shapes come through the airmen() join
      return { name: x.name || (x.airmen && x.airmen.name) || "?", status: x.status, note: note };
    });
    var rank = function (r) {
      if (r.status === "missing") return 0;
      if (r.status === "excused" || r.status === "late" || r.note) return 1;
      return 2;
    };
    rows.sort(function (a, b) {
      return (rank(a) - rank(b)) || (a.name < b.name ? -1 : 1);
    });
    return rows;
  }
  async function exportSessionExcel(sessId) {
    var s = await sb.from("history_sessions").select("*").eq("id", sessId).maybeSingle();
    if (s.error) { toast("Load failed: " + (s.error.message || "unknown error"), true); return; }
    // detail rows carry frozen roster snapshots (v66) — no live join needed
    var rows = [];
    try {
      rows = await fetchAll(sb.from("checkin_history")
        .select("status,note,marked_at,name_snap,building_snap,room_snap,airman_id")
        .eq("session_id", sessId));
    } catch (e) { toast("Load failed", true); return; }
    var amap = {};
    airmen.forEach(function (a) { amap[a.id] = a; });
    var hrows = rows.map(function (x) {
      var live = amap[x.airman_id] || {};
      return {
        name: x.name_snap || live.name || "Unknown",
        building: x.building_snap || live.building || "",
        room: x.room_snap || live.room || "",
        status: x.status, note: x.note, marked_at: x.marked_at,
      };
    });
    var body = histRowsSorted(hrows).map(function (x) {
      return [x.name, (x.building || "") + (x.room ? "-" + x.room : ""),
        STATUS_LABEL[x.status] || x.status, x.marked_at ? fmtTime(x.marked_at) : "", x.note];
    });
    if (!rows.length) { toast("No records for that session"); return; }
    var sess = s.data;
    var stamp = sess.accountability_date + "-" + (sess.mode || "session") + "-" + String(sessId).slice(0, 8);
    excelExport("session-" + stamp + ".xlsx",
      (MODES[sess.mode] || sess.mode).slice(0, 28),
      ["Airman", "Room", "Status", "Marked at", "Note"], body,
      [{ wch: 28 }, { wch: 14 }, { wch: 16 }, { wch: 12 }, { wch: 44 }]);
    toast("Session exported");
  }

  // ---------- per-session PDF export ----------
  async function exportSessionPdf(sessId) {
    var s = await sb.from("history_sessions").select("*").eq("id", sessId).maybeSingle();
    if (s.error) { toast("Load failed: " + (s.error.message || "unknown error"), true); return; }
    // detail rows carry frozen roster snapshots (v66) — no live join needed
    var hrows = [];
    try {
      hrows = await fetchAll(sb.from("checkin_history")
        .select("status,note,marked_at,name_snap,building_snap,room_snap,airman_id")
        .eq("session_id", sessId));
    } catch (e) { toast("Load failed", true); return; }
    var amap = {};
    airmen.forEach(function (a) { amap[a.id] = a; });
    hrows = hrows.map(function (x) {
      var live = amap[x.airman_id] || {};
      return {
        name: x.name_snap || live.name || "Unknown",
        building: x.building_snap || live.building || "",
        room: x.room_snap || live.room || "",
        status: x.status, note: x.note, marked_at: x.marked_at,
      };
    });
    var sess = s.data;
    var dateStr = sess ? sess.accountability_date : "";
    var modeKey = sess ? sess.mode : "";
    var rows = histRowsSorted(hrows);
    var body = rows.map(function (r) {
      return "<tr><td>" + esc(r.name) + "</td><td>" + esc((r.building || "") + (r.room ? "-" + r.room : "")) +
        "</td><td>" + esc(STATUS_LABEL[r.status] || r.status) + "</td><td>" + esc(r.marked_at ? fmtTime(r.marked_at) : "") +
        "</td><td>" + esc(r.note) + "</td></tr>";
    }).join("");
    var pct = sess && sess.total ? Math.round((sess.accounted / sess.total) * 100) : 0;
    var lateTxt = sess && sess.late ? " · " + sess.late + " late" : "";
    $("print-doc").innerHTML =
      "<h1>🕘 " + esc(fmtDate(dateStr)) + " — " + esc(MODES[modeKey] || modeKey) + "</h1>" +
      "<p>315th TRS · Exported by " + esc(me.display_name) + "</p>" +
      (sess ? "<p>" + sess.accounted + "/" + sess.total + " accounted (" + pct + "%) · " +
        sess.missing + " missing · " + sess.excused + " excused" + lateTxt + "</p>" : "") +
      (body ? "<table><tr><th>Airman</th><th>Room</th><th>Status</th><th>Marked at</th><th>Note</th></tr>" + body + "</table>"
        : "<p>No individual records for this session.</p>");
    setTimeout(function () { window.print(); }, 60);
  }

  // ---------- per-airman stats ----------
  var statsAirman = null, statsRows = null;
  async function openStats(a) {
    if (!a) return;
    closeSheet();
    statsAirman = a; statsRows = null;
    $("stats-name").textContent = a.name || "?";
    $("stats-sub").textContent = "Building " + (a.building || "—") + " · Room " + (a.room || "—");
    $("stats-pct").textContent = "…"; $("stats-streak").textContent = "…";
    $("stats-miss").textContent = "…"; $("stats-exc").textContent = "…";
    $("stats-dots").innerHTML = ""; $("stats-detail").textContent = "";
    trapOpen("stats-modal");
    // one fetch of this airman's whole history — pct and per-mode are ALL-TIME,
    // the dots show the most recent 14 sessions
    var rows = [];
    try {
      rows = await fetchAll(sb.from("checkin_history")
        .select("accountability_date, mode, status, note, marked_at, session_id, name_snap")
        .eq("airman_id", a.id).order("accountability_date", { ascending: false }));
    } catch (e) { $("stats-detail").textContent = "Load failed."; return; }
    if (!rows.length) {
      $("stats-detail").textContent = "No history yet.";
      $("stats-pct").textContent = "–"; $("stats-streak").textContent = "–";
      $("stats-miss").textContent = "–"; $("stats-exc").textContent = "–";
      return;
    }
    statsRows = rows;
    var acc = rows.filter(function (x) { return x.status === "accounted"; }).length;
    var missN = rows.filter(function (x) { return x.status === "missing"; }).length;
    var excN = rows.filter(function (x) { return x.status === "excused"; }).length;
    var lateN = rows.filter(function (x) { return x.status === "late"; }).length;
    $("stats-pct").textContent = Math.round((acc / rows.length) * 100) + "%";
    $("stats-miss").textContent = missN;
    $("stats-exc").textContent = excN;
    // 341 count replaces the old day-streak stat
    var n341 = 0;
    try {
      var c341 = await sb.from("form341").select("id", { count: "exact", head: true }).eq("airman_id", a.id);
      n341 = c341.count || 0;
    } catch (e) { /* table may not exist yet — leave 0 */ }
    $("stats-streak").textContent = n341;
    var dots = rows.slice(0, 14).reverse().map(function (x) {
      var tip = x.accountability_date + " " + x.mode + " " + x.status + (x.note ? " — " + x.note : "");
      return '<span class="dot ' + x.status + '" title="' + esc(tip) + '"></span>';
    }).join("");
    $("stats-dots").innerHTML = dots;
    var byMode = {};
    rows.forEach(function (x) {
      byMode[x.mode] = byMode[x.mode] || { n: 0, acc: 0 };
      byMode[x.mode].n++; if (x.status === "accounted") byMode[x.mode].acc++;
    });
    var detail = Object.keys(byMode).map(function (m) {
      return (MODES[m] || m) + ": " + byMode[m].acc + "/" + byMode[m].n;
    }).join(" · ");
    $("stats-detail").textContent = rows.length + " records (all time)" +
      " · " + n341 + " 341" + (n341 === 1 ? "" : "s") + (lateN ? " · " + lateN + " late" : "") + " · " + detail;
  }

  // ---------- per-airman full-history PDF ----------
  async function exportAirmanPdf() {
    var a = statsAirman, rows = statsRows;
    if (!a || !rows || !rows.length) { toast("No history to export"); return; }
    // resolve custom session labels (e.g. "239 / Alpha / Phase 1") where available
    var labels = {}, sids = [];
    rows.forEach(function (r) { if (r.session_id && !(r.session_id in labels)) { labels[r.session_id] = true; sids.push(r.session_id); } });
    if (sids.length) {
      var lr = await sb.from("history_sessions").select("id,label,mode").in("id", sids);
      (lr.data || []).forEach(function (s) { labels[s.id] = s.label || MODES[s.mode] || s.mode; });
    }
    var chrono = rows.slice().sort(function (x, y) {
      if (x.accountability_date !== y.accountability_date) return x.accountability_date < y.accountability_date ? -1 : 1;
      return (x.marked_at || "") < (y.marked_at || "") ? -1 : 1;
    });
    var acc = 0, miss = 0, exc = 0, lateN = 0, best = 0, cur = 0;
    chrono.forEach(function (x) {
      if (x.status === "accounted") { acc++; cur++; if (cur > best) best = cur; }
      else { cur = 0; if (x.status === "missing") miss++; else if (x.status === "excused") exc++; else if (x.status === "late") lateN++; }
    });
    var pct = Math.round((acc / chrono.length) * 100);
    // 341s go at the top of the export: discrepancies (bad) then excellence (good)
    var discs = [], excs = [];
    try {
      var fr = await sb.from("form341").select("*").eq("airman_id", a.id).order("incident_date", { ascending: false });
      (fr.data || []).forEach(function (x) { (x.kind === "excellence" ? excs : discs).push(x); });
    } catch (e) { /* table may not exist yet */ }
    var f341Row = function (cls, x) {
      return '<tr class="' + cls + '"><td>' + esc(x.incident_date ? fmtDate(x.incident_date) : "—") + "</td><td>" +
        esc(x.incident_time || "—") + "</td><td>" + esc(x.place || "—") + "</td><td>" +
        esc(x.description || "") + "</td><td>" + esc(x.reported_by || "") + "</td></tr>";
    };
    var f341Html = "";
    if (discs.length || excs.length) {
      f341Html = "<h2>📋 Form 341s (" + (discs.length + excs.length) + ")</h2>";
      if (discs.length) f341Html += "<h3>🔴 Discrepancies (" + discs.length + ")</h3>" +
        '<table><tr><th>Date</th><th>Time</th><th>Place</th><th>Description</th><th>Reported by</th></tr>' +
        discs.map(function (x) { return f341Row("miss", x); }).join("") + "</table>";
      if (excs.length) f341Html += "<h3>🟢 Excellence (" + excs.length + ")</h3>" +
        '<table><tr><th>Date</th><th>Time</th><th>Place</th><th>Description</th><th>Reported by</th></tr>' +
        excs.map(function (x) { return f341Row("good", x); }).join("") + "</table>";
    }
    var body = chrono.map(function (x) {
      var sess = (x.session_id && labels[x.session_id] && labels[x.session_id] !== true) ? labels[x.session_id] : (MODES[x.mode] || x.mode);
      var when = x.marked_at ? fmtDate(x.marked_at.slice(0, 10)) + " " + fmtTime(x.marked_at) : "—";
      return '<tr class="' + (x.status === "missing" ? "miss" : "") + '"><td>' + esc(fmtDate(x.accountability_date)) + "</td><td>" +
        esc(sess) + "</td><td>" + esc(when) + "</td><td>" + esc(STATUS_LABEL[x.status] || x.status) + "</td><td>" +
        esc(x.note || "") + "</td></tr>";
    }).join("");
    $("print-doc").innerHTML =
      "<h1>📊 " + esc(a.name) + " — accountability record</h1>" +
      "<p>315th TRS · Delta Flight · Building " + esc(a.building) + " · Room " + esc(a.room) +
      " · Exported by " + esc(me.display_name) + " on " + esc(fmtDate(today)) + "</p>" +
      "<p><b>" + chrono.length + " sessions (all time)</b> · " + acc + " accounted (" + pct + "%) · " +
      miss + " absent · " + exc + " excused" + (lateN ? " · " + lateN + " late" : "") +
      " · longest accounted streak: " + best + " · 341s: " + (discs.length + excs.length) + " (" + discs.length + " discrepancy, " + excs.length + " excellence)</p>" +
      f341Html +
      "<h2>📅 Accountability history</h2>" +
      '<table><tr><th>Date</th><th>Session</th><th>Marked at</th><th>Status</th><th>Note</th></tr>' + body + "</table>";
    setTimeout(function () { window.print(); }, 60);
  }

  // ---------- settings ----------
  // change-password from the top-right user menu — available to every role
  // (green/yellow ropes have no Admin tab, so this is their way in)
  // Passwords live in Supabase Auth now: we re-authenticate with the current
  // password, then update it server-side. Nothing password-related is stored
  // in any table.
  // ---------- change-your-own-password modal (top-right menu, all roles) ----------
  function openPwSelfModal() {
    if (!me) return;
    $("pw-who").textContent = me.display_name;
    $("pw-cur").value = ""; $("pw-new1").value = ""; $("pw-new2").value = "";
    $("pw-self-error").classList.add("hidden");
    trapOpen("pw-self-modal");
  }
  // ---------- forced password set after a temp-password login ----------
  // No cancel, no backdrop/Escape/back-button escape: the only way out is
  // setting a real password. After success we clear the server flag, enter
  // the app, and then offer the add-to-home-screen prompt.
  var pwForced = false;
  function openPwForcedModal() {
    if (!me) return;
    pwForced = true;
    $("pw-self-title").textContent = "Set your new password";
    $("pw-forced-note").classList.remove("hidden");
    $("pw-who").textContent = me.display_name;
    $("pw-cur").value = ""; $("pw-new1").value = ""; $("pw-new2").value = "";
    $("pw-self-error").classList.add("hidden");
    $("pw-self-cancel").classList.add("hidden");
    $("pw-self-modal").setAttribute("data-forced", "1");
    trapOpen("pw-self-modal");
  }
  function closePwForcedModal() {
    pwForced = false;
    $("pw-self-title").textContent = "Change password";
    $("pw-forced-note").classList.add("hidden");
    $("pw-self-cancel").classList.remove("hidden");
    $("pw-self-modal").removeAttribute("data-forced");
    trapClose("pw-self-modal");
  }
  async function doPwSelfSave() {
    var err = $("pw-self-error");
    err.classList.add("hidden");
    var cur = $("pw-cur").value, p1 = $("pw-new1").value, p2 = $("pw-new2").value;
    var pwErr = pwStrong(p1); if (pwErr) { err.textContent = pwErr; err.classList.remove("hidden"); return; }
    if (p1 !== p2) { err.textContent = "New passwords don't match."; err.classList.remove("hidden"); return; }
    $("pw-self-save").disabled = true;
    try {
      var re = await sb.auth.signInWithPassword({ email: me.id + "@delta.local", password: cur });
      if (re.error) { err.textContent = "Current password is wrong."; err.classList.remove("hidden"); return; }
      var u = await sb.auth.updateUser({ password: p1 });
      if (u.error) { err.textContent = "Save failed."; err.classList.remove("hidden"); return; }
      await audit("password_change", null, null, null, null, "changed own password");
      if (pwForced) {
        // temp-password login: clear the server flag, then enter the app
        try { await sb.rpc("clear_must_change_password"); } catch (e) {}
        closePwForcedModal();
        enterApp(me);
      } else {
        trapClose("pw-self-modal");
      }
      toast("Password updated");
      maybeA2HS();
    } finally {
      $("pw-self-save").disabled = false;
    }
  }
  // ---------- add to home screen (phones only, asked once) ----------
  // Android Chrome can install the site as an app via beforeinstallprompt.
  // iPhones can't be installed by a website at all (Apple's rule), so iPhone
  // users get the 3-tap instructions instead.
  var a2hsPromptEvent = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    a2hsPromptEvent = e;
  });
  function isPhone() {
    var ua = navigator.userAgent || "";
    if (/android|iphone|ipad|ipod/i.test(ua)) return true;
    try {
      return navigator.maxTouchPoints > 0 && Math.min(screen.width, screen.height) < 820;
    } catch (e) { return false; }
  }
  function maybeA2HS(force) {
    try {
      if (!isPhone()) return;
      if (!force && localStorage.getItem("atk-a2hs-asked")) return;
      if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return;
      localStorage.setItem("atk-a2hs-asked", "1");
      var ios = /iphone|ipad|ipod/i.test(navigator.userAgent || "");
      $("a2hs-ios").classList.toggle("hidden", !ios);
      $("a2hs-yes").style.display = ios ? "none" : "";
      trapOpen("a2hs-modal");
    } catch (e) {}
  }
  async function a2hsAccept() {
    trapClose("a2hs-modal");
    try {
      if (a2hsPromptEvent) {
        a2hsPromptEvent.prompt();
        await a2hsPromptEvent.userChoice;
        a2hsPromptEvent = null;
      } else {
        toast("Use your browser menu → Add to Home screen");
      }
    } catch (e) {}
  }
  async function changePassword() {
    var cur = $("set-cur").value, p1 = $("set-new1").value, p2 = $("set-new2").value;
    var err = $("set-error"); err.classList.add("hidden");
    var pwErr = pwStrong(p1); if (pwErr) { err.textContent = pwErr; err.classList.remove("hidden"); return; }
    if (p1 !== p2) { err.textContent = "New passwords don't match."; err.classList.remove("hidden"); return; }
    $("set-save").disabled = true;
    try {
      var re = await sb.auth.signInWithPassword({ email: me.id + "@delta.local", password: cur });
      if (re.error) { err.textContent = "Current password is wrong."; err.classList.remove("hidden"); return; }
      var u = await sb.auth.updateUser({ password: p1 });
      if (u.error) { err.textContent = "Save failed."; err.classList.remove("hidden"); return; }
      $("set-cur").value = $("set-new1").value = $("set-new2").value = "";
      await audit("password_change", null, null, null, null, "changed own password");
      toast("Password updated");
      maybeA2HS();
    } finally {
      $("set-save").disabled = false;
    }
  }
  // calls the admin-user edge function (service key): creating/resetting logins
  // is an admin-only server operation, never a client-side table write.
  async function callAdminUser(payload) {
    var sess = await sb.auth.getSession();
    var tok = sess.data.session && sess.data.session.access_token;
    if (!tok) { toast("Sign in again."); return { ok: false, error: "no session" }; }
    var r = await fetch(cfg.SUPABASE_URL + "/functions/v1/admin-user", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok },
      body: JSON.stringify(payload),
    });
    var j = await r.json().catch(function () { return { ok: false, error: "bad response" }; });
    return j;
  }

  // ---------- admin: leaders ----------
  function roleTag(l) {
    var r = l.role || "leader";
    var cls = r === "owner" ? "admin" : r === "mtl" ? "mtl" : "";
    var mark = r === "owner" ? " ★" : r === "mtl" ? " ◆" : "";
    return '<span class="tag ' + cls + '">' + esc(ROLE_LABEL[r] || r) + mark + "</span> ";
  }
  function findLeader(id) {
    var found = null;
    (window._leadersAll || []).forEach(function (x) { if (String(x.id) === String(id)) found = x; });
    return found;
  }
  function ropeRank(l) {
    var i = ROPE_ORDER.indexOf(l.rope || "");
    return i === -1 ? ROPE_ORDER.length : i;
  }
  // red ropes see the Admin tab but only the Leaders section — roster,
  // locations, mail, edit log, and settings stay owner/MTL-only
  function applyAdminVisibility() {
    var red = canSeeAdmin() && !canAdmin();
    ["admin-sec-roster", "admin-sec-locs", "admin-sec-mail", "admin-sec-log", "admin-sec-settings"].forEach(function (id) {
      var el = $(id); if (el) el.classList.toggle("hidden", red);
    });
    var alb = $("add-leader-box"); if (alb) alb.classList.toggle("hidden", red);
  }
  function renderAdminLeaders() {
    // sort: owner, MTL, then leaders by rope (red, yellow, green, ojit, unassigned), then name
    var all = (window._leadersAll || []).slice().sort(function (a, b) {
      return (roleWeight(a) - roleWeight(b)) || (ropeRank(a) - ropeRank(b)) || a.display_name.localeCompare(b.display_name);
    });
    $("admin-leader-count").textContent = "(" + all.filter(function (l) { return l.active; }).length + " active)";
    var html = "";
    all.forEach(function (l) {
      var lrole = l.role || "leader";
      var isSelf = me && l.id === me.id;
      var tag = (lrole === "owner" || lrole === "mtl") ? " " + roleTag(l) : "";
      var acts = "";
      var redView = !canAdmin(); // red-rope staff view: ropes only, never MTL/owner rows
      if (lrole === "leader") {
        // rope dropdown: red ropes can adjust ropes on fellow leaders via the
        // set_leader_rope RPC (backend enforces is_staff); MTL/owner have no ropes
        acts += '<select class="rope-sel" data-id="' + l.id + '" aria-label="Rope">' +
          ROPE_ORDER.map(function (o) {
            return '<option value="' + o + '"' + ((l.rope || "") === o ? " selected" : "") + ">" + ROPE_LABEL[o] + "</option>";
          }).join("") + "</select>";
      }
      if (canAdmin() && !isSelf && (lrole === "leader" || lrole === "mtl")) {
        if (l.active)
          acts += '<button class="btn small" data-act="reset" data-id="' + l.id + '">Reset PW</button>';
      }
      if (canAdmin() && !isSelf && lrole === "leader") {
        acts += '<button class="btn small" data-act="edit" data-id="' + l.id + '">Edit</button>';
        if (l.active) {
          acts += '<button class="btn small" data-act="deact" data-id="' + l.id + '">Disable</button>';
        } else {
          acts += '<button class="btn small" data-act="react" data-id="' + l.id + '">Enable</button>';
        }
      }
      // Remove: owner/MTL only, never self, never an owner. MTL rows get it too —
      // the edge function enforces the hierarchy (MTL can't touch owners).
      if (canAdmin() && !isSelf && lrole !== "owner" && l.active) {
        acts += '<button class="btn small danger" data-act="remove" data-id="' + l.id + '">Remove</button>';
      }
      var isMtlRow = (lrole === "mtl" || lrole === "owner");
      var card = '<div class="lrow stack' + (l.active ? "" : " leader-off") + (isMtlRow ? " leader-mtl" : "") + '"' + ropeRowStyle(l) + '>' +
        '<div class="name-user">' +
        '<div class="al-name" data-lname="' + l.id + '"><b>' + esc(l.display_name) + "</b>" + tag +
        (l.active ? "" : ' <span class="tag">disabled</span>') + "</div>" +
        '<div class="uname-row"><span class="tiny" style="color:' + (isMtlRow ? "#f5c04a" : "#000") + ';font-weight:700">username:</span> ' +
        '<input class="uname-box' + (isMtlRow ? " uname-mtl" : "") + '" data-id="' + l.id + '" value="' + esc(l.username || "") + '" autocomplete="off" spellcheck="false"' + (redView ? " disabled" : "") + "></div>" +
        "</div>";
      if (acts) card += '<div class="admin-actions">' + acts + "</div>";
      card += "</div>";
      html += card;
    });
    $("admin-leaders").innerHTML = html || '<p class="muted">No leaders.</p>';
    var btns = $("admin-leaders").querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener("click", function () { adminLeaderAction(b.getAttribute("data-act"), b.getAttribute("data-id")); });
      })(btns[i]);
    }
    var rsel = $("admin-leaders").querySelectorAll("select.rope-sel");
    for (var k = 0; k < rsel.length; k++) {
      (function (s) {
        s.addEventListener("change", function () { setLeaderRope(s.getAttribute("data-id"), s.value); });
      })(rsel[k]);
    }
    var ubox = $("admin-leaders").querySelectorAll("input.uname-box");
    for (var u = 0; u < ubox.length; u++) {
      (function (b) {
        b.addEventListener("change", function () { setLeaderUsername(b.getAttribute("data-id"), b.value); });
      })(ubox[u]);
    }
  }
  // ---------- add new leader box ----------
  var nlPickedAirman = null; // airman id if picked from the roster dropdown
  function nlAutoUsername(name) {
    var base = (name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return base || "";
  }
  function initAddLeaderBox() {
    if ($("nl-add").dataset.wired) return;
    $("nl-add").dataset.wired = "1";
    // red ropes can't create MTLs
    var roleSel = $("nl-role");
    if (isRedRope() && !isMTL() && !isOwner()) {
      var mtlOpt = roleSel.querySelector('option[value="mtl"]');
      if (mtlOpt) mtlOpt.remove();
    }
    var nameInp = $("nl-name"), resBox = $("nl-name-results"), userInp = $("nl-username");
    nameInp.addEventListener("input", function () {
      var q = nameInp.value.trim().toLowerCase();
      nlPickedAirman = null;
      if (!userInp.dataset.touched) userInp.value = nlAutoUsername(nameInp.value);
      if (q.length < 2) { resBox.classList.add("hidden"); resBox.innerHTML = ""; return; }
      var matches = airmen.filter(function (a) {
        return (a.name || "").toLowerCase().indexOf(q) >= 0;
      }).slice(0, 8);
      if (!matches.length) { resBox.classList.add("hidden"); resBox.innerHTML = ""; return; }
      resBox.innerHTML = matches.map(function (a) {
        return '<div class="combo-item" data-id="' + a.id + '">' + esc(a.name) +
          (a.flight ? ' <span class="muted tiny">' + esc(a.flight) + "</span>" : "") + "</div>";
      }).join("");
      resBox.classList.remove("hidden");
      resBox.querySelectorAll(".combo-item").forEach(function (el) {
        el.addEventListener("mousedown", function (e) {
          e.preventDefault();
          var a = null;
          for (var i = 0; i < airmen.length; i++) if (airmen[i].id === el.getAttribute("data-id")) a = airmen[i];
          if (!a) return;
          nlPickedAirman = a.id;
          nameInp.value = a.name;
          if (!userInp.dataset.touched) userInp.value = nlAutoUsername(a.name);
          resBox.classList.add("hidden");
        });
      });
    });
    nameInp.addEventListener("blur", function () {
      setTimeout(function () { resBox.classList.add("hidden"); }, 150);
    });
    userInp.addEventListener("input", function () { userInp.dataset.touched = "1"; });
    $("nl-add").addEventListener("click", nlAddLeader);
  }
  async function nlAddLeader() {
    var errEl = $("nl-error");
    errEl.classList.add("hidden");
    var role = $("nl-role").value;
    var name = $("nl-name").value.trim();
    var username = $("nl-username").value.trim().toLowerCase();
    if (!name) { errEl.textContent = "Type a name first."; errEl.classList.remove("hidden"); return; }
    if (!username) username = nlAutoUsername(name);
    if (!/^[a-z0-9_]+$/.test(username)) { errEl.textContent = "Username: letters, numbers, underscores only."; errEl.classList.remove("hidden"); return; }
    var j;
    if (role === "mtl") {
      j = await callAdminUser({ action: "create_mtl", display_name: name, username: username, use_temp_password: true });
    } else {
      j = await callAdminUser({ action: "create", display_name: name, rope: role, username: username, use_temp_password: true });
    }
    if (!j.ok) { errEl.textContent = "Add failed: " + (j.error || "name may be taken"); errEl.classList.remove("hidden"); return; }
    // if picked from the roster, flag them as a leader on the roster
    if (nlPickedAirman) {
      await sb.from("airmen").update({ is_leader: true }).eq("id", nlPickedAirman);
    } else {
      await addLeaderToRoster(name);
      // flag the newly added roster entry
      var na = airmen.filter(function (a) { return (a.name || "").toLowerCase() === name.toLowerCase(); })[0];
      if (na) await sb.from("airmen").update({ is_leader: true }).eq("id", na.id);
    }
    await audit("leader_add", null, null, null, null, name + " (" + role + ", via add box)");
    await loadAirmen(); await loadLeaders();
    renderAdminLeaders(); renderAdminRoster();
    $("nl-name").value = ""; $("nl-username").value = ""; $("nl-username").dataset.touched = "";
    nlPickedAirman = null;
    toast(name + " added — temp password set");
  }
  async function setLeaderUsername(id, username) {
    username = (username || "").trim().toLowerCase();
    var l = findLeader(id);
    if (!username) { toast("Username can't be empty", true); await loadLeaders(); renderAdminLeaders(); return; }
    if (!/^[a-z0-9_]+$/.test(username)) { toast("Username: letters, numbers, underscores only", true); await loadLeaders(); renderAdminLeaders(); return; }
    if (l && l.username === username) return; // unchanged
    askConfirm("Change username",
      "Change " + (l ? l.display_name : "this leader") + "'s username to \"" + username + "\"? They'll sign in with the new name from now on.",
      "Change", async function () {
        var r = await sb.from("leaders").update({ username: username }).eq("id", id).select("id");
        if (r.error || !r.data || !r.data.length) {
          toast("Save failed: username may be taken", true);
          await loadLeaders(); renderAdminLeaders();
          return;
        }
        await audit("leader_username", null, null, null, null, username);
        await loadLeaders(); renderAdminLeaders();
        toast("Username updated");
      });
  }
  // password reset modal (admin): one tap -> temp password, no custom passwords.
  // (top-level on purpose — adminLeaderAction calls this from outside wireStatic)
  var pwResetTargetId = null, pwResetTargetName = "";
  function openPwResetModal(id, name) {
    pwResetTargetId = id; pwResetTargetName = name;
    $("pw-reset-title").textContent = "Reset password — " + name;
    $("pw-reset-sub").textContent = "Reset " + name + "'s password to the temp password? They'll sign in with it, then set their own.";
    $("pw-reset-error").classList.add("hidden");
    trapOpen("pw-reset-modal");
  }
  async function doPwResetSave() {
    var err = $("pw-reset-error");
    err.classList.add("hidden");
    $("pw-reset-save").disabled = true;
    try {
      var jd = await callAdminUser({ action: "reset_to_temp", leader_id: pwResetTargetId });
      if (!jd.ok) { err.textContent = "Reset failed: " + (jd.error || ""); err.classList.remove("hidden"); return; }
      trapClose("pw-reset-modal");
      var nm = pwResetTargetName;
      pwResetTargetId = null;
      showInfo("Password reset", nm + "'s password reset to temp. They'll sign in with the temp password, then set their own.");
    } finally {
      $("pw-reset-save").disabled = false;
    }
  }
  async function adminLeaderAction(act, id) {
    var l = findLeader(id);
    if (!l) return;
    if (act === "edit") { openLeaderModal(id); return; }
    if (act === "reset") { openPwResetModal(id, l.display_name); return; }
    if (act === "deact") {
      askConfirm("Disable leader",
        "Disable " + l.display_name + "?\nThey stay on the roster but won't be able to sign in.",
        "Disable", async function () {
          var r3 = await sb.from("leaders").update({ active: false }).eq("id", id);
          if (r3.error) { toast("Disable failed", true); return; }
          await audit("leader_disable", null, null, null, null, l.display_name);
          toast(l.display_name + " disabled");
          await loadLeaders(); renderAdminLeaders();
        });
      return;
    } else if (act === "react") {
      var r4 = await sb.from("leaders").update({ active: true }).eq("id", id);
      if (r4.error) { toast("Enable failed"); return; }
      await audit("leader_enable", null, null, null, null, l.display_name);
      toast(l.display_name + " enabled — old password still works");
    } else if (act === "remove") {
      var roleWord = (l.role === "mtl") ? "MTL" : "leader";
      askConfirm("Remove " + roleWord,
        "Remove " + l.display_name + " as " + (l.role === "mtl" ? "an MTL" : "a leader") + "?\nTheir airman roster entry stays. Their login is deleted too. This cannot be undone.",
        "Remove", async function () {
          var jr2 = await callAdminUser({ action: "remove", leader_id: id });
          if (!jr2.ok) { toast("Remove failed: " + (jr2.error || ""), true); return; }
          toast(l.display_name + " removed");
          await loadLeaders(); renderAdminLeaders();
        });
      return;
    }
    await loadLeaders(); renderAdminLeaders();
  }
  // leader edit modal — name, flight, building, room (replaces the old inline rename)
  var leaderModalId = null;
  function openLeaderModal(id) {
    var l = findLeader(id);
    if (!l) return;
    leaderModalId = id;
    $("lm-title").textContent = "Edit — " + l.display_name;
    $("lm-name").value = l.display_name || "";
    $("lm-username").value = l.username || "";
    $("lm-flight").innerHTML = '<option value="">—</option>' +
      FLIGHTS.map(function (f) { return '<option value="' + f + '"' + (l.flight === f ? " selected" : "") + ">" + flightIcon(f) + " " + f + "</option>"; }).join("");
    $("lm-phase").innerHTML = '<option value="">—</option>' +
      PHASES.map(function (p) { return '<option value="' + p + '"' + (l.phase === p ? " selected" : "") + ">" + phaseLabel(p) + "</option>"; }).join("");
    $("lm-building").value = l.building || "";
    $("lm-room").value = l.room || "";
    $("lm-error").classList.add("hidden");
    trapOpen("leader-modal");
    setTimeout(function () { $("lm-name").focus(); $("lm-name").select(); }, 60);
  }
  async function saveLeaderModal() {
    var err = $("lm-error");
    err.classList.add("hidden");
    var l = findLeader(leaderModalId);
    if (!l) { $("leader-modal").classList.add("hidden"); return; }
    var name = $("lm-name").value.trim();
    if (!name) { err.textContent = "Name can't be empty."; err.classList.remove("hidden"); return; }
    var username = $("lm-username").value.trim().toLowerCase();
    if (!username) { err.textContent = "Username can't be empty."; err.classList.remove("hidden"); return; }
    if (!/^[a-z0-9_]+$/.test(username)) { err.textContent = "Username: letters, numbers, underscores only."; err.classList.remove("hidden"); return; }
    var fields = {
      display_name: name,
      username: username,
      flight: $("lm-flight").value || null,
      phase: $("lm-phase").value || null,
      building: $("lm-building").value.trim() || null,
      room: $("lm-room").value.trim() || null
    };
    var r = await sb.from("leaders").update(fields).eq("id", leaderModalId).select("id");
    if (r.error || !r.data || !r.data.length) {
      err.textContent = "Save failed: " + (r && r.error && r.error.message ? r.error.message : "name may be taken");
      err.classList.remove("hidden");
      return;
    }
    await audit("leader_edit", null, null, null, null, l.display_name + " → " + name);
    $("leader-modal").classList.add("hidden");
    await loadLeaders(); renderAdminLeaders(); renderALHierarchy(); renderSchedule();
    toast("Saved");
  }
  // leaders are airmen too: adding a leader also puts them on the accountability roster.
  // (MTL/owner accounts are never added — callers only pass role='leader' names.)
  async function addLeaderToRoster(name) {
    var clean = (name || "").trim();
    if (!clean) return false;
    var exists = airmen.some(function (a) { return (a.name || "").trim().toLowerCase() === clean.toLowerCase(); });
    if (exists) return false;
    var r = await sb.from("airmen").insert({ building: "Unassigned", room: "", name: clean, flight: null, active: true });
    if (r.error) return false;
    await loadAirmen();
    return true;
  }
  async function syncLeadersToRoster() {
    var added = 0;
    var list = (window._leadersAll || []).filter(function (l) {
      var r = l.role || "leader";
      return l.active && r === "leader";
    });
    for (var i = 0; i < list.length; i++) {
      if (await addLeaderToRoster(list[i].display_name)) added++;
    }
    await loadAirmen(); renderAdminRoster(); renderAccount();
    toast(added ? added + " leader(s) added to roster" : "Every leader is already on the roster");
  }


  // ---------- invite a future AL (share button on AL tab) ----------
  var _inviteCreated = {}; // display_name -> true (avoid double-create per session)
  // ---------- Export AL (color-coded PDF / Excel) ----------
  function alExportRows() {
    var order = ["red", "yellow", "green", "ojit"];
    var rows = [];
    order.forEach(function (r) {
      alLeaders().filter(function (l) { return (l.rope || "") === r; })
        .sort(function (a, b) { return a.display_name.localeCompare(b.display_name); })
        .forEach(function (l) {
          rows.push({
            rope: r,
            name: l.display_name,
            ropeLabel: ROPE_LABEL[r].replace(/^[^\s]+\s/, ""),
            position: l.al_position || "",
            flight: l.flight || "",
            building: l.building || "",
            room: l.room || "",
          });
        });
    });
    return rows;
  }
  function openALExport() {
    var rows = alExportRows();
    if (!rows.length) { toast("No leaders to export"); return; }
    alExportRowsCache = rows;
    trapOpen("al-export-modal");
  }
  var alExportRowsCache = [];
  function exportALPdf(rows) {
    var body = rows.map(function (x) {
      return '<tr class="al-' + x.rope + '"><td>' + esc(x.ropeLabel) + "</td><td>" + esc(x.name) + "</td><td>" +
        esc(x.position) + "</td><td>" + esc(x.flight) + "</td><td>" + esc(x.building) + "</td><td>" + esc(x.room) + "</td></tr>";
    }).join("");
    $("print-doc").innerHTML =
      "<h1>🎖️ Airman Leaders — " + esc(fmtDate(today)) + "</h1>" +
      "<p>315th TRS · Exported by " + esc(me.display_name) + "</p>" +
      '<table><tr><th>Rope</th><th>Name</th><th>Duty position</th><th>Flight</th><th>Bldg</th><th>Room</th></tr>' +
      body + "</table>";
    setTimeout(function () { window.print(); }, 60);
  }
  function exportALExcel(rows) {
    if (!xlsxReady()) { toast("Excel library not loaded"); return; }
    var headers = ["Rope", "Name", "Duty position", "Flight", "Building", "Room"];
    var data = rows.map(function (x) { return [x.ropeLabel, x.name, x.position, x.flight, x.building, x.room]; });
    var wb = XLSX.utils.book_new();
    var ws = XLSX.utils.aoa_to_sheet([headers].concat(data));
    var fills = { red: "FCA5A5", yellow: "FDE68A", green: "BBF7D0", ojit: "FED7AA" };
    var range = XLSX.utils.decode_range(ws["!ref"]);
    for (var r = 1; r <= range.e.r; r++) {
      var fill = fills[rows[r - 1].rope];
      if (!fill) continue;
      for (var c = 0; c <= range.e.c; c++) {
        var cell = ws[XLSX.utils.encode_cell({ r: r, c: c })];
        if (cell) { cell.s = { fill: { fgColor: { rgb: fill } } }; }
      }
    }
    ws["!cols"] = [{ wch: 14 }, { wch: 24 }, { wch: 30 }, { wch: 10 }, { wch: 10 }, { wch: 8 }];
    XLSX.utils.book_append_sheet(wb, ws, "AL");
    XLSX.writeFile(wb, "al-hierarchy-" + today + ".xlsx");
    toast("Excel downloaded");
  }
  function closeInvite() { trapClose("invite-modal"); }
  // invite link = this app's own address (works wherever it's deployed)
  function inviteUrlLive() {
    try { return location.origin + location.pathname; }
    catch (e) { return "https://315th.netlify.app/"; }
  }
  function inviteText() {
    return "This is the 315 Accountability Tracker website: " + inviteUrlLive() + "\n\n" +
      "Request a red rope or MTL to give you access to it.";
  }
  function openInvite() {
    $("invite-error").classList.add("hidden");
    trapOpen("invite-modal");
    var box = $("invite-qr");
    box.innerHTML = "";
    try {
      new QRCode(box, { text: inviteUrlLive(), width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
    } catch (e) {
      $("invite-error").textContent = "QR failed to render.";
      $("invite-error").classList.remove("hidden");
    }
  }
  async function inviteByText() {
    var text = inviteText();
    var done = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        done = true;
      }
    } catch (e) {}
    if (!done) {
      var ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { done = document.execCommand("copy"); } catch (e) {}
      document.body.removeChild(ta);
    }
    if (done) { toast("Invite text copied — paste it anywhere"); closeInvite(); }
    else { $("invite-error").textContent = "Copy failed."; $("invite-error").classList.remove("hidden"); }
  }

  // ---------- admin: roster ----------
  function renderAdminRoster() {
    var all = airmen; // active only (loadAirmen filters); show count
    $("admin-roster-count").textContent = "(" + all.length + " active)";
    var html = "";
    all.forEach(function (a) {
      var fsel = '<select class="flight-sel" data-id="' + a.id + '" aria-label="Flight">' +
        '<option value="">—</option>' +
        FLIGHTS.map(function (f) { return '<option value="' + f + '"' + (a.flight === f ? " selected" : "") + ">" + f + "</option>"; }).join("") +
        "</select>";
      var where = (a.building && a.building !== "Unassigned") ? esc(a.building) + (a.room ? "-" + esc(a.room) : "") : "Unassigned";
      html += '<div class="lrow"><span class="grow"><b>' + esc(a.name) + "</b>" +
        (a.is_leader ? ' <span class="tag">🎖️ leader</span>' : "") +
        (a.removal_pending ? ' <span class="tag" style="background:#facc15;color:#000">pending</span>' : "") + "<br/>" +
        '<span class="muted tiny">' + esc(a.flight || "No flight") + " · " + where + "</span></span>" +
        fsel +
        '<button class="btn small" data-act="stats" data-id="' + a.id + '">📊</button>' +
        '<button class="btn small" data-act="edit" data-id="' + a.id + '">Edit</button>' +
        '<button class="btn small" data-act="del" data-id="' + a.id + '">Remove</button></div>';
    });
    $("admin-roster").innerHTML = html || '<p class="muted">Roster is empty.</p>';
    var btns = $("admin-roster").querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener("click", function () { rosterAction(b.getAttribute("data-act"), b.getAttribute("data-id")); });
      })(btns[i]);
    }
    var sels = $("admin-roster").querySelectorAll("select.flight-sel");
    for (var j = 0; j < sels.length; j++) {
      (function (s) {
        s.addEventListener("change", function () { setAirmanFlight(s.getAttribute("data-id"), s.value || null); });
      })(sels[j]);
    }
  }
  async function setAirmanFlight(id, flight) {
    var a = null;
    airmen.forEach(function (x) { if (x.id === id) a = x; });
    var r = await sb.from("airmen").update({ flight: flight }).eq("id", id);
    if (r.error) {
      toast(r.error.message.indexOf("flight") !== -1 ? "Run the migration SQL first" : "Save failed");
      renderAdminRoster(); return;
    }
    if (a) a.flight = flight;
    await audit("roster_flight", id, a ? a.name : null, null, null, "flight → " + (flight || "unassigned"));
    renderRoster();
  }
  async function rosterAction(act, id) {
    var a = null;
    airmen.forEach(function (x) { if (x.id === id) a = x; });
    if (!a) return;
    if (act === "del") {
      if (!confirm("Remove " + a.name + " from the roster? (History is kept.)")) return;
      await sb.from("airmen").update({ active: false }).eq("id", id);
      await audit("roster_remove", id, a.name, null, null, null);
      await loadAirmen(); renderAdminRoster(); renderAccount();
    } else if (act === "edit") {
      openAirmanModal(a);
    } else if (act === "stats") {
      openStats(a);
    }
  }
  // airman edit modal — name, flight, building, room, rope (rope creates their leader account)
  var airmanModalId = null;
  function openAirmanModal(a) {
    airmanModalId = a.id;
    $("am-title").textContent = "Edit — " + a.name;
    $("am-name").value = a.name || "";
    $("am-flight").innerHTML = '<option value="">—</option>' +
      FLIGHTS.map(function (f) { return '<option value="' + f + '"' + (a.flight === f ? " selected" : "") + ">" + flightIcon(f) + " " + f + "</option>"; }).join("");
    $("am-building").value = a.building || "";
    $("am-room").value = a.room || "";
    // pre-select their rope if they're already a leader
    var curRope = "";
    (window._leadersAll || []).forEach(function (l) {
      if ((l.display_name || "").trim().toLowerCase() === (a.name || "").trim().toLowerCase()) curRope = l.rope || "";
    });
    $("am-rope").innerHTML = '<option value="">—</option>' +
      ["red", "yellow", "green", "ojit"].map(function (o) {
        return '<option value="' + o + '"' + (curRope === o ? " selected" : "") + ">" + ROPE_LABEL[o] + "</option>";
      }).join("");
    $("am-phase").innerHTML = '<option value="">—</option>' +
      PHASES.map(function (p) { return '<option value="' + p + '"' + (a.phase === p ? " selected" : "") + ">" + phaseLabel(p) + "</option>"; }).join("");
    // grad date field (hidden when toggle is off)
    var gw = $("am-graddate-wrap"); if (gw) gw.style.display = GRAD_ON ? "" : "none";
    $("am-graddate").value = a.grad_date || "";
    $("am-error").classList.add("hidden");
    trapOpen("airman-modal");
    setTimeout(function () { $("am-name").focus(); $("am-name").select(); }, 60);
  }
  async function saveAirmanModal() {
    var err = $("am-error");
    err.classList.add("hidden");
    var a = null;
    airmen.forEach(function (x) { if (x.id === airmanModalId) a = x; });
    if (!a) { $("airman-modal").classList.add("hidden"); return; }
    var name = $("am-name").value.trim();
    if (!name) { err.textContent = "Name can't be empty."; err.classList.remove("hidden"); return; }
    var flight = $("am-flight").value || null;
    var bldg = $("am-building").value.trim();
    var room = $("am-room").value.trim();
    var phase = $("am-phase").value || null;
    var gdate = $("am-graddate").value || null;
    var fields = { name: name, flight: flight, building: bldg, room: room, phase: phase, grad_date: gdate };
    var r = await sb.from("airmen").update(fields).eq("id", a.id);
    var phaseSkipped = false;
    if (r.error && /column "phase"/i.test(r.error.message || "")) {
      delete fields.phase; delete fields.grad_date; // pre-v34 database — save the rest anyway
      r = await sb.from("airmen").update(fields).eq("id", a.id);
      phaseSkipped = !r.error;
    }
    if (r.error) { err.textContent = "Save failed: " + (r.error.message || ""); err.classList.remove("hidden"); return; }
    await audit("roster_edit", a.id, name, null, null, bldg + "-" + room + " " + name + (flight ? " · " + flight : "") + (phase ? " · " + phaseLabel(phase) : ""));
    $("airman-modal").classList.add("hidden");
    await loadAirmen(); renderAdminRoster(); renderAccount();
    var rope = $("am-rope").value || "";
    if (rope) {
      await promoteToLeader(name, rope, flight, bldg, room, phase); // creates their leader account
    } else {
      toast(phaseSkipped ? "Saved (phase needs the migration SQL)" : "Saved");
    }
  }
  // give a roster airman a leader account (or update their rope) — used by the roster edit modal
  async function promoteToLeader(name, rope, flight, building, room, phase) {
    var existing = null;
    (window._leadersAll || []).forEach(function (l) {
      if ((l.display_name || "").trim().toLowerCase() === (name || "").trim().toLowerCase()) existing = l;
    });
    if (existing) {
      var rr = await sb.rpc("set_leader_rope", { p_leader_id: existing.id, p_rope: rope || null });
      if (rr.error) { toast("Rope update failed"); return; }
      var fields = { flight: flight || null, building: building || null, room: room || null, phase: phase || null };
      await sb.from("leaders").update(fields).eq("id", existing.id);
      await audit("leader_edit", null, null, null, null, name + " → rope " + rope);
      await loadLeaders(); renderAdminLeaders(); renderALHierarchy(); renderSchedule();
      toast(name + " is already a leader — rope updated");
      return;
    }
    var j = await callAdminUser({
      action: "create", display_name: name, rope: rope, use_temp_password: true,
      flight: flight || "", building: building || "", room: room || "", phase: phase || "",
    });
    if (!j.ok) { toast("Add failed: " + (j.error || "name may be taken")); return; }
    await audit("leader_add", null, null, null, null, name + " (" + rope + ", from roster)");
    await loadLeaders(); renderAdminLeaders(); renderALHierarchy(); renderSchedule();
    toast(name + " added as a leader — temp password set, they can change it in Settings");
  }
  async function rosterAdd() {
    var bldg = $("roster-bldg").value.trim(), room = $("roster-room").value.trim(), name = $("roster-name").value.trim();
    var flight = $("roster-flight").value || null;
    if (!bldg || !room || !name) { toast("Fill in building, room, and name", true); return; }
    // dedupe: the same name is never added twice
    var dupe = airmen.some(function (a) { return (a.name || "").trim().toLowerCase() === name.toLowerCase(); });
    if (dupe) { toast(name + " is already on the roster", true); return; }
    var row = { building: bldg, room: room, name: name, active: true };
    if (flight) row.flight = flight;
    var r = await sb.from("airmen").insert(row);
    if (r.error) { toast("Add failed", true); return; }
    // building select keeps its value for the next add
    $("roster-room").value = $("roster-name").value = ""; $("roster-flight").value = "";
    await audit("roster_add", null, name, null, null, bldg + "-" + room + (flight ? " · " + flight : ""));
    await loadAirmen(); renderAdminRoster(); renderAccount();
    toast("Added " + name);
  }
  // ---------- locations (Admin: manage GI party building list) ----------
  async function renderAdminLocations() {
    var r = await sb.from("locations").select("id,name,active").order("name");
    if (r.error) {
      $("admin-locations").innerHTML = '<p class="muted">⚠ Run the locations migration SQL first.</p>';
      $("admin-loc-count").textContent = "";
      return;
    }
    var rows = r.data || [];
    $("admin-loc-count").textContent = "(" + rows.filter(function (x) { return x.active; }).length + " active)";
    var html = "";
    rows.forEach(function (l) {
      html += '<div class="lrow"><span class="grow">' + esc(l.name) +
        (l.active ? "" : ' <span class="tag">disabled</span>') + "</span>" +
        (l.active
          ? '<button class="btn small" data-act="dis" data-id="' + l.id + '">Disable</button>'
          : '<button class="btn small" data-act="en" data-id="' + l.id + '">Enable</button>') +
        ' <button class="btn small" data-act="del" data-id="' + l.id + '">Remove</button></div>';
    });
    $("admin-locations").innerHTML = html || '<p class="muted">No locations yet.</p>';
    var btns = $("admin-locations").querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener("click", function () { locationAction(b.getAttribute("data-act"), b.getAttribute("data-id")); });
      })(btns[i]);
    }
  }
  async function locationAction(act, id) {
    var lr = await sb.from("locations").select("id,name").eq("id", id).maybeSingle();
    var lname = (lr.data && lr.data.name) || id;
    if (act === "en") {
      var re = await sb.from("locations").update({ active: true }).eq("id", id);
      if (re.error) { toast("Save failed"); return; }
      await audit("location_enable", null, null, null, null, lname);
    } else if (act === "dis" || act === "del") {
      var cnt = await sb.from("airmen").select("id", { count: "exact", head: true })
        .eq("building", lname).eq("active", true);
      var n = (cnt && cnt.count) || 0;
      var verb = act === "dis" ? "Disable" : "Remove";
      var msg = verb + " '" + lname + "'" + (act === "del" ? " permanently" : "") + "?\n" +
        n + " airman" + (n === 1 ? "" : "s") + " assigned here will become Unassigned.";
      if (!window.confirm(msg)) return;
      var u = await sb.from("airmen").update({ building: "Unassigned", room: "" })
        .eq("building", lname).eq("active", true);
      if (u.error) { toast("Unassign failed"); return; }
      if (act === "dis") {
        var d = await sb.from("locations").update({ active: false }).eq("id", id);
        if (d.error) { toast("Save failed"); return; }
        await audit("location_disable", null, null, null, null, lname + " (" + n + " unassigned)");
      } else {
        var del = await sb.from("locations").delete().eq("id", id);
        if (del.error) { toast("Remove failed"); return; }
        await audit("location_remove", null, null, null, null, lname + " (" + n + " unassigned)");
      }
    }
    await loadLocations(); renderAdminLocations(); renderAccount();
  }
  async function addLocation() {
    var name = $("loc-new").value.trim();
    if (!name) { toast("Type a location name first"); return; }
    var r = await sb.from("locations").insert({ name: name });
    if (r.error) { toast(r.error.code === "23505" ? "That location already exists" : "Add failed"); return; }
    $("loc-new").value = "";
    await audit("location_add", null, null, null, null, name);
    await loadLocations(); renderAdminLocations();
    toast("Added " + name);
  }
  // ---------- Excel exports (styled .xlsx via the xlsx-js-style CDN) ----------
  function xlsxReady() { return typeof XLSX !== "undefined" && XLSX.utils && XLSX.writeFile; }
  function excelWorkbook(sheetName, headers, rows, widths) {
    var wb = XLSX.utils.book_new();
    var ws = XLSX.utils.aoa_to_sheet([headers].concat(rows));
    var thin = { style: "thin", color: { rgb: "FFB0B0B0" } };
    var border = { top: thin, bottom: thin, left: thin, right: thin };
    var range = XLSX.utils.decode_range(ws["!ref"]);
    var c, r, addr;
    for (c = range.s.c; c <= range.e.c; c++) {
      addr = XLSX.utils.encode_cell({ r: 0, c: c });
      if (ws[addr]) ws[addr].s = {
        font: { bold: true, color: { rgb: "FFFFFFFF" }, sz: 12 },
        fill: { patternType: "solid", fgColor: { rgb: "FF0B1628" } },
        alignment: { vertical: "center" }, border: border,
      };
    }
    for (r = range.s.r + 1; r <= range.e.r; r++) {
      for (c = range.s.c; c <= range.e.c; c++) {
        addr = XLSX.utils.encode_cell({ r: r, c: c });
        if (!ws[addr]) continue;
        ws[addr].s = {
          border: border, alignment: { vertical: "center", wrapText: true },
          fill: (r % 2 === 0) ? { patternType: "solid", fgColor: { rgb: "FFF2F5FA" } } : undefined,
        };
      }
    }
    ws["!cols"] = widths || headers.map(function () { return { wch: 20 }; });
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    return wb;
  }
  function excelExport(filename, sheetName, headers, rows, widths) {
    if (!xlsxReady()) { toast("Excel library failed to load. Check connection."); return; }
    XLSX.writeFile(excelWorkbook(sheetName, headers, rows, widths), filename);
  }
  // same styled workbook, returned as a base64 string for email attachments
  function rosterExportExcel() {
    var headers = ["Name", "Flight"];
    var widths = [{ wch: 28 }, { wch: 12 }];
    if (HOUSING_ON) { headers.push("Building", "Room"); widths.push({ wch: 16 }, { wch: 10 }); }
    if (GRAD_ON) { headers.push("Grad Date"); widths.push({ wch: 14 }); }
    var rows = airmen.map(function (a) {
      var r = [a.name, a.flight || ""];
      if (HOUSING_ON) r.push(a.building || "", a.room || "");
      if (GRAD_ON) r.push(a.grad_date || "");
      return r;
    });
    if (!rows.length) { toast("Roster is empty"); return; }
    excelExport("roster-" + today + ".xlsx", "Roster", headers, rows, widths);
    toast("Roster exported (" + rows.length + ")");
  }
  // import accepts .xlsx/.xls/.csv — reads the first sheet, matches our export layout
  function rosterImportFile(e) {
    var f = e.target.files[0];
    if (!f) return;
    if (!xlsxReady()) { toast("Excel library failed to load. Check connection."); e.target.value = ""; return; }
    var rd = new FileReader();
    rd.onload = async function () {
      try {
        var wb = XLSX.read(rd.result, { type: "array" });
        var ws = wb.Sheets[wb.SheetNames[0]];
        var aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
        if (!aoa.length) { toast("Empty file"); e.target.value = ""; return; }
        // ---- smart column detection ----
        // 1. find a header row (a row containing "name" or other known headers)
        var HEADERS = {
          name: ["name", "airman", "trainee", "member"],
          flight: ["flight", "flt"],
          building: ["building", "bldg", "bld", "dorm"],
          room: ["room", "rm"],
          phase: ["phase", "ph"],
          grad_date: ["grad", "graduation", "grad date", "graduation date"],
        };
        var start = 0, colMap = {}; // field -> column index
        var scanRows = Math.min(aoa.length, 8);
        for (var hi = 0; hi < scanRows; hi++) {
          var heads = aoa[hi].map(function (h) { return String(h).trim().toLowerCase(); });
          var found = 0;
          Object.keys(HEADERS).forEach(function (field) {
            for (var c = 0; c < heads.length; c++) {
              if (colMap[field] !== undefined) break;
              var h = heads[c];
              if (HEADERS[field].some(function (kw) { return h === kw || h.indexOf(kw) === 0; })) {
                colMap[field] = c; found++;
                break;
              }
            }
          });
          if (heads.indexOf("name") !== -1 || found >= 2) { start = hi + 1; break; }
        }
        // 2. for unmapped columns, sample cell values and guess by content
        var FLIGHT_WORDS = { alpha: "Alpha", bravo: "Bravo", charlie: "Charlie", delta: "Delta" };
        var nCols = Math.max.apply(null, aoa.map(function (r) { return r.length; }));
        for (var c = 0; c < nCols; c++) {
          var alreadyMapped = Object.keys(colMap).some(function (k) { return colMap[k] === c; });
          if (alreadyMapped) continue;
          var vals = [];
          for (var r = start; r < Math.min(aoa.length, start + 20); r++) {
            var v = String(aoa[r][c] == null ? "" : aoa[r][c]).trim();
            if (v) vals.push(v);
          }
          if (!vals.length) continue;
          var low = vals.map(function (v) { return v.toLowerCase(); });
          // flight? (alpha/bravo/charlie/delta)
          if (!colMap.flight && low.every(function (v) { return FLIGHT_WORDS[v] || v === ""; })) {
            colMap.flight = c; continue;
          }
          // phase? (1/2/3 or "phase 1")
          if (!colMap.phase && low.every(function (v) { return /^(phase\s*)?[123]$/.test(v); })) {
            colMap.phase = c; continue;
          }
          // building? (3-digit numbers like 238/239)
          if (!colMap.building && low.every(function (v) { return /^\d{2,4}$/.test(v); }) && vals.length >= 2) {
            colMap.building = c; continue;
          }
          // name? (hasn't been mapped yet, values look like names: letters + spaces)
          if (!colMap.name && low.some(function (v) { return /[a-z]{2,}\s+[a-z]{2,}/.test(v); })) {
            colMap.name = c; continue;
          }
        }
        // 3. fallback: first column with name-like values is the name column
        if (colMap.name === undefined) {
          for (var c2 = 0; c2 < nCols; c2++) {
            var v0 = String((aoa[start] || [])[c2] || "").trim();
            if (v0 && /[a-zA-Z]/.test(v0)) { colMap.name = c2; break; }
          }
        }
        if (colMap.name === undefined) { toast("Couldn't find a name column", true); e.target.value = ""; return; }
        // dedupe by normalized name — the same person is never added twice
        var existingNames = {};
        airmen.forEach(function (a) { existingNames[(a.name || "").trim().toLowerCase()] = 1; });
        var toAdd = [], dupes = [];
        for (var j = start; j < aoa.length; j++) {
          var row = aoa[j];
          var cell = function (field) {
            return colMap[field] === undefined ? "" : String(row[colMap[field]] || "").trim();
          };
          var name = cell("name");
          if (!name) continue;
          var norm = name.toLowerCase();
          if (existingNames[norm]) { dupes.push(name); continue; }
          existingNames[norm] = 1; // also dedupe within the file itself
          var fltRaw = cell("flight").toLowerCase();
          var flt = FLIGHT_WORDS[fltRaw] || null;
          if (!flt && FLIGHTS.indexOf(cell("flight")) !== -1) flt = cell("flight");
          var bldg = cell("building");
          var room = cell("room");
          var phRaw = cell("phase").toLowerCase().replace("phase", "").trim();
          var phase = ["1", "2", "3"].indexOf(phRaw) !== -1 ? phRaw : null;
          // parse grad date: accepts YYYY-MM-DD, MM/DD/YYYY, MM-DD-YYYY
          var gRaw = cell("grad_date").trim();
          var gdate = null;
          if (gRaw) {
            var m = gRaw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
            if (m) { gdate = m[1] + "-" + ("0"+m[2]).slice(-2) + "-" + ("0"+m[3]).slice(-2); }
            else {
              m = gRaw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
              if (m) {
                var yy = m[3].length === 2 ? "20" + m[3] : m[3];
                gdate = yy + "-" + ("0"+m[1]).slice(-2) + "-" + ("0"+m[2]).slice(-2);
              }
            }
          }
          var ins = { building: bldg || "Unassigned", room: room, name: name, active: true };
          if (flt) ins.flight = flt;
          if (phase) ins.phase = phase;
          if (gdate) ins.grad_date = gdate;
          toAdd.push(ins);
        }
        e.target.value = "";
        if (!toAdd.length && !dupes.length) { toast("No names found in the file", true); return; }
        // preview before importing — duplicates are listed, nothing imports on surprise
        importPreview = { rows: toAdd };
        $("import-sub").textContent = toAdd.length + " new airman" + (toAdd.length === 1 ? "" : "s") +
          " will be added" + (dupes.length ? ", " + dupes.length + " skipped as duplicates." : ".");
        var dd = $("import-dupe-list");
        if (dupes.length) {
          dd.innerHTML = dupes.map(function (n) { return "<div>• " + esc(n) + "</div>"; }).join("");
          $("import-dupes").classList.remove("hidden");
        } else {
          $("import-dupes").classList.add("hidden");
          dd.innerHTML = "";
        }
        $("import-error").classList.add("hidden");
        $("import-confirm").textContent = toAdd.length ? "Import " + toAdd.length : "Nothing to import";
        $("import-confirm").disabled = !toAdd.length;
        trapOpen("import-modal");
      } catch (err) { toast("Import failed — bad file", true); e.target.value = ""; }
    };
    rd.readAsArrayBuffer(f);
  }
  // the staged import rows, set by rosterImportFile, consumed by doImportConfirm
  var importPreview = null;
  async function doImportConfirm() {
    var pv = importPreview;
    if (!pv || !pv.rows.length) { trapClose("import-modal"); return; }
    $("import-confirm").disabled = true;
    $("import-confirm").textContent = "Importing…";
    var added = 0, skipped = 0;
    try {
      for (var i = 0; i < pv.rows.length; i++) {
        var rr = await sb.from("airmen").insert(pv.rows[i]);
        if (!rr.error) added++; else skipped++;
      }
      await audit("roster_import", null, null, null, null, added + " added, " + skipped + " skipped");
      await loadAirmen(); renderAdminRoster(); renderAccount();
      toast("Imported: " + added + " added" + (skipped ? ", " + skipped + " failed" : ""));
    } catch (e) {
      toast("Import failed", true);
    }
    importPreview = null;
    trapClose("import-modal");
    $("import-confirm").disabled = false;
    $("import-confirm").textContent = "Import";
  }

  // ---------- admin: audit log Excel export ----------
  async function exportAuditExcel(from, to) {
    var q = sb.from("audit_log").select("at,leader_name,action,airman_name,old_status,new_status,mode,note")
      .order("at", { ascending: false });
    if (from) q = q.gte("at", from + "T00:00:00");
    if (to) q = q.lte("at", to + "T23:59:59");
    var rows = [];
    try { rows = await fetchAll(q); } catch (e) { toast("Export failed"); return; }
    if (!rows.length) { toast("No entries in that range"); return; }
    var body = rows.map(function (x) {
      return [x.at ? fmtDate(x.at.slice(0, 10)) + " " + fmtTime(x.at) : "", x.leader_name || "",
        x.action || "", x.airman_name || "", x.old_status || "", x.new_status || "",
        (x.mode && (MODES[x.mode] || x.mode)) || "", x.note || ""];
    });
    var tag = from || to ? (from || "start") + "_to_" + (to || "now") : "all";
    excelExport("edit-log-" + tag + ".xlsx", "Edit log",
      ["Timestamp", "Leader", "Action", "Airman", "Old status", "New status", "Mode", "Note"], body,
      [{ wch: 22 }, { wch: 18 }, { wch: 18 }, { wch: 24 }, { wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 44 }]);
    toast("Exported " + rows.length + " entries");
  }

  // ---------- admin: audit log ----------
  async function loadAudit() {
    var r = await sb.from("audit_log").select("*").order("at", { ascending: false }).limit(200);
    auditCache = r.data || [];
    var sel = $("audit-filter");
    var leaders = {};
    auditCache.forEach(function (x) { leaders[x.leader_name] = 1; });
    var cur = sel.value;
    sel.innerHTML = '<option value="">All leaders</option>' + Object.keys(leaders).sort().map(function (n) {
      return '<option value="' + esc(n) + '"' + (n === cur ? " selected" : "") + ">" + esc(n) + "</option>";
    }).join("");
    renderAudit();
  }
  function renderAudit() {
    var f = $("audit-filter").value;
    var rows = auditCache.filter(function (x) { return !f || x.leader_name === f; });
    if (!rows.length) { $("audit-list").innerHTML = '<p class="muted">No entries.</p>'; return; }
    $("audit-list").innerHTML = rows.slice(0, 100).map(function (x) {
      var what = x.action;
      if (x.action === "mark") what = (x.old_status ? STATUS_LABEL[x.old_status] + " → " : "") + STATUS_LABEL[x.new_status];
      return '<div class="audit-item"><div class="t">' + fmtTime(x.at) + " · " + esc(x.leader_name) +
        (x.mode ? " · " + esc(MODES[x.mode] || x.mode) : "") + "</div><div><b>" + esc(what) + "</b>" +
        (x.airman_name ? " — " + esc(x.airman_name) : "") + (x.note ? ' <span class="muted">(' + esc(x.note) + ")</span>" : "") + "</div></div>";
    }).join("");
  }
})();
