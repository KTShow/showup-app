-- ============================================================
-- add_room_show_add_alerts.sql  (2026-12-07)
-- ============================================================
-- Bell item when someone in your rooms adds a show (Tracey, 2026-12-07).
--   * BELL ONLY -- push_pending = false, so no phone buzz.
--   * ONE ROW PER PERSON PER DAY (Eastern time): "George L. added
--     American Godfathers" -> "George L. added 2 shows" with the names
--     underneath -> "George L. added 5 shows". Each new add moves the row
--     back to the top as new.
--   * Who gets it: everyone who shares a room with the person adding
--     (members + owners), except the adder, people who muted or blocked
--     them. Hidden shows never alert.
--   * Only adds from now on (it's a trigger on new shows; nothing older).
--   * The app shows these for 7 days (BELL_RECENT_TYPES in index.html).
--
-- Run in the Supabase SQL editor. Safe to re-run.
-- Last line returns trigger_ready = true when it worked.
-- UNDO: drop trigger if exists shows_notify_room_add on shows;
-- ============================================================

create or replace function notify_room_show_add()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_name   text;
  v_day    date := (now() at time zone 'America/New_York')::date;
  v_title  text := coalesce(nullif(trim(new.title), ''), 'a show');
  t        record;
  v_ex     record;
  v_titles jsonb;
  v_n      int;
  v_list   text;
begin
  if coalesce(new.hidden, false) then return new; end if;

  select first_name || coalesce(' ' || nullif(last_initial, '') || '.', '') into v_name
    from users where id = new.user_id;
  if v_name is null then return new; end if; -- no profile yet (mid sign-up)

  for t in
    with parts as (
      select living_room_id as room_id, user_id from living_room_members where status = 'active'
      union
      select id, owner_id from living_rooms
    ),
    mine as (select room_id from parts where user_id = new.user_id)
    select p.user_id as tgt, (array_agg(p.room_id))[1] as room_id
      from parts p
     where p.room_id in (select room_id from mine)
       and p.user_id is not null
       and p.user_id <> new.user_id
       and not exists (select 1 from muted_friends m where m.user_id = p.user_id and m.muted_user_id = new.user_id)
       and not exists (select 1 from blocked_users b where b.user_id = p.user_id and b.blocked_user_id = new.user_id)
     group by p.user_id
  loop
    select id, meta into v_ex
      from notifications
     where user_id = t.tgt and type = 'room_add' and entity_id = new.user_id
       and dismissed_at is null
       and (created_at at time zone 'America/New_York')::date = v_day
     order by created_at desc
     limit 1;

    if found then
      v_titles := coalesce(v_ex.meta -> 'titles', '[]'::jsonb);
      if not v_titles @> to_jsonb(v_title) then
        v_titles := v_titles || jsonb_build_array(v_title);
      end if;
      v_n := jsonb_array_length(v_titles);
      select string_agg(x, ', ') into v_list
        from (select jsonb_array_elements_text(v_titles) x limit 6) s;
      if v_n > 6 then v_list := v_list || ' and ' || (v_n - 6) || ' more'; end if;
      update notifications set
        title = case when v_n = 1 then v_name || ' added ' || v_title
                     else v_name || ' added ' || v_n || ' shows' end,
        body = case when v_n = 1 then null else v_list end,
        meta = jsonb_build_object('titles', v_titles),
        room_id = coalesce(room_id, t.room_id),
        created_at = now(),
        seen_at = null,
        read_at = null
      where id = v_ex.id;
    else
      insert into notifications (user_id, type, title, body, entity_id, room_id, meta, push_pending, created_at)
      values (t.tgt, 'room_add', v_name || ' added ' || v_title, null, new.user_id, t.room_id,
              jsonb_build_object('titles', jsonb_build_array(v_title)), false, now());
    end if;
  end loop;

  return new;
exception when others then
  -- An alert must never block adding the show itself.
  raise warning '%: %', tg_name, sqlerrm;
  return new;
end;
$$;

drop trigger if exists shows_notify_room_add on shows;
create trigger shows_notify_room_add
  after insert on shows
  for each row execute function notify_room_show_add();

select exists (select 1 from pg_trigger where tgname = 'shows_notify_room_add') as trigger_ready;
