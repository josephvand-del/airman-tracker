-- v34: phases — Phase 1/2/3 accountability tab
alter table airmen add column if not exists phase text;
alter table leaders add column if not exists phase text;
-- allow 'phase' as a checkin mode
alter table checkins drop constraint if exists checkins_mode_check;
alter table checkins add constraint checkins_mode_check check (mode in ('morning','gi','phase'));
