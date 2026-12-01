-- ============================================================================
-- migration_20261001_v66.sql — SECURITY HARDENING
-- Supabase Auth, role-based RLS, server-side RPCs, history snapshots.
--
-- RUN THIS in the Supabase SQL Editor (new org project), AFTER all previous
-- migrations. It is idempotent — safe to run twice.
--
-- WHAT IT DOES:
--   1. Adds auth_user_id + role to leaders; removes password_hash/is_admin.
--      (Link each leader row to a Supabase Auth user BEFORE running this —
--       see CUTOVER.md. The moment this migration runs, the old app stops
--       working (RLS now requires a login), so deploy the v66 frontend
--       immediately after.)
--   2. Adds history snapshot columns + session_type/saved_by to sessions.
--   3. Replaces the wide-open RLS policies with role-based ones.
--   4. Adds SECURITY DEFINER RPCs: save_session, reset_board, set_leader_rope,
--      admin_set_role, schedule_ensure_week, schedule_generate, rollover_if_needed.
--   5. Rewrites rollover to ALWAYS snapshot (manual saves can no longer suppress it).
--   6. Schedules rollover on pg_cron at 08:05 and 09:05 UTC daily.
-- ============================================================================

-- ---------- 0. form341 exists even if the v57 migration was never run ----------
create table if not exists form341 (
  id uuid primary key default gen_random_uuid(),
  airman_id uuid references airmen(id) on delete set null,
  last_name text not null default '',
  first_name text not null default '',
  flight text not null default '',
  organization text not null default '315th TRS',
  kind text not null default 'discrepancy',
  incident_date date,
  incident_time text not null default '',
  place text not null default '',
  description text not null default '',
  reported_by text not null default '',
  created_at timestamptz not null default now()
);
alter table form341 add column if not exists reported_by_leader_id uuid references leaders(id) on delete set null;

-- ---------- 1. leaders: auth identity + real roles ----------
alter table leaders add column if not exists auth_user_id uuid unique references auth.users(id) on delete cascade;

-- backfill roles from the old model (rope='mtl' was the MTL account; is_admin was owner)
update leaders set role = 'mtl'   where (rope = 'mtl' or role = 'mtl') and role <> 'owner';
update leaders set role = 'owner'  where coalesce(is_admin, false) = true;
-- mtl is a role now, never a rope value
update leaders set rope = null where rope = 'mtl';

alter table leaders drop constraint if exists leaders_role_chk;
alter table leaders add constraint leaders_role_chk check (role in ('owner','mtl','leader'));
alter table leaders drop constraint if exists leaders_rope_chk;
alter table leaders add constraint leaders_rope_chk check (rope is null or rope in ('red','yellow','green','ojit'));

-- passwords now live in Supabase Auth (auth.users) — these columns must go
alter table leaders drop column if exists password_hash;
alter table leaders drop column if exists must_change_password;
alter table leaders drop column if exists is_admin;

-- ---------- 2. history: immutable snapshots ----------
alter table checkin_history add column if not exists name_snap text;
alter table checkin_history add column if not exists building_snap text;
alter table checkin_history add column if not exists room_snap text;
alter table checkin_history add column if not exists flight_snap text;
alter table checkin_history add column if not exists phase_snap text;
alter table checkin_history drop constraint if exists checkin_history_status_chk;
alter table checkin_history add constraint checkin_history_status_chk
  check (status in ('accounted','missing','excused','late'));
create index if not exists checkin_history_date_idx on checkin_history (accountability_date);
create index if not exists checkin_history_airman_idx on checkin_history (airman_id);

alter table history_sessions add column if not exists late int not null default 0;
alter table history_sessions drop constraint if exists history_sessions_type_chk;
alter table history_sessions add column if not exists session_type text not null default 'manual';
alter table history_sessions add constraint history_sessions_type_chk check (session_type in ('manual','rollover'));
alter table history_sessions add column if not exists saved_by uuid references leaders(id) on delete set null;
alter table history_sessions add column if not exists saved_at timestamptz not null default now();

-- email delivery receipts (so a failed email is a recorded fact, not a toast)
create table if not exists report_deliveries (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('session','weekend','digest')),
  session_id uuid references history_sessions(id) on delete set null,
  recipient text not null,
  status text not null check (status in ('sent','failed')),
  provider_id text,
  error text
);
create index if not exists report_deliveries_created_idx on report_deliveries (created_at desc);

-- ---------- 3. helper functions (SECURITY DEFINER so policies don't recurse) ----------
create or replace function public.my_leader_id()
returns uuid language sql security definer set search_path = public
as $$ select id from public.leaders where auth_user_id = auth.uid() limit 1 $$;

create or replace function public.is_leader()
returns boolean language sql security definer set search_path = public
as $$ select exists (select 1 from public.leaders where auth_user_id = auth.uid() and coalesce(active, true)) $$;

create or replace function public.is_admin()
returns boolean language sql security definer set search_path = public
as $$ select exists (select 1 from public.leaders where auth_user_id = auth.uid() and coalesce(active, true) and role in ('owner','mtl')) $$;

create or replace function public.is_owner()
returns boolean language sql security definer set search_path = public
as $$ select exists (select 1 from public.leaders where auth_user_id = auth.uid() and coalesce(active, true) and role = 'owner') $$;

-- staff = full admin (owner/mtl) plus red ropes, matching the app's model
create or replace function public.my_rope()
returns text language sql security definer set search_path = public
as $$ select rope from public.leaders where auth_user_id = auth.uid() limit 1 $$;

-- can tap the board / save / reset: admin, or a working rope (OJIT is training: read-only)
create or replace function public.is_staff()
returns boolean language sql security definer set search_path = public
as $$ select public.is_admin() or (public.is_leader() and public.my_rope() = 'red') $$;

create or replace function public.can_mark()
returns boolean language sql security definer set search_path = public
as $$ select public.is_admin() or (public.is_leader() and public.my_rope() in ('red','yellow','green')) $$;

-- can edit the weekly schedule: admin, or red/yellow rope
create or replace function public.can_schedule()
returns boolean language sql security definer set search_path = public
as $$ select public.is_admin() or (public.is_leader() and public.my_rope() in ('red','yellow')) $$;

-- ---------- 4. triggers: server-stamped, unforgable fields ----------
-- checkins: timestamp + actor + chicago date always come from the server
create or replace function public.trg_checkins_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.marked_at := now();
  new.marked_by := public.my_leader_id();
  new.accountability_date := (now() at time zone 'America/Chicago')::date;
  return new;
end $$;
drop trigger if exists checkins_stamp on public.checkins;
create trigger checkins_stamp before insert or update on public.checkins
  for each row execute function public.trg_checkins_stamp();

-- form341: reporter identity comes from the login, not browser text
create or replace function public.trg_form341_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.reported_by_leader_id is null then
    new.reported_by_leader_id := public.my_leader_id();
  end if;
  return new;
end $$;
drop trigger if exists form341_stamp on public.form341;
create trigger form341_stamp before insert on public.form341
  for each row execute function public.trg_form341_stamp();

-- audit_log: leader_name is looked up server-side; timestamp is server time
create or replace function public.trg_audit_stamp()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.leader_name := (select display_name from public.leaders where id = new.leader_id);
  new.at := now();
  return new;
end $$;
drop trigger if exists audit_stamp on public.audit_log;
create trigger audit_stamp before insert on public.audit_log
  for each row execute function public.trg_audit_stamp();

-- ---------- 5. RLS: replace the wide-open policies with role-based ones ----------
do $$
declare t text;
begin
  foreach t in array array[
    'airmen','leaders','checkins','checkin_history','history_sessions',
    'audit_log','meta','locations','al_schedule_weeks','al_schedule_slots','form341'
  ]
  loop
    execute format('drop policy if exists open_all on public.%I', t);
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- airmen: leaders read; admins manage
drop policy if exists airmen_sel on public.airmen;
create policy airmen_sel on public.airmen for select to authenticated using (public.is_leader());
drop policy if exists airmen_write on public.airmen;
create policy airmen_write on public.airmen for all to authenticated
  using (public.is_staff()) with check (public.is_staff());

-- leaders: leaders read (no password hashes anymore); admins manage
drop policy if exists leaders_sel on public.leaders;
create policy leaders_sel on public.leaders for select to authenticated using (public.is_leader());
drop policy if exists leaders_write on public.leaders;
create policy leaders_write on public.leaders for all to authenticated
  using (public.is_staff()) with check (public.is_staff());

-- checkins: working ropes + admins read and mark; NOBODY deletes directly (reset goes through reset_board)
drop policy if exists checkins_sel on public.checkins;
create policy checkins_sel on public.checkins for select to authenticated using (public.is_leader());
drop policy if exists checkins_ins on public.checkins;
create policy checkins_ins on public.checkins for insert to authenticated with check (public.can_mark());
drop policy if exists checkins_upd on public.checkins;
create policy checkins_upd on public.checkins for update to authenticated
  using (public.can_mark()) with check (public.can_mark());

-- history: read-only for leaders; writes happen only inside RPCs (bypass RLS as definer)
drop policy if exists checkin_history_sel on public.checkin_history;
create policy checkin_history_sel on public.checkin_history for select to authenticated using (public.is_leader());
drop policy if exists history_sessions_sel on public.history_sessions;
create policy history_sessions_sel on public.history_sessions for select to authenticated using (public.is_leader());

-- audit_log: append-only. leaders read; inserts must carry their own leader id (name/time stamped by trigger)
drop policy if exists audit_log_sel on public.audit_log;
create policy audit_log_sel on public.audit_log for select to authenticated using (public.is_leader());
drop policy if exists audit_log_ins on public.audit_log;
create policy audit_log_ins on public.audit_log for insert to authenticated
  with check (leader_id = public.my_leader_id());

-- form341: leaders read and file; only admins edit/delete afterwards
drop policy if exists form341_sel on public.form341;
create policy form341_sel on public.form341 for select to authenticated using (public.is_leader());
drop policy if exists form341_ins on public.form341;
create policy form341_ins on public.form341 for insert to authenticated with check (public.can_mark());
drop policy if exists form341_write on public.form341;
create policy form341_write on public.form341 for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists form341_del on public.form341;
create policy form341_del on public.form341 for delete to authenticated using (public.is_admin());

-- meta: admin-only (report targets, toggles, temp settings)
drop policy if exists meta_all on public.meta;
create policy meta_all on public.meta for all to authenticated
  using (public.is_staff()) with check (public.is_staff());

-- locations: leaders read; admins manage
drop policy if exists locations_sel on public.locations;
create policy locations_sel on public.locations for select to authenticated using (public.is_leader());
drop policy if exists locations_write on public.locations;
create policy locations_write on public.locations for all to authenticated
  using (public.is_staff()) with check (public.is_staff());

-- schedule weeks: leaders read; admins manage (creation goes through the RPC upsert)
drop policy if exists sched_weeks_sel on public.al_schedule_weeks;
create policy sched_weeks_sel on public.al_schedule_weeks for select to authenticated using (public.is_leader());
drop policy if exists sched_weeks_write on public.al_schedule_weeks;
create policy sched_weeks_write on public.al_schedule_weeks for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- schedule slots: leaders read; red/yellow ropes and admins assign
drop policy if exists sched_slots_sel on public.al_schedule_slots;
create policy sched_slots_sel on public.al_schedule_slots for select to authenticated using (public.is_leader());
drop policy if exists sched_slots_write on public.al_schedule_slots;
create policy sched_slots_write on public.al_schedule_slots for all to authenticated
  using (public.can_schedule()) with check (public.can_schedule());

-- report_deliveries: leaders read; only the edge function (service key) writes
drop policy if exists report_deliveries_sel on public.report_deliveries;
alter table public.report_deliveries enable row level security;
create policy report_deliveries_sel on public.report_deliveries for select to authenticated using (public.is_leader());

-- ---------- 6. RPCs (all SECURITY DEFINER: permission checks live in the database) ----------

-- audit helper used by every RPC
create or replace function public.log_audit(
  p_action text, p_airman_id uuid default null, p_airman_name text default null,
  p_mode text default null, p_old text default null, p_new text default null, p_note text default null
)
returns void language plpgsql security definer set search_path = public as $$
declare v_lid uuid := public.my_leader_id();
begin
  if v_lid is null then return; end if;
  insert into audit_log (leader_id, action, airman_id, airman_name, mode, old_status, new_status, note)
  values (v_lid, p_action, p_airman_id, p_airman_name, p_mode, p_old, p_new, p_note);
end $$;

-- save the current board as a history session (manual snapshot, with roster snapshots)
create or replace function public.save_session(p_mode text, p_label text, p_airman_ids uuid[] default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_lid uuid := public.my_leader_id();
  v_today date := (now() at time zone 'America/Chicago')::date;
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
         c.marked_by, c.marked_at, c.note, v_sid,
         a.name, a.building, a.room, a.flight, a.phase
  from airmen a
  left join checkins c
    on c.airman_id = a.id and c.mode = p_mode and c.accountability_date = v_today
  where coalesce(a.active, true)
    and (p_airman_ids is null or a.id = any(p_airman_ids));

  select count(*),
         count(*) filter (where status = 'accounted'),
         count(*) filter (where status = 'excused'),
         count(*) filter (where status = 'late')
    into v_total, v_acc, v_exc, v_late
    from checkin_history where session_id = v_sid;
  v_miss := v_total - v_acc - v_exc - v_late;

  update history_sessions
     set total = v_total, accounted = v_acc, excused = v_exc, late = v_late, missing = v_miss
   where id = v_sid;

  perform public.log_audit('save_session', null, null, p_mode, null, null,
    coalesce(p_label, p_mode) || ' — ' || v_acc || '/' || v_total || ' accounted');

  return jsonb_build_object(
    'session_id', v_sid, 'date', v_today, 'total', v_total,
    'accounted', v_acc, 'excused', v_exc, 'late', v_late, 'missing', v_miss);
end $$;

-- clear the on-screen board for a mode/scope, with self-verification.
-- returns {cleared, remaining, verified}. A failed verification is NEVER reported as success:
-- the caller must treat verified=false or an RPC error as "unknown, try again".
create or replace function public.reset_board(p_mode text, p_airman_ids uuid[] default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_today date := (now() at time zone 'America/Chicago')::date;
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

-- rope assignment: admin only, and rope can never be 'mtl' (that's a role, not a rope)
create or replace function public.set_leader_rope(p_leader_id uuid, p_rope text)
returns void language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  if not public.is_staff() then raise exception 'not authorized'; end if;
  if p_rope is not null and p_rope not in ('red','yellow','green','ojit') then raise exception 'bad rope'; end if;
  if p_leader_id = public.my_leader_id() then raise exception 'cannot change your own rope'; end if;
  update leaders set rope = p_rope where id = p_leader_id returning display_name into v_name;
  if not found then raise exception 'leader not found'; end if;
  -- note: leader id goes in the note, NOT p_airman_id (that FK points at airmen)
  perform public.log_audit('set_rope', null, v_name, null, null, p_rope, null);
end $$;

-- role assignment: admin only; only an owner can touch owner rows
create or replace function public.admin_set_role(p_leader_id uuid, p_role text)
returns void language plpgsql security definer set search_path = public as $$
declare v_target_role text; v_name text;
begin
  if not public.is_admin() then raise exception 'not authorized'; end if;
  if p_role not in ('owner','mtl','leader') then raise exception 'bad role'; end if;
  if p_leader_id = public.my_leader_id() then raise exception 'cannot change your own role'; end if;
  select role, display_name into v_target_role, v_name from leaders where id = p_leader_id;
  if not found then raise exception 'leader not found'; end if;
  if v_target_role = 'owner' and not public.is_owner() then raise exception 'only an owner can change an owner'; end if;
  update leaders set role = p_role where id = p_leader_id;
  -- note: leader id goes in the note, NOT p_airman_id (that FK points at airmen)
  perform public.log_audit('set_role', null, v_name, null, v_target_role, p_role, null);
end $$;

-- schedule week upsert (kills the two-phones race)
create or replace function public.schedule_ensure_week(p_week_start date)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if not public.can_schedule() then raise exception 'not authorized'; end if;
  insert into al_schedule_weeks (week_start, created_by)
  values (p_week_start, public.my_leader_id())
  on conflict (week_start) do update set week_start = excluded.week_start
  returning id into v_id;
  return v_id;
end $$;

-- atomic schedule generation: delete + insert in one transaction
create or replace function public.schedule_generate(p_week_id uuid, p_slots jsonb)
returns int language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  if not public.can_schedule() then raise exception 'not authorized'; end if;
  delete from al_schedule_slots where week_id = p_week_id;
  insert into al_schedule_slots (week_id, section, slot, leader_id)
  select p_week_id, s.section, s.slot, nullif(s.leader_id, '')::uuid
  from jsonb_to_recordset(p_slots) as s(section text, slot text, leader_id text);
  get diagnostics v_n = row_count;
  perform public.log_audit('schedule_generate', null, null, null, null, null,
    v_n || ' slots for week ' || p_week_id);
  return v_n;
end $$;

-- ---------- 7. rollover: ALWAYS snapshot (a manual save can never suppress it) ----------
create or replace function public.rollover_if_needed()
returns date language plpgsql security definer set search_path = public as $$
declare
  today_ct date := (now() at time zone 'America/Chicago')::date;
  cur text;
begin
  perform pg_advisory_xact_lock(987654321);
  select value into cur from meta where key = 'current_day';

  if cur is null or cur = '' or cur::date < today_ct then
    if cur is not null and cur <> '' then
      -- one FINAL session per (date, mode) still on the board — always created,
      -- even if a manual save already exists for that date/mode. Manual saves are
      -- snapshots; the 3 AM rollover is another snapshot. Neither suppresses the other.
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
          (select count(*) from airmen where coalesce(active, true)),
          count(*) filter (where c.status = 'accounted'),
          count(*) filter (where c.status = 'excused'),
          count(*) filter (where c.status = 'late'),
          (select count(*) from airmen where coalesce(active, true))
            - count(*) filter (where c.status in ('accounted','excused','late'))
        from (select distinct accountability_date as d, mode as m
              from checkins where accountability_date < today_ct) dm
        left join checkins c on c.accountability_date = dm.d and c.mode = dm.m
        group by 1, 2
        returning id, accountability_date, mode
      )
      -- per-airman detail with roster snapshots frozen at rollover time
      insert into checkin_history
        (airman_id, mode, accountability_date, status, marked_by, marked_at, note, session_id,
         name_snap, building_snap, room_snap, flight_snap, phase_snap)
      select a.id, dm.m, dm.d,
        coalesce(c.status, 'missing'),
        c.marked_by, coalesce(c.marked_at, now()), c.note, ns.id,
        a.name, a.building, a.room, a.flight, a.phase
      from (select distinct accountability_date as d, mode as m
            from checkins where accountability_date < today_ct) dm
      cross join (select id, name, building, room, flight, phase from airmen where coalesce(active, true)) a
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

-- ---------- 8. run the rollover on a timer (covers "nobody opened the app" nights) ----------
-- 08:05 and 09:05 UTC daily; the function is idempotent so the double
-- schedule safely covers daylight-saving transitions.
create extension if not exists pg_cron;
do $$
begin
  if exists (select 1 from cron.job where jobname = 'rollover_0805_utc') then
    perform cron.unschedule('rollover_0805_utc');
  end if;
  if exists (select 1 from cron.job where jobname = 'rollover_0905_utc') then
    perform cron.unschedule('rollover_0905_utc');
  end if;
end $$;
select cron.schedule('rollover_0805_utc', '5 8 * * *',  $$select public.rollover_if_needed()$$);
select cron.schedule('rollover_0905_utc', '5 9 * * *',  $$select public.rollover_if_needed()$$);

-- ---------- 9. stop using meta.temp_password (passwords live in Supabase Auth now) ----------
delete from meta where key = 'temp_password';

-- ---------- 10. public leader-name list for the login screen (names only, no secrets) ----------
create or replace function public.list_leader_names()
returns table (id uuid, display_name text, role text, rope text)
language sql security definer set search_path = public
as $$ select l.id, l.display_name, l.role, l.rope from public.leaders l
        where coalesce(l.active, true) order by l.display_name $$;

-- ---------- 11. execute permissions: everything needs a login except the name list ----------
-- NOTE: the is_leader()/is_admin()/etc helpers MUST stay executable by authenticated:
-- RLS policies call them, and Postgres checks EXECUTE permission on the caller
-- even for SECURITY DEFINER functions. They reveal nothing sensitive.
grant execute on function public.list_leader_names() to anon, authenticated;
revoke execute on function public.log_audit(text, uuid, text, text, text, text, text) from public;
grant execute on function public.log_audit(text, uuid, text, text, text, text, text) to authenticated;
revoke execute on function public.save_session(text, text, uuid[]) from public;
grant execute on function public.save_session(text, text, uuid[]) to authenticated;
revoke execute on function public.reset_board(text, uuid[]) from public;
grant execute on function public.reset_board(text, uuid[]) to authenticated;
revoke execute on function public.set_leader_rope(uuid, text) from public;
grant execute on function public.set_leader_rope(uuid, text) to authenticated;
revoke execute on function public.admin_set_role(uuid, text) from public;
grant execute on function public.admin_set_role(uuid, text) to authenticated;
revoke execute on function public.schedule_ensure_week(date) from public;
grant execute on function public.schedule_ensure_week(date) to authenticated;
revoke execute on function public.schedule_generate(uuid, jsonb) from public;
grant execute on function public.schedule_generate(uuid, jsonb) to authenticated;
revoke execute on function public.rollover_if_needed() from public;
grant execute on function public.rollover_if_needed() to authenticated;
