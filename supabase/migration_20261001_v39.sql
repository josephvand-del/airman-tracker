-- v39: named history sessions — custom filter saves get a label like "239 / Alpha / Phase 1"
alter table history_sessions add column if not exists label text;
