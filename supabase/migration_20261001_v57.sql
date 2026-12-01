-- Delta Flight Tracker — v57: AETC Form 341 table
-- Run once in Supabase → SQL Editor.

create table if not exists form341 (
  id uuid primary key default gen_random_uuid(),
  airman_id uuid references airmen(id) on delete set null,
  last_name text not null default '',
  first_name text not null default '',
  flight text not null default '',
  organization text not null default '315th TRS',
  kind text not null default 'discrepancy',   -- 'discrepancy' | 'excellence'
  incident_date date,
  incident_time text not null default '',
  place text not null default '',
  description text not null default '',
  reported_by text not null default '',
  created_at timestamptz not null default now()
);

alter table form341 enable row level security;
drop policy if exists open_all on form341;
create policy open_all on form341 for all to anon, authenticated using (true) with check (true);

create index if not exists form341_airman_idx on form341(airman_id);
create index if not exists form341_created_idx on form341(created_at desc);

-- wipe the seeded examples later with:  delete from form341;
