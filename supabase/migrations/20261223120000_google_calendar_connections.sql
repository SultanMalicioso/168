-- Google Calendar connection of each user (168 → Google).
-- Holds the OAuth refresh token, so only the server (service role) can read or
-- write it: RLS is on with no policies, and clients have no grants.
-- Idempotent: safe to apply more than once.
create table if not exists public.google_calendar_connections (
  user_id uuid primary key references auth.users (id) on delete cascade,
  refresh_token text not null,
  calendar_id text not null,
  time_zone text not null check (char_length(time_zone) <= 64),
  -- Null while it works. 'revoked' / 'calendar_missing' need the user to connect again.
  problem text check (problem in ('revoked', 'calendar_missing')),
  last_synced_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.google_calendar_connections enable row level security;

revoke all on table public.google_calendar_connections from anon, authenticated;
grant select, insert, update, delete on table public.google_calendar_connections to service_role;
