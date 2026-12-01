-- v36: allow the unified 'nightly' check-in mode (single screen, no more morning/gi/phase tabs)
alter table checkins drop constraint if exists checkins_mode_check;
alter table checkins add constraint checkins_mode_check check (mode in ('morning','gi','phase','nightly'));
