-- ============================================================
-- add_tile_opens.sql  (2026-12-02)
-- ============================================================
-- Counts how often each tile inside a living room is opened, for the
-- Monday admin email, so future decisions about the tiles come from real
-- numbers instead of guesses.
--
-- tile: room (entered a room), crew (Your Crowd), picks (Friends'
--       Favorites), showtalk (Show Talk), conversations (Around the Room),
--       lounge (The Lounge)
--
-- Members can only add their own rows; only admins can read them.
-- The Monday email reads totals only (no names), admins not counted.
-- Run in the Supabase SQL editor. Safe to re-run.
-- ============================================================

create table if not exists tile_opens (
  id bigserial primary key,
  user_id uuid not null default auth.uid() references users(id) on delete cascade,
  tile text not null check (tile in ('room','crew','picks','showtalk','conversations','lounge')),
  created_at timestamptz not null default now()
);

create index if not exists tile_opens_created on tile_opens (created_at);

alter table tile_opens enable row level security;

do $$ begin
  create policy tile_opens_insert_own on tile_opens for insert with check (auth.uid() = user_id);
exception when duplicate_object then null; end $$;

do $$ begin
  create policy tile_opens_admin_read on tile_opens for select using (user_is_admin());
exception when duplicate_object then null; end $$;

grant insert on tile_opens to authenticated;
grant usage on sequence tile_opens_id_seq to authenticated;

-- Totals for the Monday email: people + opens per tile, admins left out.
create or replace function admin_tile_counts(p_days int default 7)
returns table (tile text, people bigint, opens bigint)
language sql security definer set search_path = public as $$
  select t.tile, count(distinct t.user_id), count(*)
  from tile_opens t
  join users u on u.id = t.user_id
  where t.created_at > now() - make_interval(days => p_days)
    and coalesce(u.is_admin, false) = false
  group by t.tile;
$$;

revoke all on function admin_tile_counts(int) from public, anon, authenticated;
grant execute on function admin_tile_counts(int) to service_role;

-- Check: should say table_ready = true
select to_regclass('public.tile_opens') is not null as table_ready;
