-- ============================================================
-- Airmen Accountability Tracker — migration 2026-09-30
-- Run this ONCE in Supabase: SQL Editor → paste → Run.
-- (If you installed schema.sql fresh after 2026-09-30, you
-- already have all of this — skip this file.)
-- ============================================================

-- 1) Excuse reasons survive the 3am archive
alter table checkin_history add column if not exists note text;

-- 2) Morning accountability flights (Alpha / Bravo / Charlie / Delta)
alter table airmen add column if not exists flight text;

-- 3) Leader hierarchy: 'owner' > 'mtl' > 'leader'
alter table leaders add column if not exists role text not null default 'leader';
update leaders set role = 'owner' where display_name = 'Admin' and role = 'leader';

-- 4) Rollover now archives the note (excuse reason) too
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
      insert into history_sessions (accountability_date, mode, total, accounted, excused, missing)
      select dates.d, modes.m,
        (select count(*) from airmen where active),
        count(*) filter (where c.status = 'accounted'),
        count(*) filter (where c.status = 'excused'),
        (select count(*) from airmen where active)
          - count(*) filter (where c.status in ('accounted','excused'))
      from (select distinct accountability_date as d from checkins where accountability_date < today_ct) dates
      cross join (values ('morning'),('gi')) as modes(m)
      left join checkins c on c.accountability_date = dates.d and c.mode = modes.m
      group by 1, 2
      on conflict (accountability_date, mode) do nothing;
      insert into checkin_history (airman_id, mode, accountability_date, status, marked_by, marked_at, note)
      select airman_id, mode, accountability_date, status, marked_by, marked_at, note
      from checkins where accountability_date < today_ct;
      delete from checkins where accountability_date < today_ct;
    end if;
    insert into meta(key, value) values ('current_day', today_ct::text)
    on conflict (key) do update set value = excluded.value;
  end if;
  return today_ct;
end $$;
