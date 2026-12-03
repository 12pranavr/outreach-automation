-- Free-mail domains are shared by millions of people, so "same domain" means nothing for them.
create function is_free_mail(d citext) returns boolean language sql immutable as $$
  select lower(d::text) = any (array['gmail.com','googlemail.com','yahoo.com','outlook.com','hotmail.com','live.com',
    'icloud.com','me.com','aol.com','proton.me','protonmail.com','zoho.com','yandex.com','gmx.com','rediffmail.com'])
$$;

create or replace function lead_block_reason(p_email citext, p_domain citext) returns text
language sql stable as $$
  select coalesce(
    (select 'already a lead (' || status || ')' from leads where email = p_email limit 1),
    (select 'suppressed email: ' || reason from suppression
      where value_type = 'email' and value = p_email limit 1),
    (select 'suppressed domain: ' || reason from suppression
      where value_type = 'domain' and value = p_domain and not is_free_mail(p_domain) limit 1),
    (select 'domain already in sequence: ' || email from leads
      where domain = p_domain and not is_free_mail(p_domain)
        and status in ('waiting_approval', 'queued', 'active', 'ooo', 'replied') limit 1)
  )
$$;

revoke execute on function is_free_mail(citext) from public, anon, authenticated;
revoke execute on function lead_block_reason(citext, citext) from public, anon, authenticated;
