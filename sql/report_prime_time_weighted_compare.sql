-- READ-ONLY comparison (2026-12-08): today's Prime Time order vs a weighted score
-- that pulls shows with few ratings toward the ShowUp-wide average.
-- weighted = (n*avg + m*C) / (n + m), C = average of every rating on ShowUp.
-- m = how many "pretend average votes" each show starts with (5 and 10 shown).
-- Changes nothing. Lists every show in anyone's top 15.
with one_each as (
  select distinct on (lower(trim(title)), user_id)
         lower(trim(title)) as show_key, title, user_id, rating, tmdb_id
  from shows
  where hidden = false and rating > 0 and coalesce(title, '') <> ''
  order by lower(trim(title)), user_id, id
),
c as (select avg(rating)::numeric as c from one_each),
per as (
  select show_key, (array_agg(title))[1] as title, max(tmdb_id) as tmdb_id,
         count(*) as n, avg(rating)::numeric as a
  from one_each group by show_key having count(*) >= 3
),
scored as (
  select p.*,
         (p.n * p.a + 5  * c.c) / (p.n + 5)  as w5,
         (p.n * p.a + 10 * c.c) / (p.n + 10) as w10,
         exists (select 1 from tracked_seasons ts
                 where ts.tmdb_id = p.tmdb_id
                   and ts.latest_season_air_date::date >= current_date - 365) as is_current
  from per p, c
),
ranked as (
  select *,
    row_number() over (order by round(a, 1) desc, n desc, show_key) as today_rank,
    row_number() over (order by w5 desc, n desc)  as rank_m5,
    row_number() over (order by w10 desc, n desc) as rank_m10
  from scored
)
select today_rank, rank_m5, rank_m10, title,
       n as ratings, round(a, 2) as avg, round(w5, 2) as score_m5, round(w10, 2) as score_m10,
       case when is_current then 'yes' else '' end as current_season,
       (select round(c, 2) from c) as showup_avg
from ranked
where today_rank <= 15 or rank_m5 <= 15 or rank_m10 <= 15
order by rank_m5;
