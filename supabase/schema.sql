-- =============================================================
-- Airmen Accountability Tracker — Supabase/Postgres schema
-- Run once in Supabase: SQL Editor > New query > paste > Run
--
-- ⚠️  SECURITY WARNING: this file's RLS policies are wide open by design
-- (open_all). You MUST run migration_20261001_v66.sql (and then the latest
-- migration_*.sql) IMMEDIATELY after this file, or your database — roster
-- names, rooms, leader accounts — is publicly readable AND writable.
-- Never leave a project sitting on schema.sql alone.
-- =============================================================

-- ---------- tables ----------
create table if not exists airmen (
  id uuid primary key default gen_random_uuid(),
  building text not null,
  room text not null,
  name text not null,
  flight text,                       -- Alpha / Bravo / Charlie / Delta (morning accountability)
  phase text,                        -- 1 | 2 | 3 (phase accountability tab)
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table if not exists leaders (
  id uuid primary key default gen_random_uuid(),
  display_name text not null unique,
  password_hash text not null,
  is_admin boolean not null default false,
  role text not null default 'leader',  -- owner > mtl > leader
  rope text,                            -- red | yellow | green (AL hierarchy)
  al_position text,                     -- duty title, e.g. 'Scheduling & Accountability Lead'
  flight text,                          -- Alpha | Bravo | Charlie | Delta (for schedule auto-fill)
  phase text,                           -- 1 | 2 | 3 (phase accountability tab)
  building text,                        -- dorm building, e.g. '238'
  room text,                            -- dorm room, e.g. '123A'
  must_change_password boolean not null default true,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table if not exists checkins (
  airman_id uuid not null references airmen(id) on delete cascade,
  mode text not null check (mode in ('morning','gi','phase','nightly')),
  accountability_date date not null,
  status text not null check (status in ('accounted','missing','excused')),
  marked_by uuid references leaders(id) on delete set null,
  marked_at timestamptz not null default now(),
  note text,
  primary key (airman_id, mode, accountability_date)
);
create table if not exists checkin_history (
  id uuid primary key default gen_random_uuid(),
  airman_id uuid not null references airmen(id) on delete cascade,
  mode text not null,
  accountability_date date not null,
  status text not null,
  marked_by uuid references leaders(id) on delete set null,
  marked_at timestamptz not null,
  note text
);
create index if not exists checkin_history_airman_idx on checkin_history (airman_id, accountability_date desc);
create table if not exists history_sessions (
  id uuid primary key default gen_random_uuid(),
  accountability_date date not null,
  mode text not null,
  total int not null,
  accounted int not null,
  excused int not null,
  missing int not null,
  archived_at timestamptz not null default now(),
  label text, -- v39: e.g. "239 / Alpha / Phase 1" for custom filter saves
  unique (accountability_date, mode)
);
create table if not exists audit_log (
  id uuid primary key default gen_random_uuid(),
  at timestamptz not null default now(),
  leader_id uuid references leaders(id) on delete set null,
  leader_name text not null,
  action text not null,
  airman_id uuid references airmen(id) on delete set null,
  airman_name text,
  mode text,
  old_status text,
  new_status text,
  note text
);
create index if not exists audit_log_at_idx on audit_log (at desc);
create table if not exists meta (
  key text primary key,
  value text not null
);
-- AL weekly schedule (AL tab)
create table if not exists al_schedule_weeks (
  id uuid primary key default gen_random_uuid(),
  week_start date not null unique,
  created_by uuid references leaders(id),
  created_at timestamptz default now()
);
create table if not exists al_schedule_slots (
  id uuid primary key default gen_random_uuid(),
  week_id uuid not null references al_schedule_weeks(id) on delete cascade,
  section text not null,
  slot text not null,
  leader_id uuid references leaders(id),
  unique (week_id, section, slot)
);
-- managed locations (buildings) for the GI party filter; admin adds new ones
create table if not exists locations (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  active boolean not null default true,
  created_at timestamptz default now()
);

-- ---------- 3am America/Chicago rollover ----------
-- Called by the app on every load. Archives the old day into history,
-- wipes current statuses. Advisory lock keeps it safe when many
-- phones open the app at the same time.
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

-- ---------- row level security ----------
-- The app gates access with the leader login; the share link itself
-- must stay within the flight.
alter table airmen enable row level security;
drop policy if exists open_all on airmen;
create policy open_all on airmen for all to anon, authenticated using (true) with check (true);
alter table leaders enable row level security;
drop policy if exists open_all on leaders;
create policy open_all on leaders for all to anon, authenticated using (true) with check (true);
alter table checkins enable row level security;
drop policy if exists open_all on checkins;
create policy open_all on checkins for all to anon, authenticated using (true) with check (true);
alter table checkin_history enable row level security;
drop policy if exists open_all on checkin_history;
create policy open_all on checkin_history for all to anon, authenticated using (true) with check (true);
alter table history_sessions enable row level security;
drop policy if exists open_all on history_sessions;
create policy open_all on history_sessions for all to anon, authenticated using (true) with check (true);
alter table audit_log enable row level security;
drop policy if exists open_all on audit_log;
create policy open_all on audit_log for all to anon, authenticated using (true) with check (true);
alter table meta enable row level security;
drop policy if exists open_all on meta;
create policy open_all on meta for all to anon, authenticated using (true) with check (true);
alter table al_schedule_weeks enable row level security;
drop policy if exists open_all on al_schedule_weeks;
create policy open_all on al_schedule_weeks for all to anon, authenticated using (true) with check (true);
alter table al_schedule_slots enable row level security;
drop policy if exists open_all on al_schedule_slots;
create policy open_all on al_schedule_slots for all to anon, authenticated using (true) with check (true);
alter table locations enable row level security;
drop policy if exists open_all on locations;
create policy open_all on locations for all to anon, authenticated using (true) with check (true);

-- ---------- seed: roster ----------
insert into airmen (building, room, name) values ('238', '301', 'Ovalles Blanco, Luna Francessca');
insert into airmen (building, room, name) values ('238', '302', 'Shortes, Selina');
insert into airmen (building, room, name) values ('238', '308', 'Southern, James');
insert into airmen (building, room, name) values ('238', '308', 'Thakkar, Vihan');
insert into airmen (building, room, name) values ('238', '309', 'Colas, Galvan');
insert into airmen (building, room, name) values ('238', '311', 'Valencia, Joshua');
insert into airmen (building, room, name) values ('238', '312', 'Moss, Ryland');
insert into airmen (building, room, name) values ('238', '314', 'Ragaglia, Anthony');
insert into airmen (building, room, name) values ('238', '314', 'Yates, Bryson');
insert into airmen (building, room, name) values ('238', '324', 'Kim, Bryan');
insert into airmen (building, room, name) values ('239', '101', 'Teran, Jasmin');
insert into airmen (building, room, name) values ('239', '102', 'Treiber, Janelle Marie P');
insert into airmen (building, room, name) values ('239', '108', 'Gorman, Andrew A');
insert into airmen (building, room, name) values ('239', '108', 'Grant, Tucker P');
insert into airmen (building, room, name) values ('239', '109', 'Hartup, Parker J');
insert into airmen (building, room, name) values ('239', '109', 'Jeffers, Luke S');
insert into airmen (building, room, name) values ('239', '110', 'Powers, Reed Michael');
insert into airmen (building, room, name) values ('239', '110', 'Shepherd, Maxwell');
insert into airmen (building, room, name) values ('239', '111', 'Pacada, Peter');
insert into airmen (building, room, name) values ('239', '112', 'Jimenez, Alfredo D');
insert into airmen (building, room, name) values ('239', '112', 'Meier, Benaiah J');
insert into airmen (building, room, name) values ('239', '113', 'Mitchell, Kane T');
insert into airmen (building, room, name) values ('239', '113', 'Mottola, Jack A');
insert into airmen (building, room, name) values ('239', '114', 'Rein, Anthony T');
insert into airmen (building, room, name) values ('239', '114', 'Richard, Alec J');
insert into airmen (building, room, name) values ('239', '115', 'Rupprecht, Liam A');
insert into airmen (building, room, name) values ('239', '115', 'Seldon, Keith D');
insert into airmen (building, room, name) values ('239', '116', 'Strahle, Benjamin L');
insert into airmen (building, room, name) values ('239', '116', 'Turner, Nicholas W');
insert into airmen (building, room, name) values ('239', '117', 'Williams, Joseph F');
insert into airmen (building, room, name) values ('239', '117', 'Wilson, Jamarrian M');
insert into airmen (building, room, name) values ('239', '118', 'Fullenkamp, Elizabeth J');
insert into airmen (building, room, name) values ('239', '118', 'Garcia, Ashley L');
insert into airmen (building, room, name) values ('239', '119', 'Calvosthein, Ashley Sophie');
insert into airmen (building, room, name) values ('239', '119', 'Castillo, Vanessa Nmi');
insert into airmen (building, room, name) values ('239', '121', 'Robinson, Tyler');
insert into airmen (building, room, name) values ('239', '121', 'Valoroso, Angelo');
insert into airmen (building, room, name) values ('239', '122', 'Kidd, Jose Meno');
insert into airmen (building, room, name) values ('239', '122', 'Moran, Corbin William');
insert into airmen (building, room, name) values ('239', '123', 'Taylor, Neely Grace');
insert into airmen (building, room, name) values ('239', '123', 'Vance, Presley Taryk');
insert into airmen (building, room, name) values ('239', '124', 'Undhjem, Brekkyn');
insert into airmen (building, room, name) values ('239', '124', 'Wawryniuk, Wiktoria Helena');
insert into airmen (building, room, name) values ('239', '201', 'Levy, Delrene Ameika');
insert into airmen (building, room, name) values ('239', '201', 'Maples, Abigail Tommy');
insert into airmen (building, room, name) values ('239', '202', 'Prince, Christina Nicole');
insert into airmen (building, room, name) values ('239', '202', 'Silva, Emily');
insert into airmen (building, room, name) values ('239', '203', 'Muniz, Landon Daniel');
insert into airmen (building, room, name) values ('239', '203', 'Nash, Bentley David');
insert into airmen (building, room, name) values ('239', '204', 'Hemker, Luke');
insert into airmen (building, room, name) values ('239', '204', 'Horten, Jacob C');
insert into airmen (building, room, name) values ('239', '212', 'Bryant, Lauren S');
insert into airmen (building, room, name) values ('239', '212', 'Callahan, Kassidy J');
insert into airmen (building, room, name) values ('239', '213', 'Lopez, Catelyn S');
insert into airmen (building, room, name) values ('239', '213', 'Mcdonald, Erin M');
insert into airmen (building, room, name) values ('239', '216', 'Ortiz, Eden M');
insert into airmen (building, room, name) values ('239', '216', 'Stoffels, Alexandria L');
insert into airmen (building, room, name) values ('239', '217', 'Strong, Alexia L');
insert into airmen (building, room, name) values ('239', '217', 'Trapasso, Sophia C');
insert into airmen (building, room, name) values ('239', '218', 'Jerome, Cameron');
insert into airmen (building, room, name) values ('239', '218', 'Klinck, Gavin F');
insert into airmen (building, room, name) values ('239', '219', 'Le, Tai I');
insert into airmen (building, room, name) values ('239', '219', 'Lemos, Luke A');
insert into airmen (building, room, name) values ('239', '301', 'Almatiin Cotton, Amir Jabril');
insert into airmen (building, room, name) values ('239', '301', 'Leyco, Joshua');
insert into airmen (building, room, name) values ('239', '302', 'Morton, Jessie');
insert into airmen (building, room, name) values ('239', '303', 'Keoheuangpraseuth, Anya');
insert into airmen (building, room, name) values ('239', '303', 'Tugaoen, Taylor Anne K');
insert into airmen (building, room, name) values ('239', '304', 'Diaz Rivera, Valerie');
insert into airmen (building, room, name) values ('239', '304', 'Lott, Toni');
insert into airmen (building, room, name) values ('239', '308', 'Sullivan, Jackson');
insert into airmen (building, room, name) values ('239', '308', 'Vaughn, Josiah');
insert into airmen (building, room, name) values ('239', '309', 'Hurrell, Javemanuel');
insert into airmen (building, room, name) values ('239', '309', 'Johnson, James');
insert into airmen (building, room, name) values ('239', '310', 'Pedroso Diaz, George');
insert into airmen (building, room, name) values ('239', '310', 'Reynolds, Joshua S');
insert into airmen (building, room, name) values ('239', '311', 'Snellings, Chase A');
insert into airmen (building, room, name) values ('239', '311', 'Spangler, Wyatt A');
insert into airmen (building, room, name) values ('239', '312', 'Clare, Davon R');
insert into airmen (building, room, name) values ('239', '313', 'Do, Andy');
insert into airmen (building, room, name) values ('239', '313', 'Patton, Joshua');
insert into airmen (building, room, name) values ('239', '314', 'Da Silva Souza, Pharrell');
insert into airmen (building, room, name) values ('239', '314', 'Thompson, Jacob');
insert into airmen (building, room, name) values ('239', '315', 'Rogers, Jared');
insert into airmen (building, room, name) values ('239', '315', 'Welsch, Evan');
insert into airmen (building, room, name) values ('239', '316', 'Schwartz, Walker');
insert into airmen (building, room, name) values ('239', '316', 'Wilkinson, Anthony');
insert into airmen (building, room, name) values ('239', '317', 'Kleine, Keegan S');
insert into airmen (building, room, name) values ('239', '317', 'Rivers, Evan D');
insert into airmen (building, room, name) values ('239', '318', 'Rodriguez, Aiden J');
insert into airmen (building, room, name) values ('239', '318', 'Starke, Gabriel J');
insert into airmen (building, room, name) values ('239', '319', 'Howell, Justin');
insert into airmen (building, room, name) values ('239', '320', 'Strich, John R');
insert into airmen (building, room, name) values ('239', '320', 'Tran, Darren D');
insert into airmen (building, room, name) values ('239', '321', 'Mangle, Eric');
insert into airmen (building, room, name) values ('239', '321', 'Mora Rodriguez, Jan');
insert into airmen (building, room, name) values ('239', '322', 'Mondello, Darrell Wagner');
insert into airmen (building, room, name) values ('239', '322', 'Moore, Marvin');
insert into airmen (building, room, name) values ('239', '323', 'King, Ashlyn Elizabeth');
insert into airmen (building, room, name) values ('239', '324', 'Holmes, Skylar M');

-- ---------- seed: 25 leaders + admin (temp password below) ----------
-- TEMP PASSWORD for all accounts: deltaflight  (everyone changes it in Settings)
insert into leaders (display_name, password_hash, is_admin) values ('Leader 01', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 02', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 03', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 04', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 05', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 06', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 07', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 08', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 09', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 10', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 11', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 12', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 13', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 14', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 15', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 16', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 17', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 18', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 19', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 20', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 21', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 22', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 23', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 24', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin) values ('Leader 25', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', false);
insert into leaders (display_name, password_hash, is_admin, role) values ('Admin', '$2b$10$ycgdPMPjEB257icFarUT0.UTvXnG/afc3VxVa9mO3OOZvT7mLSNra', true, 'owner');

-- v43: exact table sizes for the storage meter + auto-cleanup janitor
create or replace function get_table_sizes()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'airmen', pg_total_relation_size('public.airmen'),
    'checkin_history', pg_total_relation_size('public.checkin_history'),
    'history_sessions', pg_total_relation_size('public.history_sessions'),
    'checkins', pg_total_relation_size('public.checkins'),
    'leaders', pg_total_relation_size('public.leaders')
  );
$$;
grant execute on function get_table_sizes() to anon, authenticated;
