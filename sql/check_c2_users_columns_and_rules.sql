-- C2 fix, step 1 (read-only): list every column on the users table and
-- the access rules on it, so the fix hides exactly the private columns.
select 'column' as kind, column_name as name, data_type as detail
from information_schema.columns
where table_schema = 'public' and table_name = 'users'
union all
select 'rule', policyname, cmd || ' to ' || array_to_string(roles, ',') || ' using ' || coalesce(qual, '') || ' check ' || coalesce(with_check, '')
from pg_policies
where schemaname = 'public' and tablename = 'users'
order by 1, 2;
