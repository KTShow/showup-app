-- C5 (Apple 1.2): admins can suspend an abusive member from all of ShowUp.
-- Suspending:
--   * records it in suspended_users (admins only can read it),
--   * blocks sign-in at the login level (auth.users.banned_until), so a new
--     sign-in code won't work,
--   * stops them posting anything new (comments, Lounge, recommendations,
--     rooms, joining rooms) even with a session that's still open.
-- Their existing posts stay until an admin removes them (Admin > Reports).
-- Unsuspending reverses all of it. Runs as one unit; safe to re-run.

create table if not exists suspended_users (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  reason       text,
  suspended_at timestamptz not null default now(),
  suspended_by uuid references auth.users(id) on delete set null
);
alter table suspended_users enable row level security;
-- no policies: nobody reads it directly; admin functions below do.

create or replace function user_is_suspended(p_user_id uuid)
returns boolean
language sql
security definer
stable
set search_path to 'public'
as $$
  select exists (select 1 from suspended_users where user_id = p_user_id);
$$;
-- Signed-in people must be able to run this: the posting check below runs as
-- them on every new comment, post, show etc.
revoke execute on function user_is_suspended(uuid) from public, anon;
grant execute on function user_is_suspended(uuid) to authenticated;

create or replace function admin_suspend_user(p_user_id uuid, p_reason text default null)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not user_is_admin() then raise exception 'Admin only'; end if;
  if p_user_id = auth.uid() then raise exception 'You can''t suspend yourself'; end if;
  if exists (select 1 from users where id = p_user_id and is_admin) then
    raise exception 'Admins can''t be suspended here';
  end if;
  insert into suspended_users (user_id, reason, suspended_by)
  values (p_user_id, left(p_reason, 500), auth.uid())
  on conflict (user_id) do update set reason = excluded.reason, suspended_at = now(), suspended_by = excluded.suspended_by;
  update auth.users set banned_until = 'infinity' where id = p_user_id;
  -- close any open reports about this person
  update reports set status = 'removed', resolved_at = now(), resolved_by = auth.uid()
   where target_type = 'user' and target_id = p_user_id and status = 'open';
end;
$$;
revoke execute on function admin_suspend_user(uuid, text) from public, anon;
grant execute on function admin_suspend_user(uuid, text) to authenticated;

create or replace function admin_unsuspend_user(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not user_is_admin() then raise exception 'Admin only'; end if;
  delete from suspended_users where user_id = p_user_id;
  update auth.users set banned_until = null where id = p_user_id;
end;
$$;
revoke execute on function admin_unsuspend_user(uuid) from public, anon;
grant execute on function admin_unsuspend_user(uuid) to authenticated;

create or replace function admin_get_suspended_users()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not user_is_admin() then raise exception 'Admin only'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'user_id', s.user_id,
      'name', coalesce(u.first_name || ' ' || coalesce(u.last_initial, ''), 'Unknown'),
      'reason', s.reason, 'suspended_at', s.suspended_at
    ) order by s.suspended_at desc)
    from suspended_users s left join users u on u.id = s.user_id
  ), '[]'::jsonb);
end;
$$;
revoke execute on function admin_get_suspended_users() from public, anon;
grant execute on function admin_get_suspended_users() to authenticated;

-- Backstop: a suspended person can't create or edit content, even with a
-- session that hasn't expired yet. (auth.uid() is null for server jobs,
-- which are never blocked.)
create or replace function reject_if_suspended()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid() is not null and user_is_suspended(auth.uid()) then
    raise exception 'account_suspended' using hint = 'This account has been suspended.';
  end if;
  return new;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['reactions', 'lounge_posts', 'lounge_replies', 'recommendations',
                           'living_rooms', 'living_room_members', 'shows']
  loop
    execute format('drop trigger if exists %I on %I', t || '_suspended_check', t);
    execute format('create trigger %I before insert or update on %I for each row execute function reject_if_suspended()',
                   t || '_suspended_check', t);
  end loop;
end $$;

-- Check: signed-in people can run the posting check (must be true), and
-- nobody is suspended yet (must be 0).
select has_function_privilege('authenticated', 'user_is_suspended(uuid)', 'execute') as posting_check_ok,
       (select count(*) from suspended_users) as suspended_count;
