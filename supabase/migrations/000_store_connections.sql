-- Sellytics: per-user encrypted store connections + row-level security.
-- Run first, before 001_daily_tips.sql. Re-runnable on older databases that
-- already have a store_connections table created by earlier app versions.
--
-- Security model:
--   * A signed-in user may read, insert and update only rows they own
--     (auth.uid() = user_id), and may delete only their own rows.
--   * The browser may store/replace its encrypted Printify token, but it must
--     never be able to set or change shop_id / shop_title. Only the server
--     (service_role) writes those fields after reading the Printify token.
--   * The trigger below blocks owner/platform/shop field tampering on both
--     INSERT and UPDATE even though the row-level ownership policy passes.
--   * anon has no policies at all.

create table if not exists public.store_connections (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users(id) on delete cascade,
  platform         text not null default 'printify',
  encrypted_token  text not null,
  shop_id          text,
  shop_title       text,
  created_at       timestamptz not null default now()
);

-- Older deployments may be missing the shop columns normally added by
-- 002_orders_feed.sql. Add them here so this migration can run standalone.
alter table public.store_connections
  add column if not exists shop_id text;
alter table public.store_connections
  add column if not exists shop_title text;

-- Required for the connect-printify upsert: onConflict: 'user_id,platform'.
create unique index if not exists store_connections_user_platform_uidx
  on public.store_connections (user_id, platform);

create index if not exists store_connections_shop_id_idx
  on public.store_connections (shop_id);

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table public.store_connections enable row level security;

drop policy if exists "store connections read own" on public.store_connections;
create policy "store connections read own"
  on public.store_connections
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "store connections insert own" on public.store_connections;
create policy "store connections insert own"
  on public.store_connections
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "store connections update own" on public.store_connections;
create policy "store connections update own"
  on public.store_connections
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "store connections delete own" on public.store_connections;
create policy "store connections delete own"
  on public.store_connections
  for delete
  to authenticated
  using (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- Column guard: only the service role / database owner may mutate the row's
-- owner, platform, shop_id or shop_title. A user replacing their API token
-- via the upsert only changes encrypted_token, which this allows.
-- current_user is the PostgREST role (authenticated, anon, service_role, ...).
-- ---------------------------------------------------------------------------
create or replace function public.protect_store_connection_fields()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('service_role', 'postgres', 'supabase_admin')
     and coalesce(auth.role(), '') <> 'service_role' then
    if tg_op = 'INSERT' then
      if new.shop_id is not null or new.shop_title is not null then
        raise exception 'Only the service role may set shop_id or shop_title on store_connections.'
          using errcode = '42501';
      end if;
    elsif tg_op = 'UPDATE' then
      if new.user_id is distinct from old.user_id
         or new.platform is distinct from old.platform
         or new.shop_id is distinct from old.shop_id
         or new.shop_title is distinct from old.shop_title then
        raise exception 'Only the service role may change user_id, platform, shop_id or shop_title on store_connections.'
          using errcode = '42501';
      end if;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists store_connections_protect_fields on public.store_connections;
create trigger store_connections_protect_fields
  before insert or update on public.store_connections
  for each row execute function public.protect_store_connection_fields();
