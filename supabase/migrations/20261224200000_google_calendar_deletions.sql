-- Deletions made in Google Calendar come back to 168.
-- Idempotent: safe to apply more than once.

-- 1. What the last sync left in the calendar (to recognize what the user
--    deleted), and a lock so only one sync per account runs at a time.
alter table public.google_calendar_connections
  add column if not exists live_ids text[],
  add column if not exists syncing_since timestamptz;

-- 2. updated_at of user_data must change on every save: devices compare it to
--    know that there is something new. Same trigger as in 20260901222841,
--    which was missing in production.
create or replace function public.set_user_data_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;
revoke all on function public.set_user_data_updated_at() from public, anon, authenticated;

create or replace trigger user_data_set_updated_at
  before update on public.user_data
  for each row execute function public.set_user_data_updated_at();
