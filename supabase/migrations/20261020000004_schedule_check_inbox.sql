-- Run check-inbox every 15 minutes. The admin key lives in Vault, never in this file.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create function call_worker(fn text) returns bigint language sql security definer set search_path = public, vault, net as $$
  select net.http_post(
    url := 'https://your-project-ref.supabase.co/functions/v1/' || fn,
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-admin-key', (select decrypted_secret from vault.decrypted_secrets where name = 'admin_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 140000)
$$;
revoke execute on function call_worker(text) from public, anon, authenticated;

select cron.schedule('check-inbox', '*/15 * * * *', $$ select call_worker('check-inbox') $$);
