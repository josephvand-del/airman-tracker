-- ============================================================================
-- migration_20261002_v77_storage.sql
--
-- WHAT IT DOES:
--   Locks down the `backups` storage bucket so ONLY owner/MTL can download.
--   Run this AFTER creating the `backups` bucket in the Supabase Dashboard
--   (Storage → New bucket → name: backups → UNCHECK "Public").
--
--   The app's Download backup button generates a signed URL, which respects
--   these RLS policies — red/yellow/green/OJIT users get denied.
-- ============================================================================

-- drop any existing policies on storage.objects for this bucket (clean slate)
drop policy if exists "backups_owner_read" on storage.objects;
drop policy if exists "backups_owner_insert" on storage.objects;
drop policy if exists "backups_owner_delete" on storage.objects;

-- only owner/MTL can READ (download) files from the backups bucket
create policy "backups_owner_read"
on storage.objects for select
using (
  bucket_id = 'backups'
  and public.is_admin()
);

-- only owner/MTL can UPLOAD to the backups bucket
create policy "backups_owner_insert"
on storage.objects for insert
with check (
  bucket_id = 'backups'
  and public.is_admin()
);

-- only owner/MTL can DELETE from the backups bucket
create policy "backups_owner_delete"
on storage.objects for delete
using (
  bucket_id = 'backups'
  and public.is_admin()
);
