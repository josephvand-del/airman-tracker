-- ============================================================================
-- restore_20261001_v66.sql — NUCLEAR OPTION: undo the v66 cutover, go back to v65
--
-- Run ONLY if the cutover went wrong and you want the old app back.
-- Requires: backup_20261001_v66.sql was run BEFORE the cutover.
--
-- WHAT IT DOES:
--   1. Removes the v66 triggers, functions, policies, cron jobs, and columns
--   2. Re-adds the old credential columns (password_hash, is_admin, ...)
--   3. Restores every table's data from the _bk_* snapshots
--   4. Re-opens the old permissive RLS policies (v65 needs them)
-- After this, redeploy the v65 frontend zip and you're back where you started.
-- ============================================================================

-- ---------- 1. remove v66 triggers ----------
drop trigger if exists checkins_stamp on public.checkins;
drop trigger if exists form341_stamp on public.form341;
drop trigger if exists audit_stamp on public.audit_log;

-- ---------- 2. remove v66 functions ----------
drop function if exists public.my_leader_id();
drop function if exists public.is_leader();
drop function if exists public.is_admin();
drop function if exists public.is_owner();
drop function if exists public.is_staff();
drop function if exists public.my_rope();
drop function if exists public.can_mark();
drop function if exists public.can_schedule();
drop function if exists public.trg_checkins_stamp();
drop function if exists public.trg_form341_stamp();
drop function if exists public.trg_audit_stamp();
drop function if exists public.log_audit(text, uuid, text, text, text, text, text);
drop function if exists public.save_session(text, text, uuid[]);
drop function if exists public.reset_board(text, uuid[]);
drop function if exists public.set_leader_rope(uuid, text);
drop function if exists public.admin_set_role(uuid, text);
drop function if exists public.schedule_ensure_week(date);
drop function if exists public.schedule_generate(uuid, jsonb);
drop function if exists public.rollover_if_needed();
drop function if exists public.list_leader_names();

-- ---------- 3. remove v66 cron jobs ----------
do $$
begin
  if exists (select 1 from cron.job where jobname = 'rollover_0805_utc') then
    perform cron.unschedule('rollover_0805_utc');
  end if;
  if exists (select 1 from cron.job where jobname = 'rollover_0905_utc') then
    perform cron.unschedule('rollover_0905_utc');
  end if;
end $$;

-- ---------- 4. drop v66 policies, restore the old open ones ----------
do $$
declare
  t text;
  p text;
begin
  foreach t in array array[
    'airmen','leaders','checkins','checkin_history','history_sessions',
    'audit_log','meta','locations','al_schedule_weeks','al_schedule_slots',
    'form341'
  ]
  loop
    foreach p in array array[
      'airmen_sel','airmen_write','leaders_sel','leaders_write',
      'checkins_sel','checkins_ins','checkins_upd',
      'checkin_history_sel','history_sessions_sel',
      'audit_log_sel','audit_log_ins',
      'form341_sel','form341_ins','form341_write','form341_del',
      'meta_all','locations_sel','locations_write',
      'sched_weeks_sel','sched_weeks_write','sched_slots_sel','sched_slots_write',
      'report_deliveries_sel','open_all'
    ]
    loop
      execute format('drop policy if exists %I on public.%I', p, t);
    end loop;
    -- v65's original policy: wide open
    execute format('create policy open_all on public.%I for all using (true) with check (true)', t);
  end loop;
end $$;

-- ---------- 5. drop v66 columns ----------
alter table public.leaders drop column if exists auth_user_id;
alter table public.leaders drop constraint if exists leaders_role_chk;
alter table public.leaders drop constraint if exists leaders_rope_chk;
alter table public.checkin_history drop column if exists name_snap;
alter table public.checkin_history drop column if exists building_snap;
alter table public.checkin_history drop column if exists room_snap;
alter table public.checkin_history drop column if exists flight_snap;
alter table public.checkin_history drop column if exists phase_snap;
alter table public.checkin_history drop constraint if exists checkin_history_status_chk;
alter table public.history_sessions drop column if exists session_type;
alter table public.history_sessions drop column if exists saved_by;
alter table public.history_sessions drop column if exists saved_at;
alter table public.history_sessions drop constraint if exists history_sessions_type_chk;
alter table public.form341 drop column if exists reported_by_leader_id;
-- report_deliveries didn't exist in v65; drop it if the v66 migration created it
drop table if exists public.report_deliveries;

-- ---------- 6. re-add the old credential columns ----------
alter table public.leaders add column if not exists password_hash text;
alter table public.leaders add column if not exists is_admin boolean not null default false;
alter table public.leaders add column if not exists must_change_password boolean not null default true;

-- ---------- 7. wipe current data (children before parents) ----------
delete from public.checkin_history;
delete from public.checkins;
delete from public.audit_log;
delete from public.form341;
delete from public.al_schedule_slots;
delete from public.history_sessions;
delete from public.al_schedule_weeks;
delete from public.leaders;
delete from public.airmen;
delete from public.locations;
delete from public.meta;

-- ---------- 8. restore from snapshots (parents before children) ----------
insert into public.meta select * from _bk_meta;
insert into public.locations select * from _bk_locations;
insert into public.airmen select * from _bk_airmen;
insert into public.leaders
  (id, display_name, password_hash, is_admin, role, rope, al_position,
   flight, phase, building, room, must_change_password, active, created_at)
select id, display_name, password_hash, is_admin, role, rope, al_position,
   flight, phase, building, room, must_change_password, active, created_at
from _bk_leaders;
insert into public.history_sessions
  (id, accountability_date, mode, total, accounted, excused, missing, archived_at, label, late)
select id, accountability_date, mode, total, accounted, excused, missing, archived_at, label, late
from _bk_history_sessions;
insert into public.al_schedule_weeks select * from _bk_sched_weeks;
insert into public.checkin_history
  (id, airman_id, mode, accountability_date, status, marked_by, marked_at, note, session_id)
select id, airman_id, mode, accountability_date, status, marked_by, marked_at, note, session_id
from _bk_checkin_history;
insert into public.checkins select * from _bk_checkins;
insert into public.audit_log select * from _bk_audit_log;
insert into public.form341
  (id, airman_id, last_name, first_name, flight, organization, kind, incident_date,
   incident_time, place, description, reported_by, created_at)
select id, airman_id, last_name, first_name, flight, organization, kind, incident_date,
   incident_time, place, description, reported_by, created_at
from _bk_form341;
insert into public.al_schedule_slots select * from _bk_sched_slots;

-- sanity check
select 'leaders' as t, (select count(*) from leaders) as restored,
       (select count(*) from _bk_leaders) as backup
union all select 'checkin_history', (select count(*) from checkin_history), (select count(*) from _bk_checkin_history)
union all select 'history_sessions', (select count(*) from history_sessions), (select count(*) from _bk_history_sessions);
