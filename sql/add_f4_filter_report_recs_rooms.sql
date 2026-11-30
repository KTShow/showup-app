-- F4 (Apple 1.2): word filter + Report for recommendation notes and room names.
-- Builds on add_report_block_filter.sql. Runs as one unit; safe to re-run.

-- 1) Reports can now point at a recommendation note or a room name.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.reports'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%target_type%'
  loop
    execute format('alter table reports drop constraint %I', c);
  end loop;
end $$;
alter table reports add constraint reports_target_type_check
  check (target_type in ('comment', 'lounge_post', 'lounge_reply', 'user', 'recommendation', 'room'));

-- 2) submit_report: same as before, plus the two new kinds.
--    Only the person a recommendation was sent to can report its note;
--    only a member of a room can report its name.
create or replace function submit_report(p_target_type text, p_target_id uuid, p_reason text, p_note text, p_target_user_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_uid uuid := auth.uid();
  v_owner uuid := p_target_user_id;
  v_text text;
  v_id uuid;
begin
  if v_uid is null then raise exception 'Not authenticated'; end if;
  if p_target_type = 'comment' then
    select user_id, text into v_owner, v_text from reactions where id = p_target_id;
  elsif p_target_type = 'lounge_post' then
    select user_id, body into v_owner, v_text from lounge_posts where id = p_target_id;
  elsif p_target_type = 'lounge_reply' then
    select user_id, body into v_owner, v_text from lounge_replies where id = p_target_id;
  elsif p_target_type = 'user' then
    v_owner := p_target_id;
  elsif p_target_type = 'recommendation' then
    select from_user_id, coalesce(note, '') || ' (about ' || title || ')' into v_owner, v_text
      from recommendations where id = p_target_id and to_user_id = v_uid;
    if not found then raise exception 'Recommendation not found'; end if;
  elsif p_target_type = 'room' then
    select owner_id, 'Room name: ' || name into v_owner, v_text
      from living_rooms r
     where r.id = p_target_id
       and exists (select 1 from living_room_members m
                    where m.living_room_id = r.id and m.user_id = v_uid and m.status = 'active');
    if not found then raise exception 'Room not found'; end if;
  else
    raise exception 'Unknown report type';
  end if;
  if v_owner = v_uid then raise exception 'You can''t report yourself'; end if;

  insert into reports (reporter_id, target_type, target_id, target_user_id, reason, note, content_snapshot)
  values (v_uid, p_target_type, p_target_id, v_owner, left(coalesce(p_reason, 'other'), 60), left(p_note, 1000), left(v_text, 4000))
  returning id into v_id;
  return v_id;
end;
$$;
grant execute on function submit_report(text, uuid, text, text, uuid) to authenticated;

-- 3) resolve_report: "Remove it" now also clears a reported note, or
--    resets a reported room name to "Living Room".
create or replace function resolve_report(p_report_id uuid, p_action text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  r record;
begin
  if not user_is_admin() then raise exception 'Admin only'; end if;
  select * into r from reports where id = p_report_id;
  if not found then raise exception 'Report not found'; end if;

  if p_action = 'remove' then
    if r.target_type = 'comment' then delete from reactions where id = r.target_id;
    elsif r.target_type = 'lounge_post' then delete from lounge_posts where id = r.target_id;
    elsif r.target_type = 'lounge_reply' then delete from lounge_replies where id = r.target_id;
    elsif r.target_type = 'recommendation' then update recommendations set note = null where id = r.target_id;
    elsif r.target_type = 'room' then update living_rooms set name = 'Living Room' where id = r.target_id;
    end if;
    update reports set status = 'removed', resolved_at = now(), resolved_by = auth.uid()
     where target_type = r.target_type and target_id = r.target_id and status = 'open';
  elsif p_action = 'dismiss' then
    update reports set status = 'dismissed', resolved_at = now(), resolved_by = auth.uid() where id = p_report_id;
  else
    raise exception 'Unknown action';
  end if;
end;
$$;
grant execute on function resolve_report(uuid, text) to authenticated;

-- 4) Word filter backstop on the two new places.
create or replace function reject_objectionable_text()
returns trigger
language plpgsql
as $$
declare
  v_text text;
begin
  if tg_table_name = 'reactions' then v_text := new.text;
  elsif tg_table_name = 'recommendations' then v_text := new.note;
  elsif tg_table_name = 'living_rooms' then v_text := new.name;
  else v_text := new.body;
  end if;
  if objectionable_text(v_text) then
    raise exception 'objectionable_content' using hint = 'Let''s keep it friendly. Please edit it.';
  end if;
  return new;
end;
$$;
drop trigger if exists recommendations_word_filter on recommendations;
create trigger recommendations_word_filter before insert or update of note on recommendations
  for each row execute function reject_objectionable_text();
drop trigger if exists living_rooms_word_filter on living_rooms;
create trigger living_rooms_word_filter before insert or update of name on living_rooms
  for each row execute function reject_objectionable_text();

-- 5) Anything already saved that the filter would have caught (expect 0).
select
  (select count(*) from recommendations where objectionable_text(note)) as notes_caught,
  (select count(*) from living_rooms where objectionable_text(name)) as room_names_caught;
