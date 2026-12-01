-- Migration 2026-09-30 (locations): managed building/location list for the GI party filter
-- Run once in Supabase SQL Editor.

create table if not exists locations (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  active boolean not null default true,
  created_at timestamptz default now()
);

alter table locations enable row level security;
drop policy if exists open_all on locations;
create policy open_all on locations for all to anon, authenticated using (true) with check (true);

-- seed from buildings already on the roster, plus off-base housing
insert into locations (name)
select distinct building from airmen where building is not null and building <> ''
on conflict (name) do nothing;

insert into locations (name) values ('Off Base Housing')
on conflict (name) do nothing;
