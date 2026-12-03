-- Gmail refresh tokens live in Supabase Vault. Only service_role (edge functions) can store or read them.

create function store_account_token(p_email citext, p_refresh_token text, p_history_id text)
returns uuid language plpgsql security definer set search_path = public, vault as $$
declare
  acc accounts;
  sid uuid;
begin
  select * into acc from accounts where email = p_email for update;
  if not found then
    raise exception 'no account row for %', p_email;
  end if;
  if acc.refresh_token_secret_id is null then
    sid := vault.create_secret(p_refresh_token, 'gmail_refresh_' || acc.id, 'Gmail refresh token for ' || p_email);
  else
    sid := acc.refresh_token_secret_id;
    perform vault.update_secret(sid, p_refresh_token);
  end if;
  update accounts
     set refresh_token_secret_id = sid,
         last_history_id = coalesce(p_history_id, last_history_id),
         status = case when status = 'pending_oauth' then 'active' else status end
   where id = acc.id;
  return acc.id;
end $$;

create function get_account_token(p_account_id uuid)
returns text language sql security definer set search_path = public, vault as $$
  select s.decrypted_secret
    from accounts a join vault.decrypted_secrets s on s.id = a.refresh_token_secret_id
   where a.id = p_account_id
$$;

revoke execute on function store_account_token(citext, text, text) from public, anon, authenticated;
revoke execute on function get_account_token(uuid) from public, anon, authenticated;
grant execute on function store_account_token(citext, text, text) to service_role;
grant execute on function get_account_token(uuid) to service_role;

-- Test account. Alerts go to the owner while testing.
insert into accounts (email, owner_name, owner_alert_email, daily_cap)
values ('sender1@example.com', 'Sender One', 'owner@example.com', 10)
on conflict (email) do nothing;
