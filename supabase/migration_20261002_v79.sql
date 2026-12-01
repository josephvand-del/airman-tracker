-- ============================================================================
-- migration_20261002_v79.sql
--
-- WHAT IT DOES:
--   Fixes save_session: unmarked airmen caused
--   'null value in column "marked_at" violates not-null constraint'
--   because the LEFT JOIN produces NULL marked_at for never-marked airmen.
--   Now uses coalesce(c.marked_at, now()).
-- ============================================================================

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
         c.marked_by, coalesce(c.marked_at, now()), c.note, v_sid,
         a.name, a.building, a.room, a.flight, a.phase
  from airmen a
  left join checkins c
    on c.airman_id = a.id and c.mode = p_mode and c.accountability_date = v_today
  where coalesce(a.active, true)
    and (p_airman_ids is null or a.id = any(p_airman_ids));

  -- counts
  select count(*), count(*) filter (where status = 'accounted'),
         count(*) filter (where status = 'excused'),
         count(*) filter (where status = 'late'),
         count(*) filter (where status = 'missing')
  into v_total, v_acc, v_exc, v_late, v_miss
  from checkin_history where session_id = v_sid;

  update history_sessions
  set total = v_total, accounted = v_acc, excused = v_exc, late = v_late, missing = v_miss
  where id = v_sid;

  return jsonb_build_object('ok', true, 'session_id', v_sid);
end $$;
