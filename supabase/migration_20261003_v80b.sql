-- migration_20261003_v80b.sql — v80 patch: force password change on temp login
-- Run AFTER migration_20261003_v80.sql.
--
-- 1. leaders.must_change_password: set true whenever an admin resets someone
--    to the temp password (or creates them with it). The login screen forces
--    the password-change popup before entering the app, then clears the flag.
-- 2. clear_must_change_password(): SECURITY DEFINER RPC so a leader can clear
--    their OWN flag after changing their password (leaders table is
--    admin-write-only, so this narrow RPC is the only self-service path).

alter table public.leaders
  add column if not exists must_change_password boolean not null default false;

create or replace function public.clear_must_change_password()
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.leaders
     set must_change_password = false
   where auth_user_id = auth.uid()
     and must_change_password = true;
end $$;
grant execute on function public.clear_must_change_password() to authenticated;
