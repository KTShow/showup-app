-- C2 fix, step 2 (safe: adds one function, changes no data, locks nothing yet).
-- 1) get_my_profile(): lets a signed-in person load THEIR OWN full profile,
--    so the app keeps working once private columns are locked in step 3.
-- 2) The last query lists anything that reads private user columns WITHOUT
--    owner rights, i.e. what step 3 could break. Empty result = safe.
create or replace function public.get_my_profile()
returns setof public.users
language sql
security definer
stable
set search_path = public
as $$
  select * from public.users where id = auth.uid();
$$;
revoke execute on function public.get_my_profile() from public, anon;
grant execute on function public.get_my_profile() to authenticated;

with priv(c) as (
  select unnest(array['email','city','age_range','gender','career','hobbies','household',
    'discovery','my_services','education','income','relationship_status','how_heard',
    'watch_freq','watch_when'])
)
select 'function' as kind, p.proname as name,
  array_to_string(array(select c from priv where p.prosrc ~ ('\m' || c || '\M')), ', ') as private_cols,
  (p.prosrc ~* '(\mu|users)\.\*|to_jsonb\(\s*u\s*\)|row_to_json\(\s*u\s*\)') as whole_row
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and not p.prosecdef and p.prosrc ~* '\musers\M'
union all
select 'rule', tablename || ': ' || policyname,
  array_to_string(array(select c from priv where coalesce(qual,'') || coalesce(with_check,'') ~ ('\m' || c || '\M')), ', '),
  false
from pg_policies
where schemaname = 'public' and tablename <> 'users'
  and coalesce(qual,'') || coalesce(with_check,'') ~* '\musers\M'
order by 1, 2;
