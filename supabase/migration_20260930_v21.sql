-- v21: per-leader flight assignment (used to constrain schedule slots:
-- a leader can only fill PT / Open Ranks / Flight & Bay slots for their own flight)
alter table leaders add column if not exists flight text;
