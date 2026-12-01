-- v33: leader edit popup needs building/room on the leaders table
alter table leaders add column if not exists building text;
alter table leaders add column if not exists room text;
