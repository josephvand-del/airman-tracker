-- ============================================================================
-- migration_20261002_v67.sql — username-based login
--
-- WHAT IT DOES:
--   1. Adds leaders.username (unique) — leaders now sign in by typing a
--      username instead of picking their name from a dropdown.
--   2. Backfills usernames from display_name (lowercase, underscores).
--   3. Adds public.get_login_id(p_username) RPC so the login screen can
--      resolve a typed username -> leader id -> <id>@delta.local.
-- ============================================================================

alter table leaders add column if not exists username text unique;

-- backfill: "Smith, John" -> "smith_john", collisions get _2, _3, ...
do $$
declare
  l record;
  v_base text;
  v_name text;
  v_n int;
begin
  for l in select id, display_name from leaders where username is null loop
    v_base := lower(regexp_replace(l.display_name, '[^a-zA-Z0-9]+', '_', 'g'));
    v_base := trim(both '_' from v_base);
    if v_base is null or v_base = '' then v_base := 'user'; end if;
    v_name := v_base; v_n := 1;
    while exists (select 1 from leaders where username = v_name) loop
      v_n := v_n + 1;
      v_name := v_base || '_' || v_n;
    end loop;
    update leaders set username = v_name where id = l.id;
  end loop;
end $$;

-- every leader must have a username from here on
alter table leaders alter column username set not null;

-- public login lookup: typed username -> leader id.
-- returns only the id (no secrets); the password is still verified by Auth.
create or replace function public.get_login_id(p_username text)
returns uuid language sql security definer set search_path = public
as $$ select id from public.leaders
      where lower(username) = lower(trim(p_username))
        and coalesce(active, true)
      limit 1 $$;
grant execute on function public.get_login_id(text) to anon, authenticated;

-- v67: temp password for resets (stored plaintext by design — it's a
-- well-known default, never displayed in the UI, only settable)
insert into meta (key, value) values ('temp_password', 'deltaflight')
on conflict (key) do nothing;

-- verify
select display_name, username, role from leaders order by display_name;
