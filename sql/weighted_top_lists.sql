-- ============================================================
-- weighted_top_lists.sql  (2026-12-08)
-- ============================================================
-- Prime Time and Hot Right Now > On ShowUp rank by a WEIGHTED score so a show
-- with a few perfect ratings no longer beats one with many great ratings:
--   score = (sum of ratings + 10 * C) / (number of ratings + 10)
-- C = the average of every rating on ShowUp (one per person per show).
-- 1) get_prime_time_top: picks its top 25 by that score, and returns C.
-- 2) get_hot_right_now: unchanged except it also returns C (the app ranks
--    On ShowUp with it).
-- Run in the Supabase SQL editor. Safe to re-run. The last line checks both.
-- UNDO: re-run sql/add_prime_time_top.sql and sql/hot_right_now_recent.sql.
-- ============================================================

create or replace function get_prime_time_top()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_user_id uuid := auth.uid();
  v_network_ids uuid[];
  v_salt text := gen_random_uuid()::text;
begin
  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  with my_rooms as (
    select id from living_rooms where owner_id = v_user_id
    union
    select living_room_id from living_room_members where user_id = v_user_id and status = 'active'
  )
  select coalesce(array_agg(distinct uid), '{}')
    into v_network_ids
    from (
      select owner_id as uid from living_rooms where id in (select id from my_rooms)
      union
      select user_id as uid from living_room_members
      where status = 'active' and living_room_id in (select id from my_rooms)
    ) participants;

  return (
    with visible as (
      select s.*, lower(trim(s.title)) as show_key
      from shows s
      where s.hidden = false and s.rating > 0 and coalesce(s.title, '') <> ''
        and not exists (
          select 1 from blocked_users b
          where b.user_id = v_user_id and b.blocked_user_id = s.user_id
        )
    ),
    one_each as (
      select distinct on (show_key, user_id) show_key, user_id, rating
      from visible
      order by show_key, user_id, id
    ),
    showup_avg as (
      select coalesce(avg(rating)::numeric, 4) as c from one_each
    ),
    top_shows as (
      select show_key
      from one_each, showup_avg
      group by show_key, showup_avg.c
      having count(*) >= 3
      order by (sum(rating) + 10 * showup_avg.c) / (count(*) + 10) desc, count(*) desc, show_key
      limit 25
    )
    select jsonb_build_object(
      'shows', (
        select coalesce(jsonb_agg(
          case when v.user_id = v_user_id or v.user_id = any(v_network_ids) then
            jsonb_build_object('id', v.id, 'user_id', v.user_id, 'title', v.title, 'rating', v.rating,
              'platform', v.platform, 'poster_path', v.poster_path, 'tmdb_id', v.tmdb_id)
          else
            jsonb_build_object('id', null,
              'user_id', md5(v_salt || v.user_id::text || v.show_key),
              'title', v.title, 'rating', v.rating,
              'platform', v.platform, 'poster_path', v.poster_path, 'tmdb_id', v.tmdb_id)
          end
        ), '[]'::jsonb)
        from visible v
        where v.show_key in (select show_key from top_shows)
      ),
      'people', (
        select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'first_name', u.first_name, 'last_initial', u.last_initial)), '[]'::jsonb)
        from users u
        where u.id = v_user_id or u.id = any(v_network_ids)
      ),
      'network_ids', to_jsonb(coalesce(v_network_ids, '{}'::uuid[])),
      'showup_avg', (select c from showup_avg)
    )
  );
end;
$$;

grant execute on function get_prime_time_top() to authenticated;

create or replace function get_hot_right_now()
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;
  return jsonb_build_object(
    'showup_avg', (
      select coalesce(round(avg(rating)::numeric, 3), 4)
      from (
        select distinct on (lower(trim(title)), user_id) rating
        from shows
        where hidden = false and rating > 0 and coalesce(title, '') <> ''
        order by lower(trim(title)), user_id, id
      ) one_each
    ),
    'shows', (
      select coalesce(jsonb_agg(t order by t.recent desc, t.people desc, t.avg_rating desc nulls last, t.title), '[]'::jsonb)
      from (
        select
          (array_agg(s.title))[1] as title,
          (array_agg(s.platform) filter (where s.platform is not null and s.platform <> '' and s.platform <> 'None'))[1] as platform,
          (array_agg(s.poster_path) filter (where s.poster_path is not null))[1] as poster_path,
          s.tmdb_id,
          round(avg(s.rating) filter (where s.rating > 0), 1) as avg_rating,
          count(*) filter (where s.rating > 0) as rating_count,
          count(distinct s.user_id) as people,
          count(distinct s.user_id) filter (where
            s.added_at >= now() - interval '30 days'
            or s.moved_to_binged_at >= now() - interval '30 days'
            or exists (select 1 from reactions r
                       where r.show_id = s.id and r.reacted_at >= now() - interval '30 days')
          ) as recent
        from shows s
        join tracked_seasons ts on ts.tmdb_id = s.tmdb_id
        where s.hidden = false
          and s.media_type = 'tv'
          and ts.latest_season_air_date::date >= current_date - 365
        group by s.tmdb_id
        order by count(distinct s.user_id) desc
        limit 500
      ) t
    )
  );
end;
$$;

grant execute on function get_hot_right_now() to authenticated;

select bool_and(prosrc like '%showup_avg%') filter (where proname = 'get_prime_time_top') as prime_ready,
       bool_and(prosrc like '%showup_avg%') filter (where proname = 'get_hot_right_now') as hot_ready
from pg_proc
where proname in ('get_prime_time_top', 'get_hot_right_now');
