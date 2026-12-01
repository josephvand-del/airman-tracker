// 315 Accountability Tracker — send-report Edge Function (v80)
// Sends session/weekend/341-digest reports through Brevo.
//
// MODES (all POST JSON):
//   1. Session report (called by the app after a save):
//      { "session_report": true, "session_id": "<uuid>" }
//      + header  Authorization: Bearer <the leader's Supabase user JWT>
//      The function verifies the JWT, confirms the caller is an ACTIVE leader,
//      confirms the caller saved the session (or is an admin), then builds the
//      PDF + Excel FROM THE DATABASE (never from client content), sends to
//      every inbox in meta.report_targets (when report_email_on = "1"), and
//      records one report_deliveries row per recipient.
//      Idempotent: re-sending the same session returns "already sent".
//      The old arbitrary to/subject/body/attachments relay is GONE.
//   2. Weekend report (Monday ~7 AM pg_cron):  { "weekend_report": true, "key": "<key>" }
//   3. 341 digest (daily ~7 AM pg_cron):       { "digest_341": true, "key": "<key>" }
//      Keys are checked against the WEEKEND_KEY / DIGEST341_KEY secrets AND the
//      app_secrets table (set in Admin → Settings → Scheduled emails).
//      Key checks FAIL CLOSED: if no key is configured, the request is rejected.
//
// Secrets (Edge Functions → Secrets): BREVO_API_KEY, BREVO_SENDER,
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (set automatically by Supabase),
//   WEEKEND_KEY, DIGEST341_KEY (optional when keys are in app_secrets).
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { PDFDocument, StandardFonts, rgb } from "https://esm.sh/pdf-lib@1.17.1";
import * as XLSX from "https://esm.sh/xlsx@0.18.5";

// CORS: the app now runs from GitHub Pages; the old Netlify link still works too.
// The serve() wrapper at the bottom echoes the request's Origin back only when
// it is one of these, so a random site can never read a response.
const ALLOWED_ORIGINS = ["https://315th.netlify.app", "https://josephvand-del.github.io"];
const CORS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGINS[0],
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const JSONH = { ...CORS, "Content-Type": "application/json" };
const ok = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: JSONH });

// standard PDF fonts only speak WinAnsi — strip anything they can't draw
const pdfSafe = (t: string) =>
  String(t).replace(/[^\u0020-\u007E\u00A0-\u00FF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC]/g, "");

// Excel formula injection: a cell starting with = + - @ could execute in Excel.
// Prefixing with a single quote forces plain text.
const xSafe = (v: unknown): string => {
  const s = String(v == null ? "" : v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
};

// ---- Supabase REST helpers (service key: bypasses RLS, so the function enforces auth itself) ----
const svcHeaders = (svc: string) => ({ apikey: svc, Authorization: "Bearer " + svc, "Content-Type": "application/json" });
async function sbGet(sbUrl: string, svc: string, path: string): Promise<any[]> {
  const r = await fetch(`${sbUrl}/rest/v1/${path}`, { headers: svcHeaders(svc) });
  if (!r.ok) throw new Error("db " + r.status + " on " + path.split("?")[0]);
  return await r.json();
}
// paginated read — beats the server's default 1000-row cap
async function sbGetAll(sbUrl: string, svc: string, path: string): Promise<any[]> {
  const out: any[] = []; const LIM = 1000; let off = 0;
  for (;;) {
    const sep = path.includes("?") ? "&" : "?";
    const page = await sbGet(sbUrl, svc, `${path}${sep}limit=${LIM}&offset=${off}`);
    out.push(...page);
    if (page.length < LIM) break;
    off += LIM;
    if (off > 20000) throw new Error("export truncated at 20000 rows — narrow the range");
  }
  return out;
}
async function sbPost(sbUrl: string, svc: string, path: string, row: any): Promise<any> {
  const r = await fetch(`${sbUrl}/rest/v1/${path}`, {
    method: "POST", headers: { ...svcHeaders(svc), Prefer: "return=representation" },
    body: JSON.stringify(row),
  });
  if (!r.ok) throw new Error("db insert " + r.status);
  return await r.json();
}

// ---- caller auth: the Bearer token must be a real Supabase user JWT belonging to an ACTIVE leader ----
async function getCaller(sbUrl: string, svc: string, req: Request) {
  const tok = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!tok) throw new Error("missing login");
  const ur = await fetch(`${sbUrl}/auth/v1/user`, {
    headers: { apikey: svc, Authorization: "Bearer " + tok },
  });
  if (!ur.ok) throw new Error("bad login");
  const u = await ur.json();
  const leaders = await sbGet(sbUrl, svc,
    `leaders?select=id,display_name,role,rope&auth_user_id=eq.${encodeURIComponent(u.id)}&active=eq.true`);
  if (!leaders.length) throw new Error("not a leader");
  return leaders[0];
}

// ---- key check: edge-function secret OR app_secrets table (Admin → Settings) ----
async function checkKey(sbUrl: string, svc: string, kind: string, provided: string): Promise<void> {
  const envKey = Deno.env.get(kind === "weekend" ? "WEEKEND_KEY" : "DIGEST341_KEY");
  if (envKey && provided === envKey) return;
  const rows = await sbGet(sbUrl, svc,
    `app_secrets?select=value&key=eq.${kind === "weekend" ? "weekend_key" : "digest_key"}`);
  const dbKey = rows.length ? rows[0].value : "";
  if (dbKey && provided === dbKey) return;
  throw new Error("bad key");
}

// ---- report_targets from meta ----
async function getTargets(sbUrl: string, svc: string) {
  const rows = await sbGet(sbUrl, svc, `meta?select=key,value&key=in.(report_targets,report_email_on)`);
  const m: Record<string, string> = {};
  rows.forEach((r: any) => { m[r.key] = r.value; });
  let targets: any[] = [];
  try { targets = JSON.parse(m.report_targets || "[]") || []; } catch { targets = []; }
  targets = targets.filter((t: any) => t && t.email && String(t.email).indexOf("@") > 0);
  return { targets, on: m.report_email_on === "1" };
}
async function recordDelivery(sbUrl: string, svc: string, kind: string,
    sessionId: string | null, recipient: string, status: string, providerId: string | null, error: string | null) {
  try {
    await sbPost(sbUrl, svc, "report_deliveries",
      { kind, session_id: sessionId, recipient, status, provider_id: providerId, error });
  } catch { /* delivery logging must never break the send */ }
}

// render a simple one-column report PDF from structured data (page-break safe)
async function buildPdf(p: {
  title: string; summary: string;
  groups: { heading: string; rows: string[]; alert?: boolean }[];
}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 595.28, H = 841.89, M = 48; // A4 with margins
  let page = doc.addPage([W, H]);
  let y = H - M;
  const need = (h: number) => {
    if (y - h < M) { page = doc.addPage([W, H]); y = H - M; }
  };
  const wrap = (text: string, f: any, size: number): string[] => {
    const maxW = W - M * 2;
    const words = pdfSafe(text).split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let cur = "";
    for (const w of words) {
      const t = cur ? cur + " " + w : w;
      if (f.widthOfTextAtSize(t, size) > maxW && cur) { lines.push(cur); cur = w; }
      else cur = t;
    }
    if (cur) lines.push(cur);
    return lines.length ? lines : [""];
  };
  const text = (t: string, f: any, size: number, color = rgb(0, 0, 0), indent = 0) => {
    for (const ln of wrap(t, f, size)) {
      need(size + 5);
      page.drawText(ln, { x: M + indent, y: y - size, size, font: f, color });
      y -= size + 5;
    }
  };
  text(p.title, bold, 18); y -= 6;
  text(p.summary, font, 11, rgb(0.3, 0.3, 0.3)); y -= 10;
  for (const g of p.groups) {
    if (!g.rows.length) continue;
    y -= 4; need(26);
    text(g.heading, bold, 13);
    for (const r of g.rows) text(r, font, 10, g.alert ? rgb(0.72, 0.1, 0.1) : rgb(0, 0, 0), 10);
    y -= 6;
  }
  const n = doc.getPageCount();
  doc.getPages().forEach((pg, i) => {
    pg.drawText("315 Accountability Tracker  ·  " + (i + 1) + "/" + n,
      { x: M, y: 30, size: 9, font, color: rgb(0.5, 0.5, 0.5) });
  });
  return await doc.save();
}

const b64 = (bytes: Uint8Array): string => {
  let bin = "";
  const CH = 8192;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CH)) as number[]);
  }
  return btoa(bin);
};

async function sendBrevo(apiKey: string, sender: string, to: string[], subject: string,
    body: string, atts: { name: string; content: string }[]) {
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", "api-key": apiKey },
    body: JSON.stringify({
      sender: { name: "315 Accountability Tracker", email: sender },
      to: to.map((email) => ({ email })),
      subject: String(subject).slice(0, 200),
      textContent: String(body || ""),
      ...(atts.length ? { attachment: atts } : {}),
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j && j.message) || "brevo " + r.status);
  return j;
}

const stLabel = (s: string) =>
  s === "missing" ? "Missing" : s === "late" ? "Late" : s === "excused" ? "Excused" : s;

// Chicago date (the app's accountability timezone), not UTC
function chicagoToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const m: Record<string, string> = {};
  parts.forEach((p) => { m[p.type] = p.value; });
  return `${m.year}-${m.month}-${m.day}`;
}

// ---- session report: built entirely from the DB ----
async function sessionReport(sbUrl: string, svc: string, apiKey: string, sender: string,
    sessionId: string, caller: any, req: Request) {
  if (!sessionId || typeof sessionId !== "string") throw new Error("session_id required");
  const sess = await sbGet(sbUrl, svc,
    `history_sessions?select=*&id=eq.${encodeURIComponent(sessionId)}`);
  if (!sess.length) throw new Error("session not found");
  const s = sess[0];
  // only the leader who saved it, or an admin, may email it
  const isAdmin = caller.role === "owner" || caller.role === "mtl";
  if (!isAdmin && s.saved_by !== caller.id) throw new Error("not your session");
  // idempotent: don't email the same session twice
  const prior = await sbGet(sbUrl, svc,
    `report_deliveries?select=id&kind=eq.session&session_id=eq.${encodeURIComponent(sessionId)}&status=eq.sent&limit=1`);
  if (prior.length) return ok({ ok: true, sent: 0, note: "already sent" });

  // details — prefer the frozen snapshots, fall back to the live roster for pre-v66 rows
  const rows = await sbGetAll(sbUrl, svc,
    `checkin_history?select=airman_id,status,note,marked_at,name_snap,building_snap,room_snap,flight_snap,phase_snap&session_id=eq.${encodeURIComponent(sessionId)}&order=name_snap`);
  const airmen = await sbGetAll(sbUrl, svc, `airmen?select=id,name,building,room,flight`);
  const amap: Record<string, any> = {};
  airmen.forEach((a: any) => { amap[a.id] = a; });
  const nm = (r: any) => r.name_snap || (amap[r.airman_id] || {}).name || "Unknown";
  const byName = (a: any, b: any) => nm(a) < nm(b) ? -1 : 1;
  const miss = rows.filter((r: any) => r.status === "missing").sort(byName);
  const noted = rows.filter((r: any) =>
    r.status === "excused" || r.status === "late" || (r.status !== "missing" && r.note)).sort(byName);
  const okd = rows.filter((r: any) => r.status === "accounted" && !r.note).sort(byName);
  const bldg = (r: any) => r.building_snap || (amap[r.airman_id] || {}).building || "";
  const room = (r: any) => r.room_snap || (amap[r.airman_id] || {}).room || "";
  const line = (r: any) => "• " + nm(r) +
    (bldg(r) ? " (Bldg " + bldg(r) + (room(r) ? " Rm " + room(r) : "") + ")" : "") +
    " — " + stLabel(r.status) + (r.note ? " — " + r.note : "");

  const label = s.label || s.mode;
  const title = "315th — " + label;
  const summary = `${s.accounted}/${s.total} accounted · ${s.missing} missing · ${s.excused} excused · ${s.late} late — saved by ${caller.display_name}`;
  const pdfBytes = await buildPdf({
    title, summary,
    groups: [
      { heading: `MISSING (${miss.length})`, rows: miss.map(line), alert: true },
      { heading: `EXCUSED / LATE / NOTED (${noted.length})`, rows: noted.map(line) },
      { heading: `ACCOUNTED (${okd.length})`, rows: okd.map(line) },
    ],
  });
  const wb = XLSX.utils.book_new();
  const xrows: any[][] = [];
  [...miss, ...noted, ...okd].forEach((r: any) =>
    xrows.push([xSafe(nm(r)), stLabel(r.status), xSafe(r.note || "")]));
  XLSX.utils.book_append_sheet(wb,
    XLSX.utils.aoa_to_sheet([["Airman", "Status", "Note"], ...xrows]), "Session");
  const xb = XLSX.write(wb, { bookType: "xlsx", type: "base64" });

  const { targets, on } = await getTargets(sbUrl, svc);
  if (!on) return ok({ ok: true, sent: 0, note: "auto-send is off" });
  const to = targets.map((t: any) => t.email).filter(Boolean).slice(0, 50);
  if (!to.length) return ok({ ok: true, sent: 0, note: "no recipients" });

  const stamp = chicagoToday();
  const atts = [
    { name: `session-report-${stamp}.pdf`, content: b64(pdfBytes) },
    { name: `session-report-${stamp}.xlsx`, content: xb },
  ];
  const body = [title, summary, "",
    miss.length ? `MISSING (${miss.length}): ` + miss.map(nm).join(", ") : "Nobody missing.",
    "", "Details are in the attached PDF and Excel."].join("\n");
  let j: any = null, err: string | null = null;
  try {
    j = await sendBrevo(apiKey, sender, to, `${title} (${s.accounted}/${s.total})`, body, atts);
  } catch (e) { err = String((e as Error).message || e); }
  for (const rcpt of to) {
    await recordDelivery(sbUrl, svc, "session", sessionId, rcpt,
      err ? "failed" : "sent", (j && j.messageId) || null, err);
  }
  if (err) throw new Error(err);
  return ok({ ok: true, sent: to.length, session: sessionId, id: j.messageId || null });
}

// Monday-morning weekend report: Fri/Sat/Sun occurrences → PDF + Excel → opted-in inboxes
async function weekendReport(sbUrl: string, svc: string, apiKey: string, sender: string) {
  // recipients who opted into the weekend report
  const { targets } = await getTargets(sbUrl, svc);
  const to = targets.filter((t: any) => t && t.weekend && t.email && String(t.email).indexOf("@") > 0)
    .map((t: any) => t.email).slice(0, 50);
  if (!to.length) return ok({ ok: true, sent: 0, note: "no weekend recipients" });

  // the most recent Fri/Sat/Sun in America/Chicago (not UTC)
  const cToday = chicagoToday();
  const cd = new Date(cToday + "T12:00:00");
  const dow = cd.getDay(); // 0 = Sunday
  const backToFri = (dow + 7 - 5) % 7;
  const fri = new Date(cd); fri.setDate(cd.getDate() - backToFri);
  const iso = (d: Date) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  const dates = [0, 1, 2].map((i) => {
    const d = new Date(fri); d.setDate(fri.getDate() + i);
    return iso(d);
  });

  // every missing/late/excused occurrence that weekend — paginated past the 1000-row cap
  const rows = await sbGetAll(sbUrl, svc,
    `checkin_history?select=status,note,marked_at,accountability_date,mode,name_snap,building_snap,room_snap,flight_snap,phase_snap,airman_id` +
    `&accountability_date=in.(${dates.join(",")})&status=in.(missing,late,excused)&order=accountability_date,mode`);
  const airmen = await sbGetAll(sbUrl, svc, `airmen?select=id,name,building,room,flight,phase`);
  const amap: Record<string, any> = {};
  airmen.forEach((a: any) => { amap[a.id] = a; });
  const nm = (r: any) => r.name_snap || (amap[r.airman_id] || {}).name || "Unknown";
  const view = rows.map((r: any) => ({
    date: r.accountability_date, mode: r.mode, name: nm(r),
    building: r.building_snap || (amap[r.airman_id] || {}).building || "",
    room: r.room_snap || (amap[r.airman_id] || {}).room || "",
    status: r.status, note: r.note || "",
  }));

  const title = "Monday Mayhem Report";
  const summary = `${view.length} follow-up item(s) from the weekend of ${dates[0]} – ${dates[2]}.`;
  const pdfBytes = await buildPdf({
    title, summary,
    groups: [{
      heading: `FOLLOW-UPS (${view.length})`,
      rows: view.map((v: any) =>
        `• ${v.date} ${v.mode} — ${v.name}${v.building ? " (Bldg " + v.building + (v.room ? " Rm " + v.room : "") + ")" : ""} — ${stLabel(v.status)}${v.note ? " — " + v.note : ""}`),
      alert: true,
    }],
  });
  const atts = [{ name: `weekend-report-${dates[0]}.pdf`, content: b64(pdfBytes) }];
  try {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([["Date", "Session", "Airman", "Building", "Room", "Status", "Note"]]
      .concat(view.map((v: any) => [v.date, v.mode, xSafe(v.name), v.building, v.room, stLabel(v.status), xSafe(v.note)])));
    XLSX.utils.book_append_sheet(wb, ws, "Weekend");
    const xb = XLSX.write(wb, { bookType: "xlsx", type: "base64" });
    if (xb) atts.push({ name: `weekend-report-${dates[0]}.xlsx`, content: xb });
  } catch { /* excel is a bonus */ }

  const body = [title, summary, "",
    view.length ? "Details are in the attached PDF and Excel." : "Clean weekend — nothing to follow up.", ""].join("\n");
  let j: any = null, err: string | null = null;
  try {
    j = await sendBrevo(apiKey, sender, to, `${title} — ${dates[0]}`, body, atts);
  } catch (e) { err = String((e as Error).message || e); }
  for (const rcpt of to) {
    await recordDelivery(sbUrl, svc, "weekend", null, rcpt,
      err ? "failed" : "sent", (j && j.messageId) || null, err);
  }
  if (err) throw new Error(err);
  return ok({ ok: true, sent: to.length, occurrences: view.length, weekend: dates, id: j.messageId || null });
}

// daily 341 digest: every 341 written in the last 24h → one PDF → opted-in inboxes
async function digest341(sbUrl: string, svc: string, apiKey: string, sender: string) {
  const { targets } = await getTargets(sbUrl, svc);
  const to = targets.filter((t: any) => t && t.digest341 && t.email && String(t.email).indexOf("@") > 0)
    .map((t: any) => t.email).slice(0, 50);
  if (!to.length) return ok({ ok: true, sent: 0, note: "no digest recipients" });

  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const rows = await sbGetAll(sbUrl, svc,
    `form341?select=*&created_at=gte.${encodeURIComponent(since)}&order=created_at`);
  if (!rows.length) return ok({ ok: true, sent: 0, note: "no 341s in the last 24h" });

  const pdfBytes = await build341Pdf(rows);
  const body = [
    "341 Digest — " + chicagoToday(),
    rows.length + " Form 341(s) filed in the last 24 hours:",
    ...rows.map((r: any, i: number) =>
      (i + 1) + ". " + (r.last_name || "") + (r.first_name ? ", " + r.first_name : "") +
      " — " + (r.kind === "excellence" ? "Excellence" : "Discrepancy") +
      (r.incident_date ? " — " + r.incident_date : "")),
    "",
    "Full details are in the attached PDF.",
  ].join("\n");
  let j: any = null, err: string | null = null;
  try {
    j = await sendBrevo(apiKey, sender, to, `341 Digest — ${rows.length} in the last 24h`, body,
      [{ name: "341-digest.pdf", content: b64(pdfBytes) }]);
  } catch (e) { err = String((e as Error).message || e); }
  for (const rcpt of to) {
    await recordDelivery(sbUrl, svc, "digest", null, rcpt,
      err ? "failed" : "sent", (j && j.messageId) || null, err);
  }
  if (err) throw new Error(err);
  return ok({ ok: true, sent: to.length, count: rows.length, id: j.messageId || null });
}

// One PDF containing every 341 (paper-form style). Long descriptions flow onto
// continuation pages instead of pushing the lower fields off the page.
async function build341Pdf(rows: any[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 595.28, H = 841.89, M = 48;
  const wrap = (text: string, f: any, size: number, maxW: number): string[] => {
    const words = pdfSafe(text).split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let cur = "";
    for (const w of words) {
      const t = cur ? cur + " " + w : w;
      if (f.widthOfTextAtSize(t, size) > maxW && cur) { lines.push(cur); cur = w; }
      else cur = t;
    }
    if (cur) lines.push(cur);
    return lines.length ? lines : [""];
  };
  rows.forEach((r: any, idx: number) => {
    let page = doc.addPage([W, H]);
    let y = H - M;
    const need = (h: number) => {
      if (y - h < M) { page = doc.addPage([W, H]); y = H - M; }
    };
    const text = (t: string, f: any, size: number, color = rgb(0, 0, 0), indent = 0) => {
      for (const ln of wrap(t, f, size, W - M * 2)) {
        need(size + 5);
        page.drawText(ln, { x: M + indent, y: y - size, size, font: f, color });
        y -= size + 5;
      }
    };
    const box = (label: string, value: string, x0: number, wdt: number) => {
      need(40);
      page.drawRectangle({ x: x0, y: y - 34, width: wdt, height: 34, borderColor: rgb(0, 0, 0), borderWidth: 1 });
      page.drawText(label, { x: x0 + 5, y: y - 12, size: 8, font: bold, color: rgb(0.3, 0.3, 0.3) });
      for (const ln of wrap(value || "", bold, 12, wdt - 10).slice(0, 1))
        page.drawText(ln, { x: x0 + 5, y: y - 28, size: 12, font: bold });
      return y;
    };
    // header
    page.drawText("AETC FORM 341", { x: M, y, size: 20, font: bold });
    y -= 18;
    page.drawText("EXCELLENCE / DISCREPANCY REPORT", { x: M, y, size: 11, font: bold, color: rgb(0.3, 0.3, 0.3) });
    y -= 10;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 2, color: rgb(0, 0, 0) });
    y -= 14;
    const nm = (r.last_name || "") + (r.first_name ? ", " + r.first_name : "");
    const half = (W - M * 2) / 2;
    box("LAST NAME, FIRST NAME", nm, M, W - M * 2); y -= 40;
    box("ORGANIZATION", r.organization || "315th TRS", M, half);
    box("CLASS / FLIGHT", r.flight || "", M + half, half); y -= 40;
    // kind banner
    const isExc = r.kind === "excellence";
    need(34);
    page.drawRectangle({
      x: M, y: y - 26, width: W - M * 2, height: 26,
      color: isExc ? rgb(0.82, 0.95, 0.85) : rgb(0.98, 0.85, 0.85),
      borderColor: rgb(0, 0, 0), borderWidth: 1,
    });
    page.drawText(isExc ? "EXCELLENCE" : "DISCREPANCY",
      { x: M + 8, y: y - 18, size: 13, font: bold });
    y -= 34;
    page.drawText("DESCRIPTION (be specific):", { x: M, y, size: 9, font: bold, color: rgb(0.3, 0.3, 0.3) });
    y -= 6;
    text(r.description || "", font, 11); y -= 8;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: rgb(0, 0, 0) });
    y -= 16;
    const third = (W - M * 2) / 3;
    box("TIME", r.incident_time || "", M, third);
    box("DATE", r.incident_date || "", M + third, third);
    box("PLACE", r.place || "", M + 2 * third, third); y -= 40;
    box("PRINTED NAME OF REPORTING INDIVIDUAL", r.reported_by || "", M, W - M * 2); y -= 40;
    page.drawText("Filed " + String(r.created_at || "").slice(0, 16).replace("T", " ") + " UTC" +
      "  ·  341 " + (idx + 1) + " of " + rows.length,
      { x: M, y: 34, size: 9, font, color: rgb(0.5, 0.5, 0.5) });
  });
  return await doc.save();
}

async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return ok({ ok: false, error: "POST only" }, 405);
  try {
    const body = await req.json();
    const apiKey = Deno.env.get("BREVO_API_KEY");
    const sender = Deno.env.get("BREVO_SENDER");
    if (!apiKey || !sender) throw new Error("email not configured (missing secret)");
    const sbUrl = Deno.env.get("SUPABASE_URL");
    const svc = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!sbUrl || !svc) throw new Error("supabase env missing");

    if (body.weekend_report) {
      // FAIL CLOSED: no configured key rejects the request instead of skipping the check
      await checkKey(sbUrl, svc, "weekend", String(body.key || ""));
      return await weekendReport(sbUrl, svc, apiKey, sender);
    }
    if (body.digest_341) {
      await checkKey(sbUrl, svc, "digest", String(body.key || ""));
      return await digest341(sbUrl, svc, apiKey, sender);
    }
    if (body.session_report) {
      const caller = await getCaller(sbUrl, svc, req);
      return await sessionReport(sbUrl, svc, apiKey, sender, body.session_id, caller, req);
    }
    // the old arbitrary to/subject/body relay has been removed on purpose
    return ok({ ok: false, error: "unknown mode" }, 400);
  } catch (e) {
    return ok({ ok: false, error: String((e && (e as Error).message) || e) }, 502);
  }
}

// CORS wrapper: answer with the requesting origin when it is allowed,
// otherwise the default — so the app works from both hosting URLs.
serve(async (req: Request) => {
  const res = await handle(req);
  const origin = req.headers.get("Origin") || "";
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  const headers = new Headers(res.headers);
  headers.set("Access-Control-Allow-Origin", allow);
  return new Response(res.body, { status: res.status, headers });
});
