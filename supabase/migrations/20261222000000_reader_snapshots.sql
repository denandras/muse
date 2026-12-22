-- Persistent Spotify reader snapshot (one row per user).
-- Written in bounded, resumable chunks by POST /api/spotify/snapshot/sync and
-- read by /api/spotify/snapshot/* + /library. Service-role access only.

create table if not exists public.reader_snapshots (
  user_id uuid primary key references public.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  sync_state jsonb not null default '{}'::jsonb,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.reader_snapshots enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'reader_snapshots'
  ) then
    create policy "service_role manages reader_snapshots"
      on public.reader_snapshots
      for all
      to service_role
      using (true)
      with check (true);
  end if;
end $$;
