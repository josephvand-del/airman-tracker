-- =============================================================
-- Airmen Accountability Tracker — v22 migration (cumulative: includes v21)
-- Run ONCE in Supabase: SQL Editor > New query > paste > Run
-- Do this BEFORE deploying the v22 frontend.
-- =============================================================

-- 1) v21: leader flight column (idempotent)
alter table leaders add column if not exists flight text;

-- 2) v22: allow the 'late' status on live check-ins
alter table checkins drop constraint if exists checkins_status_check;
alter table checkins add check (status in ('accounted','missing','excused','late'));

-- 3) v22: late count on archived sessions
alter table history_sessions add column if not exists late int not null default 0;

-- 4) v22: let a leader be removed even if they own schedule slots/weeks
alter table al_schedule_slots drop constraint if exists al_schedule_slots_leader_id_fkey;
alter table al_schedule_slots add constraint al_schedule_slots_leader_id_fkey
  foreign key (leader_id) references leaders(id) on delete set null;
alter table al_schedule_weeks drop constraint if exists al_schedule_weeks_created_by_fkey;
alter table al_schedule_weeks add constraint al_schedule_weeks_created_by_fkey
  foreign key (created_by) references leaders(id) on delete set null;

-- 5) v22: FIXED rollover — archives EVERY active airman per (date, mode).
--    Untapped airmen are archived as 'missing' (they used to vanish from history).
--    Also counts 'late' separately.
create or replace function rollover_if_needed()
returns date
language plpgsql
as $$
declare
  today_ct date := (now() at time zone 'America/Chicago')::date;
  cur text;
begin
  perform pg_advisory_xact_lock(987654321);
  select value into cur from meta where key = 'current_day';
  if cur is null or cur = '' or cur::date < today_ct then
    if cur is not null and cur <> '' then
      -- per-airman detail: one row per active airman per (date, mode) that had activity.
      -- NOTE: only (date, mode) combos with at least one checkin are archived — a mode
      -- nobody opened that day gets NO rows (archiving it would fake 100 'missing').
      -- Untapped airmen within an archived session are stored as 'missing'.
      insert into checkin_history (airman_id, mode, accountability_date, status, marked_by, marked_at, note)
      select a.id, dm.m, dm.d,
        coalesce(c.status, 'missing'),
        c.marked_by, coalesce(c.marked_at, now()), c.note
      from (select distinct accountability_date as d, mode as m from checkins where accountability_date < today_ct) dm
      cross join (select id from airmen where active) a
      left join checkins c
        on c.airman_id = a.id and c.accountability_date = dm.d and c.mode = dm.m;
      -- session summary row
      insert into history_sessions (accountability_date, mode, total, accounted, excused, late, missing)
      select dm.d, dm.m,
        (select count(*) from airmen where active),
        count(*) filter (where c.status = 'accounted'),
        count(*) filter (where c.status = 'excused'),
        count(*) filter (where c.status = 'late'),
        (select count(*) from airmen where active)
          - count(*) filter (where c.status in ('accounted','excused','late'))
      from (select distinct accountability_date as d, mode as m from checkins where accountability_date < today_ct) dm
      left join checkins c on c.accountability_date = dm.d and c.mode = dm.m
      group by 1, 2
      on conflict (accountability_date, mode) do nothing;
      delete from checkins where accountability_date < today_ct;
    end if;
    insert into meta(key, value) values ('current_day', today_ct::text)
    on conflict (key) do update set value = excluded.value;
  end if;
  return today_ct;
end $$;
