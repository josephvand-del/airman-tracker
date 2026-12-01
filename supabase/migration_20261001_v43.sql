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
