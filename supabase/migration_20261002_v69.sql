-- ============================================================================
-- migration_20261002_v69.sql
--
-- WHAT IT DOES:
--   1. airmen.is_leader — flags roster entries who are also leaders.
--   2. airmen.removal_pending — flags roster entries with a pending removal
--      request (set from Check-in, approved/denied in AL tab).
-- ============================================================================

alter table airmen add column if not exists is_leader boolean not null default false;
alter table airmen add column if not exists removal_pending boolean not null default false;

-- backfill is_leader from matching leader display names
update airmen a set is_leader = true
where exists (
  select 1 from leaders l
  where l.active and lower(trim(l.display_name)) = lower(trim(a.name))
);
