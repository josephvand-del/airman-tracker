-- Migration 2026-09-30 (AL tab): rope hierarchy + weekly AL schedule
-- Run once in Supabase SQL Editor.

-- 1) rope + duty position on leaders
alter table leaders add column if not exists rope text;
alter table leaders add column if not exists al_position text;

-- 2) weekly schedule: one row per week (Monday date)
create table if not exists al_schedule_weeks (
  id uuid primary key default gen_random_uuid(),
  week_start date not null unique,
  created_by uuid references leaders(id),
  created_at timestamptz default now()
);

-- 3) weekly schedule: one row per filled slot
create table if not exists al_schedule_slots (
  id uuid primary key default gen_random_uuid(),
  week_id uuid not null references al_schedule_weeks(id) on delete cascade,
  section text not null,
  slot text not null,
  leader_id uuid references leaders(id),
  unique (week_id, section, slot)
);

-- 4) same open access as the other tables (the app handles permissions)
alter table al_schedule_weeks enable row level security;
drop policy if exists open_all on al_schedule_weeks;
create policy open_all on al_schedule_weeks for all to anon, authenticated using (true) with check (true);
alter table al_schedule_slots enable row level security;
drop policy if exists open_all on al_schedule_slots;
create policy open_all on al_schedule_slots for all to anon, authenticated using (true) with check (true);
