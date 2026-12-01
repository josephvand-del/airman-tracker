-- ============================================================================
-- auth_import_20261001_v66.sql — create Supabase Auth users for existing leaders
--
-- RUN THIS BEFORE migration_20261001_v66.sql.
--
-- WHAT IT DOES: for every leader row that isn't linked yet, creates a matching
-- row in auth.users, REUSING their current bcrypt password hash — so nobody's
-- password changes — and links it via leaders.auth_user_id.
-- The login email is "<leader-uuid>@delta.local" (synthetic; leaders still
-- just pick their name on the login screen and type their password).
--
-- SAFE TO RE-RUN: leaders that already have auth_user_id are skipped.
-- ============================================================================

-- the link column (the migration also adds it; IF NOT EXISTS keeps both safe)
alter table public.leaders
  add column if not exists auth_user_id uuid unique references auth.users(id) on delete set null;

do $$
declare
  l record;
  v_auth_id uuid;
  v_instance_id uuid;
  v_email text;
begin
  -- auth.instances is empty on newer projects; GoTrue falls back to the zero
  -- UUID as the instance id, so imported users must carry it too (NULL breaks
  -- GoTrue's instance-scoped user lookup -> "Invalid login credentials").
  select coalesce((select id from auth.instances limit 1),
                  '00000000-0000-0000-0000-000000000000'::uuid)
    into v_instance_id;

  for l in
    select id, display_name, password_hash
    from public.leaders
    where auth_user_id is null and coalesce(active, true)
  loop
    v_auth_id := gen_random_uuid();
    v_email := l.id::text || '@delta.local';

    -- NOTE: the eight token columns MUST be '' not NULL. GoTrue is written in
    -- Go and cannot scan NULL into a string; NULL here -> 500 "Database error
    -- querying schema" on every login for that user.
    insert into auth.users
      (id, instance_id, email, encrypted_password, email_confirmed_at,
       created_at, updated_at, raw_app_meta_data, raw_user_meta_data, aud, role,
       confirmation_token, recovery_token, email_change, email_change_token_new,
       email_change_token_current, phone_change, phone_change_token,
       reauthentication_token)
    values
      (v_auth_id, v_instance_id, v_email, l.password_hash, now(),
       now(), now(),
       '{"provider":"email","providers":["email"]}',
       jsonb_build_object('display_name', l.display_name),
       'authenticated', 'authenticated',
       '', '', '', '', '', '', '', '');

    -- provider_id must be the auth user UUID (not the email); that is the
    -- GoTrue convention for email identities.
    insert into auth.identities
      (id, user_id, identity_data, provider, provider_id, last_sign_in_at, created_at, updated_at)
    values
      (gen_random_uuid(), v_auth_id,
       jsonb_build_object('sub', v_auth_id::text, 'email', v_email,
                          'email_verified', true, 'phone_verified', false),
       'email', v_auth_id::text, now(), now(), now());

    update public.leaders set auth_user_id = v_auth_id where id = l.id;

    raise notice 'linked % -> %', l.display_name, v_email;
  end loop;
end $$;

-- verify: every active leader should now have an auth user
select display_name, role, rope, (auth_user_id is not null) as has_login
from public.leaders where coalesce(active, true)
order by display_name;
