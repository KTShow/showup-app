-- C2 fix, step 3: lock private profile columns.
-- Runs as one unit: if anything fails, nothing changes.
-- After this, other members can read only: id, username, first name, last
-- initial, state, room theme, and a few app flags. Your own full profile
-- still loads through get_my_profile() (step 2).

-- 1) The room loader still asked for city (the app shows state instead).
--    Take city out of it, editing the LIVE function text, and stop if the
--    expected text isn't there exactly once.
do $$
declare
  d   text;
  old text := 'first_name, last_initial, city, state, room';
  n   int;
begin
  d := pg_get_functiondef('public.get_living_room_data(uuid)'::regprocedure);
  n := (length(d) - length(replace(d, old, ''))) / length(old);
  if n <> 1 then
    raise exception 'get_living_room_data: expected the city line once, found %', n;
  end if;
  execute replace(d, old, 'first_name, last_initial, state, room');
end $$;

-- 2) Lock: take away read access to the whole table, then give back only
--    the non-private columns to signed-in people. Signed-out visitors get none.
revoke select on public.users from anon, authenticated;
grant select (id, username, first_name, last_initial, state, room,
              created_at, last_active, session_count,
              is_admin, is_public, account_type, on_team, exclude_from_reports)
  on public.users to authenticated;

select 'Step 3 done: private columns locked' as result;

-- UNDO (only if the app breaks):
--   grant select on public.users to anon, authenticated;
