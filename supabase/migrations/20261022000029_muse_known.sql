-- Everything Muse must not research again, as one live list (22 Oct): every address already emailed or in the
-- system, every company domain behind them (free-mail domains left out), and the blocked companies and domains.
create or replace function muse_known() returns jsonb
language sql stable set search_path = public as $$
  with e as (
    select lower(email::text) v from leads where added_by <> 'test'
    union select lower(value::text) from suppression where value_type = 'email'
  ), d as (
    select split_part(v, '@', 2) v from e
    union select lower(value::text) from suppression where value_type = 'domain'
  )
  select jsonb_build_object(
    'generated_at', now(),
    'emails', (select coalesce(jsonb_agg(v order by v), '[]') from e),
    'domains', (select coalesce(jsonb_agg(v order by v), '[]') from d where not is_free_mail(v::citext)),
    'blocked_companies', (select coalesce(jsonb_agg(jsonb_build_object('name', value, 'reason', reason) order by value), '[]')
                            from suppression where value_type = 'company'),
    'blocked_domains', (select coalesce(jsonb_agg(jsonb_build_object('domain', value, 'reason', reason) order by value), '[]')
                          from suppression where value_type = 'domain'))
$$;
revoke execute on function muse_known() from public, anon, authenticated;
