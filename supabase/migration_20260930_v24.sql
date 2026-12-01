-- ================= v24 migration (2026-09-30) =================
-- Run this in the Supabase SQL Editor BEFORE deploying the v24 files.
-- Lets one day hold MULTIPLE saved sessions per mode (no more overwrite).

-- 1) Drop the unique constraint on history_sessions(accountability_date, mode).
--    (Finds it by type rather than name, so it works whatever it was called.)
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'history_sessions'::regclass AND contype = 'u'
  LOOP
    EXECUTE 'ALTER TABLE history_sessions DROP CONSTRAINT ' || quote_ident(r.conname);
  END LOOP;
END $$;

-- 2) Link each archived detail row to the exact session it was saved with.
alter table checkin_history
  add column if not exists session_id uuid references history_sessions(id) on delete cascade;
create index if not exists checkin_history_session_idx on checkin_history (session_id);

-- 3) Rollover rewrite (was v22): no more ON CONFLICT (the constraint is gone),
--    and archived detail rows are linked to their new session row.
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
      -- session summary rows: one per (date, mode) with activity.
      -- skips combos already saved (a manual save deletes its checkins, so
      -- this is just belt-and-braces against double archiving).
      with new_sessions as (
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
        where not exists (
          select 1 from history_sessions hs
          where hs.accountability_date = dm.d and hs.mode = dm.m
        )
        group by 1, 2
        returning id, accountability_date, mode
      )
      -- per-airman detail: every active airman archived (untapped = missing),
      -- linked to the session row just created.
      insert into checkin_history (airman_id, mode, accountability_date, status, marked_by, marked_at, note, session_id)
      select a.id, dm.m, dm.d,
        coalesce(c.status, 'missing'),
        c.marked_by, coalesce(c.marked_at, now()), c.note, ns.id
      from (select distinct accountability_date as d, mode as m from checkins where accountability_date < today_ct) dm
      cross join (select id from airmen where active) a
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
