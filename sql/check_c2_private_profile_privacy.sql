-- C2 privacy check (read-only, changes nothing).
-- Pretends to be George signed in, then tries to read Tracey's private
-- profile answers and My services the same way the app would.
-- PASS = an error like "permission denied for column ..." or no row.
-- FAIL = a row comes back showing Tracey's private answers.
begin;
select set_config('request.jwt.claims',
  json_build_object('sub', (select id::text from auth.users where email = 'lanzanogeorge81@gmail.com'),
                    'role', 'authenticated')::text, true);
select set_config('c2.target', (select id::text from auth.users where email = 'tklein2027@gmail.com'), true);
set local role authenticated;
select 'George reading Tracey' as test,
       u.age_range, u.gender, u.career, u.hobbies, u.household, u.discovery, u.my_services
from public.users u
where u.id = current_setting('c2.target')::uuid;
