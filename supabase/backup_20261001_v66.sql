-- ============================================================================
-- backup_20261001_v66.sql — free-tier backup before the v66 cutover
--
-- Supabase's free plan has no automatic backups, so this snapshots every
-- table into _bk_* copies INSIDE the database. One run, ~10 seconds.
--
-- RUN THIS FIRST — before auth_import_20261001_v66.sql.
-- If the cutover goes wrong, restore_20261001_v66.sql puts it all back.
-- After a successful cutover + a week of normal use, drop the _bk_* tables:
--   drop table _bk_airmen, _bk_leaders, _bk_checkins, _bk_checkin_history,
--            _bk_history_sessions, _bk_audit_log, _bk_meta, _bk_locations,
--            _bk_sched_weeks, _bk_sched_slots, _bk_form341;
-- ============================================================================
drop table if exists _bk_airmen;           create table _bk_airmen as select * from airmen;
drop table if exists _bk_leaders;          create table _bk_leaders as select * from leaders;
drop table if exists _bk_checkins;         create table _bk_checkins as select * from checkins;
drop table if exists _bk_checkin_history;  create table _bk_checkin_history as select * from checkin_history;
drop table if exists _bk_history_sessions; create table _bk_history_sessions as select * from history_sessions;
drop table if exists _bk_audit_log;        create table _bk_audit_log as select * from audit_log;
drop table if exists _bk_meta;             create table _bk_meta as select * from meta;
drop table if exists _bk_locations;        create table _bk_locations as select * from locations;
drop table if exists _bk_sched_weeks;      create table _bk_sched_weeks as select * from al_schedule_weeks;
drop table if exists _bk_sched_slots;      create table _bk_sched_slots as select * from al_schedule_slots;
drop table if exists _bk_form341;          create table _bk_form341 as select * from form341;

-- sanity check: counts should match the live tables
select 'airmen' as t, (select count(*) from airmen) as live, (select count(*) from _bk_airmen) as backup
union all select 'leaders', (select count(*) from leaders), (select count(*) from _bk_leaders)
union all select 'checkin_history', (select count(*) from checkin_history), (select count(*) from _bk_checkin_history)
union all select 'history_sessions', (select count(*) from history_sessions), (select count(*) from _bk_history_sessions);
