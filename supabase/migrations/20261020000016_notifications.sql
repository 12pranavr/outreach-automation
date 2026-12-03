-- Notifications (asked for by the owner on 20 Oct): remind him to reply, and tell him when a prospect has not replied
-- for 3 days (setting no_reply_days). One row per conversation in AI Handles, reason and the message that started it.
-- A row closes by itself when the conversation moves on (they reply, or we write again). The dashboard shows the
-- open ones behind a bell; the notify function emails him new ones every morning. Nothing here writes to leads.

create table notifications (
  id           uuid primary key default gen_random_uuid(),
  handle_id    uuid not null references ai_handles (id),
  kind         text not null check (kind in ('reply_needed', 'no_reply')),
  anchor       timestamptz not null,   -- their last message (reply_needed) or our last message (no_reply)
  created_at   timestamptz not null default now(),
  emailed_at   timestamptz,            -- when the morning email included it
  dismissed_at timestamptz,            -- The owner dismissed it on the dashboard
  resolved_at  timestamptz,            -- the conversation moved on
  unique (handle_id, kind, anchor)
);
create index notifications_open on notifications (created_at) where dismissed_at is null and resolved_at is null;
alter table notifications enable row level security;
revoke all on table notifications from anon, authenticated;

insert into settings (key, value, note) values
  ('no_reply_days', '3', 'Notify the owner when a prospect in AI Handles has not replied to our last email for this many days'),
  ('notify_email_enabled', 'true', 'Morning email to approval_email_to with new notifications (function notify)')
on conflict (key) do nothing;

-- Whose move it is in every conversation: the Gmail reads stored on ai_handles plus any newer events.
create view v_handle_state as
with ins as (
  select lead_id, max(occurred_at) as at from events where type in ('reply', 'colleague_reply') group by lead_id
), outs as (
  select lead_id, max(occurred_at) as at from events where type in ('sent', 'team_message', 'team_reply') group by lead_id
)
select h.id as handle_id, h.lead_id, h.state, h.account_id, h.inbox, h.thread_id, l.stage, l.added_by,
       greatest(h.last_in_at, ins.at) as in_at,
       greatest(h.last_out_at, outs.at) as out_at
  from ai_handles h
  join leads l on l.id = h.lead_id
  left join ins on ins.lead_id = h.lead_id
  left join outs on outs.lead_id = h.lead_id;
alter view v_handle_state set (security_invoker = true);
revoke all on v_handle_state from anon, authenticated;

-- Opens and closes notifications. Run every 15 minutes (cron 'refresh-notifications') and before each morning email.
create function refresh_notifications() returns jsonb language plpgsql as $$
declare
  v_days int := coalesce((setting('no_reply_days') #>> '{}')::int, 3);
  v_closed int;
  v_reply int;
  v_quiet int;
begin
  update notifications n set resolved_at = now()
    from v_handle_state s
   where s.handle_id = n.handle_id and n.resolved_at is null
     and ((n.kind = 'reply_needed' and (coalesce(s.out_at, '-infinity') > n.anchor or coalesce(s.in_at, '-infinity') > n.anchor
                                        or s.state = 'off'))
       or (n.kind = 'no_reply' and (coalesce(s.in_at, '-infinity') > n.anchor or coalesce(s.out_at, '-infinity') > n.anchor
                                    or s.state <> 'open' or s.stage in ('won', 'lost', 'not_interested'))));
  get diagnostics v_closed = row_count;

  insert into notifications (handle_id, kind, anchor)
  select s.handle_id, 'reply_needed', s.in_at from v_handle_state s
   where s.added_by <> 'test' and s.state <> 'off' and s.in_at is not null and (s.out_at is null or s.in_at > s.out_at)
  on conflict do nothing;
  get diagnostics v_reply = row_count;

  insert into notifications (handle_id, kind, anchor)
  select s.handle_id, 'no_reply', s.out_at from v_handle_state s
   where s.added_by <> 'test' and s.state = 'open' and s.stage not in ('won', 'lost', 'not_interested')
     and s.out_at is not null and (s.in_at is null or s.out_at > s.in_at)
     and s.out_at <= now() - make_interval(days => v_days)
  on conflict do nothing;
  get diagnostics v_quiet = row_count;

  return jsonb_build_object('closed', v_closed, 'new_reply_needed', v_reply, 'new_no_reply', v_quiet);
end $$;

-- Open notifications with what the email and the page need. Internal (the notify function and ai_conversion).
create function notifications_open() returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', n.id, 'handle_id', n.handle_id, 'kind', n.kind, 'anchor', n.anchor, 'created_at', n.created_at,
           'emailed', n.emailed_at is not null,
           'days', floor(extract(epoch from now() - n.anchor) / 86400)::int,
           'name', coalesce(l.full_name, l.first_name, l.email::text), 'company', l.company,
           'inbox', h.inbox, 'inbox_name', coalesce(a.signature_name, a.owner_name, 'Main Gmail'), 'watched', h.account_id is not null,
           'thread_url', case when h.thread_id is not null
                              then 'https://mail.google.com/mail/?authuser=' || h.inbox || '#all/' || h.thread_id end)
         order by n.kind, n.anchor), '[]')
    from notifications n
    join ai_handles h on h.id = n.handle_id
    join leads l on l.id = h.lead_id
    left join accounts a on a.id = h.account_id
   where n.dismissed_at is null and n.resolved_at is null and l.added_by <> 'test'
$$;

-- Dismiss one from the dashboard (admin keys only). It stays dismissed for that message; a new message opens a new one.
create function notification_dismiss(p_key text, p_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  k dashboard_keys := dashboard_key_row(p_key);
begin
  if k.id is null or k.account_id is not null then raise exception 'not allowed' using errcode = '42501'; end if;
  update notifications set dismissed_at = now() where id = p_id and dismissed_at is null;
  return found;
end $$;

-- The page reads the open notifications with everything else on AI Conversion.
create or replace function ai_conversion_notifications(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k dashboard_keys := dashboard_key_row(p_key);
begin
  if k.id is null or k.account_id is not null then return null; end if;
  return notifications_open();
end $$;

revoke execute on function refresh_notifications(), notifications_open() from public, anon, authenticated;
revoke execute on function notification_dismiss(text, uuid), ai_conversion_notifications(text) from public, authenticated;
grant execute on function notification_dismiss(text, uuid), ai_conversion_notifications(text) to anon, service_role;

select cron.schedule('refresh-notifications', '*/15 * * * *', $$select refresh_notifications()$$);
