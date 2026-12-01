-- ============================================================
-- add_report_phone_alert.sql  (2026-12-01)
-- ============================================================
-- Every new report (person, comment, Lounge post/reply, recommendation
-- note, room name) alerts every admin's phone, same hand-off as bug
-- reports (push_pending -> /api/push). Backup for the report email,
-- which silently failed Oct 19 - Dec 1 (bad Resend key on Vercel).
-- Admins include the reporter on purpose so a test report alerts you.
--
-- Run in the Supabase SQL editor BEFORE the app change. Safe to re-run.
-- ============================================================

create or replace function notify_report()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_what text;
  v_reason text;
begin
  v_what := case new.target_type
    when 'user' then 'a person'
    when 'comment' then 'a comment'
    when 'recommendation' then 'a recommendation note'
    when 'room' then 'a room name'
    else 'a Lounge post' end;
  v_reason := case new.reason
    when 'spam' then 'Spam'
    when 'harassment' then 'Harassment or bullying'
    when 'hate' then 'Hate speech'
    when 'sexual' then 'Sexual content'
    else 'Something else' end;

  insert into notifications (user_id, type, title, body, entity_id, push_pending, created_at)
  select u.id, 'report', 'New report: ' || v_reason,
         'Someone reported ' || v_what || '. Review in Settings > Admin > Reports (within 24 hours).',
         new.id, true, now()
    from users u
   where u.is_admin = true;
  return new;
end;
$$;

drop trigger if exists report_notify on reports;
create trigger report_notify
  after insert on reports
  for each row execute function notify_report();

-- Check: should say report_notify_ok = true
select exists (select 1 from pg_trigger where tgname = 'report_notify') as report_notify_ok;
