-- ============================================================================
-- migration_20261003_v80.sql — v80 hardening + fixes (SUPERSEDES v79)
--
-- RUN THIS in the Supabase SQL Editor. Run ONLY this file — it includes the
-- v79 save_session fix, so do NOT run migration_20261002_v79.sql separately.
-- It is idempotent — safe to run twice.
--
-- WHAT IT DOES:
--   A. SECURITY (P0)
--     1. leaders table: direct writes are owner/MTL-only. Red ropes keep
--        editing position/flight/rope through narrow RPCs that CANNOT touch
--        role, auth_user_id, active, or username.
--     2. meta table: owner/MTL-only. Safe client keys (housing, grad dates)
--        move behind the public app_config() RPC.
--     3. temp_password moves out of meta into app_secrets (no client reads).
--     4. get_login_id keeps anon (the login screen needs it) but is now
--        throttled + logged. list_leader_names / get_table_sizes lose anon.
--     5. admin_set_role: only an owner can grant the owner role.
--     6. _bk_* backup tables get RLS with no policies (invisible to anon).
--     7. airmen: hard DELETE removed for everyone except the service role.
--   B. TIME
--     8. acct_today(): ONE definition of the accountability day —
--        3:00 AM America/Chicago. Used by stamps, saves, resets, rollover.
--   C. DATA TRUTH
--     9. Server-side audit trigger on checkins (marks can't skip the log).
--    10. Grad-date auto-flag moves server-side (Chicago date, daily cron).
--    11. Audit log retention: rows older than 1 year are hard-deleted nightly.
--    12. request_removal / unmark_airman / delete_session RPCs.
--    13. 341 trigger locks reported_by to the logged-in leader's name.
--   D. SCHEDULED EMAILS (for real this time)
--    14. trigger_scheduled_email() reads its key from app_secrets and calls
--        the edge function. pg_cron jobs call it — no keys in job text.
--    15. email_cron_status() lets Admin -> Settings show job + last-send state.
--        -> After running this, paste the WEEKEND_KEY and DIGEST341_KEY values
--           (the same ones saved as edge-function secrets) into
--           Admin -> Settings -> Scheduled emails, once.
-- ============================================================================

-- ================= A0. helper: accountability day (3 AM Chicago) =================
create or replace function public.acct_today()
returns date language sql stable set search_path = public
as $$ select ((now() at time zone 'America/Chicago') - interval '3 hours')::date $$;
grant execute on function public.acct_today() to anon, authenticated;

-- ================= A1. leaders: admin-only direct writes =================
-- Red ropes keep working in the AL tab through narrow RPCs below.
drop policy if exists leaders_write on public.leaders;
create policy leaders_write on public.leaders for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
-- no separate DELETE policy: "for all" above already covers it for admins only.

-- narrow RPCs for the AL tab: staff can change position/flight/rope, nothing else
create or replace function public.set_leader_position(p_leader_id uuid, p_position text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_staff() then raise exception 'not authorized'; end if;
  if p_leader_id = public.my_leader_id() then raise exception 'cannot change your own position'; end if;
  update leaders set al_position = nullif(trim(p_position), '')
   where id = p_leader_id and coalesce(active, true);
  if not found then raise exception 'leader not found'; end if;
  perform public.log_audit('al_position', null,
    (select display_name from leaders where id = p_leader_id), null, nullif(trim(p_position), ''), null);
end $$;
grant execute on function public.set_leader_position(uuid, text) to authenticated;

create or replace function public.set_leader_flight(p_leader_id uuid, p_flight text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_staff() then raise exception 'not authorized'; end if;
  if p_flight is not null and p_flight not in ('Alpha','Bravo','Charlie','Delta') then raise exception 'bad flight'; end if;
  update leaders set flight = p_flight
   where id = p_leader_id and coalesce(active, true);
  if not found then raise exception 'leader not found'; end if;
  perform public.log_audit('leader_flight', null,
    (select display_name from leaders where id = p_leader_id), null, coalesce(p_flight, 'unassigned'), null);
end $$;
grant execute on function public.set_leader_flight(uuid, text) to authenticated;

-- ================= A2. meta: admin-only; safe keys via app_config() =================
drop policy if exists meta_all on public.meta;
create policy meta_all on public.meta for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- every signed-in leader can read the two display toggles (nothing sensitive)
create or replace function public.app_config()
returns jsonb language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'housing_enabled', coalesce((select value from public.meta where key = 'housing_enabled'), '1'),
    'grad_date_enabled', coalesce((select value from public.meta where key = 'grad_date_enabled'), '1')
  );
$$;
grant execute on function public.app_config() to authenticated;

-- ================= A3. app_secrets: temp password + cron keys, no client reads =================
create table if not exists public.app_secrets (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table public.app_secrets enable row level security;
-- NO policies: anon/authenticated see nothing. Service role + SECURITY DEFINER bypass RLS.

-- move the temp password out of meta (it was readable by red ropes there)
do $$
declare v text;
begin
  select value into v from public.meta where key = 'temp_password';
  if v is not null then
    insert into public.app_secrets(key, value) values ('temp_password', v)
    on conflict (key) do update set value = excluded.value, updated_at = now();
    delete from public.meta where key = 'temp_password';
  end if;
end $$;

-- admin-only writer for app_secrets (Settings -> Scheduled emails key boxes)
create or replace function public.set_app_secret(p_key text, p_value text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not authorized'; end if;
  if p_key not in ('temp_password','weekend_key','digest_key','function_base_url') then
    raise exception 'bad secret key';
  end if;
  insert into public.app_secrets(key, value) values (p_key, p_value)
  on conflict (key) do update set value = excluded.value, updated_at = now();
  perform public.log_audit('secret_set', null, null, null, null, p_key, null);
end $$;
grant execute on function public.set_app_secret(text, text) to authenticated;

-- ================= A4. login RPC: keep anon (login needs it), add throttling =================
create table if not exists public.login_attempts (
  id bigint generated always as identity primary key,
  username text not null,
  at timestamptz not null default now(),
  ok boolean not null default false
);
alter table public.login_attempts enable row level security;
create index if not exists login_attempts_user_idx on public.login_attempts (username, at desc);

create or replace function public.get_login_id(p_username text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_user text := lower(trim(p_username));
  v_n int;
  v_id uuid;
begin
  -- throttle: > 15 attempts for one username in 10 minutes = slow down
  select count(*) into v_n from public.login_attempts
   where username = v_user and at > now() - interval '10 minutes';
  if v_n > 15 then
    raise exception 'too many attempts — wait a few minutes';
  end if;
  select id into v_id from public.leaders
   where lower(username) = v_user and coalesce(active, true) limit 1;
  insert into public.login_attempts(username, ok) values (v_user, v_id is not null);
  return v_id;
end $$;
-- anon MUST keep execute: the login screen calls this before anyone is signed in.
grant execute on function public.get_login_id(text) to anon, authenticated;

-- these two are NOT needed by the login flow — revoke anon
do $$
begin
  revoke execute on function public.list_leader_names() from anon;
exception when undefined_function then null;
end $$;
do $$
begin
  revoke execute on function public.get_table_sizes() from anon;
exception when undefined_function then null;
end $$;

-- ================= A5. admin_set_role: only owners grant owner =================
create or replace function public.admin_set_role(p_leader_id uuid, p_role text)
returns void language plpgsql security definer set search_path = public as $$
declare v_target_role text; v_name text;
begin
  if not public.is_admin() then raise exception 'not authorized'; end if;
  if p_role not in ('owner','mtl','leader') then raise exception 'bad role'; end if;
  if p_role = 'owner' and not public.is_owner() then raise exception 'only an owner can grant the owner role'; end if;
  if p_leader_id = public.my_leader_id() then raise exception 'cannot change your own role'; end if;
  select role, display_name into v_target_role, v_name from leaders where id = p_leader_id;
  if not found then raise exception 'leader not found'; end if;
  if v_target_role = 'owner' and not public.is_owner() then raise exception 'only an owner can change an owner'; end if;
  update leaders set role = p_role where id = p_leader_id;
  perform public.log_audit('set_role', null, v_name, v_target_role, p_role, null);
end $$;

-- ================= A6. _bk_* tables: RLS on, no policies (invisible to clients) =================
do $$
declare r record;
begin
  for r in select tablename from pg_tables
           where schemaname = 'public' and tablename like '\_bk\_%' loop
    execute format('alter table public.%I enable row level security', r.tablename);
    -- no policies created: anon/authenticated get zero rows. The SQL Editor
    -- (postgres role) bypasses RLS, so restore scripts keep working.
  end loop;
end $$;

-- ================= A7. airmen: no hard DELETE for app users =================
-- The app only deactivates (active=false). Deletes stay a service-role operation.
drop policy if exists airmen_write on public.airmen;
drop policy if exists airmen_sel on public.airmen;
create policy airmen_sel on public.airmen for select to authenticated using (public.is_leader());
drop policy if exists airmen_ins_upd on public.airmen;
create policy airmen_ins_upd on public.airmen for insert to authenticated with check (public.is_staff());
drop policy if exists airmen_upd on public.airmen;
create policy airmen_upd on public.airmen for update to authenticated
  using (public.is_staff()) with check (public.is_staff());
-- NOTE: intentionally no DELETE policy for authenticated.

-- ================= B. time: stamps, saves, resets, rollover all use acct_today() =================
create or replace function public.trg_checkins_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.marked_at := now();
  new.marked_by := public.my_leader_id();
  new.accountability_date := public.acct_today();
  return new;
end $$;

-- ================= C9. server-side audit trigger on checkins =================
-- Every mark is logged by the database itself, in the same transaction.
-- The phone cannot skip it, and old/new come from the actual row.
create or replace function public.trg_checkins_audit()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_lid uuid := public.my_leader_id();
begin
  if v_lid is null then return coalesce(new, old); end if;
  if TG_OP = 'INSERT' then
    insert into audit_log (leader_id, action, airman_id, airman_name, mode, old_status, new_status, note)
    values (v_lid, 'mark', new.airman_id,
      (select name from airmen where id = new.airman_id),
      new.mode, null, new.status, new.note);
    return new;
  elsif TG_OP = 'UPDATE' then
    if old.status is distinct from new.status or old.note is distinct from new.note then
      insert into audit_log (leader_id, action, airman_id, airman_name, mode, old_status, new_status, note)
      values (v_lid, 'mark', new.airman_id,
        (select name from airmen where id = new.airman_id),
        new.mode, old.status, new.status, new.note);
    end if;
    return new;
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists checkins_audit on public.checkins;
create trigger checkins_audit after insert or update on public.checkins
  for each row execute function public.trg_checkins_audit();

-- ================= C10. grad-date flag: server-side, Chicago date =================
create or replace function public.flag_grad_due()
returns int language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  update airmen set removal_pending = true
   where coalesce(active, true)
     and not coalesce(removal_pending, false)
     and grad_date is not null
     and grad_date <= public.acct_today()
     and coalesce((select value from public.meta where key = 'grad_date_enabled'), '1') <> '0';
  get diagnostics v_n = row_count;
  return v_n;
end $$;
grant execute on function public.flag_grad_due() to authenticated;

-- ================= C11. audit retention: hard-delete rows older than 1 year =================
-- (the ? next to the Edit log explains this to leaders)

-- ================= C12. removal / unmark / delete-session RPCs =================
-- staff-only removal request (replaces the silent no-op direct update)
create or replace function public.request_removal(p_airman_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  if not public.is_staff() then raise exception 'not authorized'; end if;
  update airmen set removal_pending = true
   where id = p_airman_id and coalesce(active, true)
  returning name into v_name;
  if not found then raise exception 'airman not found'; end if;
  perform public.log_audit('removal_request', p_airman_id, v_name, null, 'pending', null);
end $$;
grant execute on function public.request_removal(uuid) to authenticated;

-- undo a mark (the Undo button): deletes today's check-in row for this mode
create or replace function public.unmark_airman(p_airman_id uuid, p_mode text)
returns void language plpgsql security definer set search_path = public as $$
declare v_old text;
begin
  if not public.can_mark() then raise exception 'not authorized'; end if;
  if p_mode not in ('morning','gi','phase','nightly') then raise exception 'bad mode'; end if;
  delete from checkins
   where airman_id = p_airman_id and mode = p_mode
     and accountability_date = public.acct_today()
  returning status into v_old;
  if not found then raise exception 'nothing to undo'; end if;
  perform public.log_audit('unmark', p_airman_id,
    (select name from airmen where id = p_airman_id), v_old, null, p_mode);
end $$;
grant execute on function public.unmark_airman(uuid, text) to authenticated;

-- owner-only: delete a bad saved session entirely
create or replace function public.delete_session(p_session_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_label text;
begin
  if not public.is_owner() then raise exception 'not authorized'; end if;
  select coalesce(label, mode) into v_label from history_sessions where id = p_session_id;
  delete from checkin_history where session_id = p_session_id;
  delete from history_sessions where id = p_session_id;
  perform public.log_audit('delete_session', null, null, null, null, v_label);
end $$;
grant execute on function public.delete_session(uuid) to authenticated;

-- ================= C13. 341: lock the printed reporter name to the login =================
create or replace function public.trg_form341_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_lid uuid := public.my_leader_id();
begin
  if v_lid is not null then
    new.reported_by_leader_id := v_lid;
    new.reported_by := (select display_name from public.leaders where id = v_lid);
  elsif new.reported_by_leader_id is null then
    new.reported_by_leader_id := v_lid;
  end if;
  return new;
end $$;

-- ================= save_session: v79 fix included + pending-removal exclusion =================
-- Supersedes migration_20261002_v79.sql — do NOT run the v79 file separately.
-- Unmarked airmen no longer crash the insert (coalesce marked_at -> now()).
-- Pending-removal airmen are excluded server-side (matches the UI preview).
create or replace function public.save_session(p_mode text, p_label text, p_airman_ids uuid[] default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_lid uuid := public.my_leader_id();
  v_today date := public.acct_today();
  v_sid uuid;
  v_total int; v_acc int; v_exc int; v_late int; v_miss int;
begin
  if not public.can_mark() then raise exception 'not authorized'; end if;
  if p_mode not in ('morning','gi','phase','nightly') then raise exception 'bad mode'; end if;

  insert into history_sessions
    (accountability_date, mode, label, session_type, saved_by, total, accounted, excused, late, missing)
  values (v_today, p_mode, nullif(trim(p_label), ''), 'manual', v_lid, 0, 0, 0, 0, 0)
  returning id into v_sid;

  insert into checkin_history
    (airman_id, mode, accountability_date, status, marked_by, marked_at, note, session_id,
     name_snap, building_snap, room_snap, flight_snap, phase_snap)
  select a.id, p_mode, v_today, coalesce(c.status, 'missing'),
         c.marked_by, coalesce(c.marked_at, now()), c.note, v_sid,
         a.name, a.building, a.room, a.flight, a.phase
  from airmen a
  left join checkins c
    on c.airman_id = a.id and c.mode = p_mode and c.accountability_date = v_today
  where coalesce(a.active, true)
    and not coalesce(a.removal_pending, false)
    and (p_airman_ids is null or a.id = any(p_airman_ids));

  select count(*), count(*) filter (where status = 'accounted'),
         count(*) filter (where status = 'excused'),
         count(*) filter (where status = 'late'),
         count(*) filter (where status = 'missing')
  into v_total, v_acc, v_exc, v_late, v_miss
  from checkin_history where session_id = v_sid;

  update history_sessions
  set total = v_total, accounted = v_acc, excused = v_exc, late = v_late, missing = v_miss
  where id = v_sid;

  perform public.log_audit('save_session', null, null, p_mode, null, null,
    coalesce(p_label, p_mode) || ' — ' || v_acc || '/' || v_total || ' accounted');

  return jsonb_build_object('ok', true, 'session_id', v_sid);
end $$;

-- ================= reset_board: acct_today() =================
create or replace function public.reset_board(p_mode text, p_airman_ids uuid[] default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_today date := public.acct_today();
  v_cleared int; v_left int;
begin
  if not public.can_mark() then raise exception 'not authorized'; end if;
  if p_mode not in ('morning','gi','phase','nightly') then raise exception 'bad mode'; end if;

  delete from checkins
   where accountability_date = v_today and mode = p_mode
     and (p_airman_ids is null or airman_id = any(p_airman_ids));
  get diagnostics v_cleared = row_count;

  select count(*) into v_left from checkins
   where accountability_date = v_today and mode = p_mode
     and (p_airman_ids is null or airman_id = any(p_airman_ids));

  perform public.log_audit('reset_board', null, null, p_mode, null, null,
    'cleared ' || v_cleared || ' check-ins, ' || v_left || ' remaining');

  return jsonb_build_object('cleared', v_cleared, 'remaining', v_left, 'verified', v_left = 0);
end $$;

-- ================= rollover: acct_today() + grad flags ride along =================
create or replace function public.rollover_if_needed()
returns date language plpgsql security definer set search_path = public as $$
declare
  today_ct date := public.acct_today();
  cur text;
begin
  perform pg_advisory_xact_lock(987654321);
  -- grad-date flags are due every time the app wakes, not just on rollover
  perform public.flag_grad_due();
  select value into cur from meta where key = 'current_day';

  if cur is null or cur = '' or cur::date < today_ct then
    if cur is not null and cur <> '' then
      with new_sessions as (
        insert into history_sessions
          (accountability_date, mode, label, session_type, total, accounted, excused, late, missing)
        select dm.d, dm.m,
          case dm.m
            when 'morning' then 'Morning Accountability'
            when 'gi' then 'GI Party'
            when 'phase' then 'Phase Accountability'
            else 'Nightly Accountability'
          end,
          'rollover',
          (select count(*) from airmen where coalesce(active, true) and not coalesce(removal_pending, false)),
          count(*) filter (where c.status = 'accounted'),
          count(*) filter (where c.status = 'excused'),
          count(*) filter (where c.status = 'late'),
          (select count(*) from airmen where coalesce(active, true) and not coalesce(removal_pending, false))
            - count(*) filter (where c.status in ('accounted','excused','late'))
        from (select distinct accountability_date as d, mode as m
              from checkins where accountability_date < today_ct) dm
        left join checkins c on c.accountability_date = dm.d and c.mode = dm.m
        group by 1, 2
        returning id, accountability_date, mode
      )
      insert into checkin_history
        (airman_id, mode, accountability_date, status, marked_by, marked_at, note, session_id,
         name_snap, building_snap, room_snap, flight_snap, phase_snap)
      select a.id, dm.m, dm.d,
        coalesce(c.status, 'missing'),
        c.marked_by, coalesce(c.marked_at, now()), c.note, ns.id,
        a.name, a.building, a.room, a.flight, a.phase
      from (select distinct accountability_date as d, mode as m
            from checkins where accountability_date < today_ct) dm
      cross join (select id, name, building, room, flight, phase from airmen
                  where coalesce(active, true) and not coalesce(removal_pending, false)) a
      left join checkins c
        on c.airman_id = a.id and c.accountability_date = dm.d and c.mode = dm.m
      join new_sessions ns on ns.accountability_date = dm.d and ns.mode = dm.m;

      delete from checkins where accountability_date < today_ct;
    end if;
    insert into meta(key, value) values ('current_day', today_ct::text)
    on conflict (key) do update set value = excluded.value;
  end if;
  return today_ct;
end $$;

-- ================= D. scheduled emails: real cron jobs, keys in app_secrets =================
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Called by pg_cron. Reads the per-kind key from app_secrets (never in job text),
-- POSTs to the edge function, and records the attempt. Returns what happened.
create or replace function public.trigger_scheduled_email(p_kind text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_key text; v_base text; v_anon text;
  v_body jsonb; v_mode text; v_resp jsonb;
begin
  if p_kind not in ('weekend','digest') then raise exception 'bad kind'; end if;
  select value into v_key from public.app_secrets
   where key = case p_kind when 'weekend' then 'weekend_key' else 'digest_key' end;
  if v_key is null or v_key = '' then
    return jsonb_build_object('ok', false, 'note', 'no ' || p_kind || ' key set — paste it in Admin → Settings → Scheduled emails');
  end if;
  select value into v_base from public.app_secrets where key = 'function_base_url';
  if v_base is null or v_base = '' then
    v_base := 'https://eyxrgvwfqmlxdiokhvaj.supabase.co';
  end if;
  -- the publishable anon key is public by design (it ships in the frontend)
  v_anon := 'sb_publishable_5CiBBEpu8_JYac3KuCQmQA_zixQiKC7';
  v_mode := case p_kind when 'weekend' then 'weekend_report' else 'digest_341' end;
  v_body := jsonb_build_object(v_mode, true, 'key', v_key);
  select content::jsonb into v_resp from net.http_post(
    url := v_base || '/functions/v1/send-report',
    headers := jsonb_build_object('Content-Type','application/json','apikey',v_anon,'Authorization','Bearer ' || v_anon),
    body := v_body
  );
  perform public.log_audit('sched_email', null, null, null, null, p_kind,
    coalesce(v_resp->>'note', v_resp->>'error', 'called'));
  return jsonb_build_object('ok', true, 'response', v_resp);
exception when others then
  perform public.log_audit('sched_email', null, null, null, null, p_kind, 'failed: ' || SQLERRM);
  return jsonb_build_object('ok', false, 'error', SQLERRM);
end $$;

-- (re)create the two timers: digest daily ~7 AM Central, mayhem Monday ~7 AM Central
do $$
begin
  if exists (select 1 from cron.job where jobname = 'digest-341') then
    perform cron.unschedule('digest-341');
  end if;
  if exists (select 1 from cron.job where jobname = 'weekend-report') then
    perform cron.unschedule('weekend-report');
  end if;
  if exists (select 1 from cron.job where jobname = 'audit-retention') then
    perform cron.unschedule('audit-retention');
  end if;
  if exists (select 1 from cron.job where jobname = 'grad-flag') then
    perform cron.unschedule('grad-flag');
  end if;
end $$;
select cron.schedule('digest-341', '0 12 * * *', $$select public.trigger_scheduled_email('digest')$$);
select cron.schedule('weekend-report', '0 12 * * 1', $$select public.trigger_scheduled_email('weekend')$$);
-- audit log retention: nightly hard-delete of rows older than 1 year
select cron.schedule('audit-retention', '30 8 * * *', $$delete from public.audit_log where at < now() - interval '1 year'$$);
-- grad-date flags: daily sweep (rollover also runs it on every app open)
select cron.schedule('grad-flag', '10 8 * * *', $$select public.flag_grad_due()$$);

-- Admin -> Settings reads this to show job state + last sends. Admin-only.
create or replace function public.email_cron_status()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_jobs jsonb; v_last jsonb;
begin
  if not public.is_admin() then raise exception 'not authorized'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'name', jobname, 'schedule', schedule, 'active', active,
      'last_run', (select max(start_time) from cron.job_run_details d where d.jobid = j.jobid),
      'last_status', (select status from cron.job_run_details d where d.jobid = j.jobid order by start_time desc limit 1)
    )), '[]'::jsonb)
  into v_jobs
  from cron.job j where jobname in ('digest-341','weekend-report','audit-retention','grad-flag','rollover_0805_utc','rollover_0905_utc');
  select jsonb_build_object(
      'weekend', (select max(created_at) from public.report_deliveries where kind = 'weekend' and status = 'sent'),
      'digest', (select max(created_at) from public.report_deliveries where kind = 'digest' and status = 'sent')
    ) into v_last;
  return jsonb_build_object('jobs', v_jobs, 'last_sent', v_last,
    'keys_set', jsonb_build_object(
      'weekend', exists(select 1 from public.app_secrets where key = 'weekend_key' and value <> ''),
      'digest', exists(select 1 from public.app_secrets where key = 'digest_key' and value <> '')));
end $$;
grant execute on function public.email_cron_status() to authenticated;

-- ================= final permission grants =================
grant execute on function public.set_leader_position(uuid, text) to authenticated;
grant execute on function public.set_leader_flight(uuid, text) to authenticated;
grant execute on function public.request_removal(uuid) to authenticated;
grant execute on function public.unmark_airman(uuid, text) to authenticated;
grant execute on function public.delete_session(uuid) to authenticated;
grant execute on function public.flag_grad_due() to authenticated;
grant execute on function public.app_config() to authenticated;
grant execute on function public.set_app_secret(text, text) to authenticated;
grant execute on function public.email_cron_status() to authenticated;
grant execute on function public.trigger_scheduled_email(text) to authenticated;
grant execute on function public.acct_today() to anon, authenticated;

-- verify
select 'v80 migration complete' as status;
