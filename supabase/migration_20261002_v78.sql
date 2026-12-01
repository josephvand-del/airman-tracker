-- ============================================================================
-- migration_20261002_v78.sql
--
-- WHAT IT DOES:
--   1. airmen.grad_date — date column for graduation date.
--      When grad_date <= today, the airman auto-flags as removal_pending
--      (shows in check-in as pending + appears in AL Approve Removal queue).
-- ============================================================================

alter table airmen add column if not exists grad_date date;
