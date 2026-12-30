-- S-35: replace the row-level public users policy with a column-limited view,
-- and retire the app.current_user_id GUC policies.
--
-- NOT APPLIED automatically: run this in the Supabase SQL editor (project
-- pmgecxbscythmzqgtmed). Do not edit src/supabase/schema.sql in place; that
-- file is the historical record of the original schema.
--
-- Why the GUC policies are dropped instead of rewired to auth.uid():
--   Muse is NOT a Supabase-Auth app. Identity comes from Spotify OAuth plus
--   the server-set session cookie, and every database call is made with the
--   service_role key (src/lib/supabase-server.ts / src/lib/supabase/server.ts).
--   No code calls supabase.auth.signIn*(), so auth.uid() is NULL for every
--   PostgREST request, and nothing in the repo ever sets
--   app.current_user_id (grep current_setting/set_config -> only the schema).
--   The old *_self policies therefore denied all non-service traffic and
--   would become a bypass if someone later wired the GUC from a request value.
--   They are replaced with explicit service_role-only policies and by
--   revoking table privileges from anon/authenticated/PUBLIC.
--
-- Why the public surface is a view instead of a row policy:
--   "users_public_read" was row-level, so any holder of the publishable key
--   could read the whole public profile row including email, spotify_product
--   and every other users column. public.public_profiles exposes only the
--   four display columns for profile_public = true rows. The view is owned by
--   the migration runner (postgres, owner of public.users), so it reads past
--   RLS on the base table as the owner; anon/authenticated get SELECT on the
--   view only, never on public.users.
--
-- After running, verify:
--   select * from public.public_profiles limit 3;                  -- no email column
--   select has_table_privilege('anon','public.users','select');    -- false

begin;

-- ---------------------------------------------------------------------------
-- 1. Drop the over-broad public row policy and the dead GUC-keyed policies
-- ---------------------------------------------------------------------------
drop policy if exists "users_public_read" on public.users;

drop policy if exists "users_self"        on public.users;
drop policy if exists "genres_self"       on public.genres;
drop policy if exists "moods_self"        on public.moods;
drop policy if exists "tracks_self"       on public.tracks;
drop policy if exists "track_genres_self" on public.track_genres;
drop policy if exists "track_moods_self"  on public.track_moods;
drop policy if exists "albums_self"       on public.albums;
drop policy if exists "album_genres_self" on public.album_genres;
drop policy if exists "album_moods_self"  on public.album_moods;
drop policy if exists "sync_state_self"   on public.sync_state;
drop policy if exists "user_settings_self" on public.user_settings;

-- ---------------------------------------------------------------------------
-- 2. Service-role-only tables: revoke table privileges from the public API
--    roles and document the boundary with explicit service_role policies
--    (same shape as reader_snapshots in supabase/schema.sql). RLS stays on.
-- ---------------------------------------------------------------------------
revoke all on public.users, public.genres, public.moods, public.tracks,
              public.track_genres, public.track_moods, public.albums,
              public.album_genres, public.album_moods, public.sync_state,
              public.user_settings, public.reader_snapshots
  from anon, authenticated, public;

grant all on public.users, public.genres, public.moods, public.tracks,
             public.track_genres, public.track_moods, public.albums,
             public.album_genres, public.album_moods, public.sync_state,
             public.user_settings, public.reader_snapshots
  to service_role;

alter table public.users         enable row level security;
alter table public.genres        enable row level security;
alter table public.moods         enable row level security;
alter table public.tracks        enable row level security;
alter table public.track_genres  enable row level security;
alter table public.track_moods   enable row level security;
alter table public.albums        enable row level security;
alter table public.album_genres  enable row level security;
alter table public.album_moods   enable row level security;
alter table public.sync_state    enable row level security;
alter table public.user_settings enable row level security;

drop policy if exists "service_role manages users" on public.users;
create policy "service_role manages users"
  on public.users for all to service_role using (true) with check (true);

drop policy if exists "service_role manages genres" on public.genres;
create policy "service_role manages genres"
  on public.genres for all to service_role using (true) with check (true);

drop policy if exists "service_role manages moods" on public.moods;
create policy "service_role manages moods"
  on public.moods for all to service_role using (true) with check (true);

drop policy if exists "service_role manages tracks" on public.tracks;
create policy "service_role manages tracks"
  on public.tracks for all to service_role using (true) with check (true);

drop policy if exists "service_role manages track_genres" on public.track_genres;
create policy "service_role manages track_genres"
  on public.track_genres for all to service_role using (true) with check (true);

drop policy if exists "service_role manages track_moods" on public.track_moods;
create policy "service_role manages track_moods"
  on public.track_moods for all to service_role using (true) with check (true);

drop policy if exists "service_role manages albums" on public.albums;
create policy "service_role manages albums"
  on public.albums for all to service_role using (true) with check (true);

drop policy if exists "service_role manages album_genres" on public.album_genres;
create policy "service_role manages album_genres"
  on public.album_genres for all to service_role using (true) with check (true);

drop policy if exists "service_role manages album_moods" on public.album_moods;
create policy "service_role manages album_moods"
  on public.album_moods for all to service_role using (true) with check (true);

drop policy if exists "service_role manages sync_state" on public.sync_state;
create policy "service_role manages sync_state"
  on public.sync_state for all to service_role using (true) with check (true);

drop policy if exists "service_role manages user_settings" on public.user_settings;
create policy "service_role manages user_settings"
  on public.user_settings for all to service_role using (true) with check (true);

drop policy if exists "service_role manages reader_snapshots" on public.reader_snapshots;
create policy "service_role manages reader_snapshots"
  on public.reader_snapshots for all to service_role using (true) with check (true);

-- ---------------------------------------------------------------------------
-- 3. The only public read surface: four columns of public profiles.
--    No email, no spotify_product, no timestamps, no private rows.
-- ---------------------------------------------------------------------------
create or replace view public.public_profiles
with (security_barrier = true) as
select
  id,
  spotify_id,
  display_name,
  avatar_url
from public.users
where profile_public = true;

revoke all on public.public_profiles from public, anon, authenticated;
grant select on public.public_profiles to anon, authenticated;
grant select on public.public_profiles to service_role;

commit;
