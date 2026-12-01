// 315 Accountability Tracker — admin-user Edge Function (v80)
// Creates a Supabase Auth user + linked leaders row. ADMIN ONLY.
//
//   POST { "action": "create"|"create_mtl"|"reset_password"|"reset_to_temp"|
//          "set_temp_password"|"remove", ... }
//   + header  Authorization: Bearer <an admin's Supabase user JWT>
//
// The function verifies the caller's JWT, confirms role in (owner, mtl) AND
// active, enforces hierarchy (an MTL can never touch an owner row, nobody
// removes themself), and writes a real audit_log row via the service role
// (the log_audit RPC is a no-op under the service key, so we insert directly).
// The plaintext password is never stored anywhere.
//
// Secrets: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (automatic).
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";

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
// password strength: 8+ chars, one capital, one special symbol
function pwStrong(pw: string): string | null {
  if (pw.length < 8) return "password needs at least 8 characters";
  if (!/[A-Z]/.test(pw)) return "password needs a capital letter";
  if (!/[^A-Za-z0-9]/.test(pw)) return "password needs a special symbol";
  return null;
}
const ok = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: JSONH });

async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return ok({ ok: false, error: "POST only" }, 405);
  try {
    const sbUrl = Deno.env.get("SUPABASE_URL");
    const svc = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!sbUrl || !svc) throw new Error("supabase env missing");
    const svcH = { apikey: svc, Authorization: "Bearer " + svc, "Content-Type": "application/json" };
    const get = async (path: string) => {
      const r = await fetch(`${sbUrl}/rest/v1/${path}`, { headers: svcH });
      if (!r.ok) throw new Error("db " + r.status + " on " + path.split("?")[0]);
      return await r.json();
    };

    // caller must be an ACTIVE admin
    const tok = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!tok) throw new Error("missing login");
    const ur = await fetch(`${sbUrl}/auth/v1/user`, { headers: { apikey: svc, Authorization: "Bearer " + tok } });
    if (!ur.ok) throw new Error("bad login");
    const me = await ur.json();
    const callers = await get(`leaders?select=id,role,display_name&auth_user_id=eq.${encodeURIComponent(me.id)}&active=eq.true`);
    if (!callers.length || (callers[0].role !== "owner" && callers[0].role !== "mtl")) {
      throw new Error("not authorized");
    }
    const callerId: string = callers[0].id;
    const callerRole: string = callers[0].role;
    const callerIsOwner = callerRole === "owner";

    // real audit row (service role bypasses RLS; the trg_audit_stamp trigger fills name/time)
    const auditIt = async (action: string, note: string) => {
      try {
        await fetch(`${sbUrl}/rest/v1/audit_log`, {
          method: "POST", headers: svcH,
          body: JSON.stringify({ leader_id: callerId, action, note }),
        });
      } catch { /* audit must never break the action */ }
    };
    // fetch a target leader row, enforcing hierarchy
    const getTarget = async (leader_id: string) => {
      if (!leader_id) throw new Error("leader_id required");
      if (leader_id === callerId) throw new Error("cannot target yourself");
      const rows = await get(`leaders?select=id,auth_user_id,display_name,role,active&id=eq.${encodeURIComponent(leader_id)}`);
      if (!rows.length) throw new Error("leader not found");
      if (rows[0].role === "owner" && !callerIsOwner) throw new Error("only an owner can change an owner");
      return rows[0];
    };
    // temp password lives in app_secrets (no client can read it)
    const getTempPw = async (): Promise<string> => {
      const rows = await get(`app_secrets?select=value&key=eq.temp_password`);
      const v = rows.length ? rows[0].value : "";
      if (!v) throw new Error("temp password is not set — set it in Admin → Settings first");
      return v;
    };

    const body = await req.json();
    const action = String(body.action || "create");

    if (action === "reset_password") {
      // admin sets a new password for an existing leader
      const password = String(body.password || "");
      const pwErr = pwStrong(password); if (pwErr) throw new Error(pwErr);
      const t = await getTarget(String(body.leader_id || ""));
      if (!t.auth_user_id) throw new Error("leader has no login");
      const up = await fetch(`${sbUrl}/auth/v1/admin/users/${t.auth_user_id}`, {
        method: "PUT", headers: svcH, body: JSON.stringify({ password }),
      });
      if (!up.ok) throw new Error("password reset failed");
      await auditIt("leader_pw_reset", t.display_name);
      return ok({ ok: true });
    }
    if (action === "reset_to_temp") {
      // admin resets a leader's password to the temp password
      const t = await getTarget(String(body.leader_id || ""));
      if (!t.auth_user_id) throw new Error("leader has no login");
      const defpw = await getTempPw();
      const up = await fetch(`${sbUrl}/auth/v1/admin/users/${t.auth_user_id}`, {
        method: "PUT", headers: svcH, body: JSON.stringify({ password: defpw }),
      });
      if (!up.ok) throw new Error("password reset failed");
      await fetch(`${sbUrl}/rest/v1/leaders?id=eq.${t.id}`, {
        method: "PATCH", headers: svcH, body: JSON.stringify({ must_change_password: true }),
      });
      await auditIt("leader_pw_temp", t.display_name);
      return ok({ ok: true });
    }
    if (action === "set_temp_password") {
      // admin sets a new temp password (value never returned to clients)
      const password = String(body.password || "");
      const pwErr = pwStrong(password); if (pwErr) throw new Error(pwErr);
      const sp = await fetch(`${sbUrl}/rest/v1/app_secrets?key=eq.temp_password`, {
        method: "PATCH", headers: svcH, body: JSON.stringify({ value: password }),
      });
      if (!sp.ok) {
        // row may not exist yet — insert it
        const si = await fetch(`${sbUrl}/rest/v1/app_secrets`, {
          method: "POST", headers: { ...svcH, Prefer: "resolution=ignore-duplicates" },
          body: JSON.stringify({ key: "temp_password", value: password }),
        });
        if (!si.ok) throw new Error("could not save temp password");
      }
      await auditIt("temp_pw_changed", "");
      return ok({ ok: true });
    }
    if (action === "remove") {
      // delete the auth user AND the leader row (schedule refs cleared first)
      const t = await getTarget(String(body.leader_id || ""));
      const nm = t.display_name;
      await fetch(`${sbUrl}/rest/v1/al_schedule_slots?leader_id=eq.${encodeURIComponent(t.id)}`, {
        method: "PATCH", headers: svcH, body: JSON.stringify({ leader_id: null }),
      }).catch(() => {});
      const del = await fetch(`${sbUrl}/rest/v1/leaders?id=eq.${encodeURIComponent(t.id)}`, {
        method: "DELETE", headers: svcH,
      });
      if (!del.ok) throw new Error("leader delete failed");
      if (t.auth_user_id) {
        await fetch(`${sbUrl}/auth/v1/admin/users/${t.auth_user_id}`, {
          method: "DELETE", headers: svcH,
        }).catch(() => {});
      }
      await auditIt("leader_remove", nm);
      return ok({ ok: true });
    }
    if (action !== "create" && action !== "create_mtl") throw new Error("unknown action");

    const display_name = String(body.display_name || "").trim();
    const rope = String(body.rope || "").trim();
    const password = String(body.password || "");
    const useTemp = body.use_temp_password === true;
    if (!display_name) throw new Error("display_name required");
    // only owner/MTL can create MTLs — red ropes are blocked (they don't see Admin anyway)
    const isMtlCreate = action === "create_mtl";
    if (isMtlCreate && !callerIsOwner && callerRole !== "mtl") throw new Error("only owner/MTL can create MTLs");
    let username = String(body.username || "").trim().toLowerCase();
    if (!username) {
      // auto-generate from the display name when the caller doesn't supply one
      username = display_name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "user";
    }
    if (!/^[a-z0-9_]+$/.test(username)) throw new Error("bad username");
    // username must be unique (add a numeric suffix on collision)
    const unameBase = username;
    let unameN = 1;
    for (;;) {
      const urows = await get(`leaders?select=id&username=eq.${encodeURIComponent(username)}`);
      if (!urows.length) break;
      unameN++;
      username = unameBase + "_" + unameN;
      if (unameN > 99) throw new Error("username taken");
    }
    if (!isMtlCreate && !["red", "yellow", "green", "ojit"].includes(rope)) throw new Error("bad rope");
    let effPassword = password;
    if (useTemp) effPassword = await getTempPw();
    else { const pwErr = pwStrong(password); if (pwErr) throw new Error(pwErr); }

    // 1. auth user (email is synthetic; auto-confirmed so no email round-trip needed)
    // deterministic scheme: <leader-uuid>@delta.local, so the login screen
    // can always reconstruct the email from the leaders row id.
    const leaderId = crypto.randomUUID();
    const email = leaderId + "@delta.local";
    const cr = await fetch(`${sbUrl}/auth/v1/admin/users`, {
      method: "POST", headers: svcH,
      body: JSON.stringify({ email, password: effPassword, email_confirm: true, user_metadata: { display_name } }),
    });
    const created = await cr.json().catch(() => ({}));
    if (!cr.ok || !created.id) throw new Error((created && created.msg) || "auth user create failed");
    const authId = created.id;

    // 2. leaders row linked to it (roll back the auth user if this fails)
    const extra: Record<string, string | null> = {};
    for (const k of ["flight", "building", "room", "phase"]) {
      if (typeof body[k] === "string" && body[k].trim()) extra[k] = body[k].trim();
    }
    const ir = await fetch(`${sbUrl}/rest/v1/leaders`, {
      method: "POST", headers: { ...svcH, Prefer: "return=representation" },
      body: JSON.stringify({ id: leaderId, display_name, username, rope: isMtlCreate ? null : rope, role: isMtlCreate ? "mtl" : "leader", auth_user_id: authId, active: true, must_change_password: useTemp, ...extra }),
    });
    if (!ir.ok) {
      await fetch(`${sbUrl}/auth/v1/admin/users/${authId}`, { method: "DELETE", headers: svcH }).catch(() => {});
      const ej = await ir.json().catch(() => ({}));
      throw new Error((ej && ej.message) || "leader row create failed");
    }
    const leader = (await ir.json())[0];

    // 3. audit
    await auditIt("create_leader", display_name + " (" + (isMtlCreate ? "mtl" : rope) + ")");

    return ok({ ok: true, leader_id: leader.id, display_name });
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
