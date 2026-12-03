-- Dashboard (task 9.5). The page at your-app.vercel.app/dashboard reads everything through
-- dashboard(key) and dashboard_lead(key, lead) with the public (publishable) key. A dashboard key is a long
-- random secret kept in the private dashboard link; only its sha256 is stored here. An admin key (account_id
-- null) sees every account; an account key sees only that account's CRM. Read only: nothing here changes data.
-- Test leads (added_by = 'test') never show.

create table dashboard_keys (
  id           uuid primary key default gen_random_uuid(),
  key_hash     text not null unique,                 -- sha256 hex of the key; the key itself is never stored
  label        text not null,                        -- who it is for, e.g. "The owner (all accounts)"
  account_id   uuid references accounts (id),        -- null = every account
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
alter table dashboard_keys enable row level security;
revoke all on table dashboard_keys from anon, authenticated;

-- New key; returns it once. Run by an admin through run-sql.sh, never from the page.
create function create_dashboard_key(p_label text, p_account citext default null) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_key text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  v_acc uuid;
begin
  if p_account is not null then
    select id into v_acc from accounts where email = p_account;
    if v_acc is null then raise exception 'no account %', p_account; end if;
  end if;
  insert into dashboard_keys (key_hash, label, account_id)
  values (encode(sha256(convert_to(v_key, 'UTF8')), 'hex'), p_label, v_acc);
  return v_key;
end $$;

-- The key's row, or null when it is wrong or revoked. Internal.
create function dashboard_key_row(p_key text) returns dashboard_keys
language sql stable security definer set search_path = public as $$
  select * from dashboard_keys
   where p_key is not null and length(p_key) >= 32 and revoked_at is null
     and key_hash = encode(sha256(convert_to(p_key, 'UTF8')), 'hex')
$$;

create function dashboard(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k       dashboard_keys := dashboard_key_row(p_key);
  v_acc   uuid;
  v_admin boolean;
  v_today date := (now() at time zone 'Asia/Kolkata')::date;
  v_from  timestamptz;
begin
  if k.id is null then return null; end if;
  update dashboard_keys set last_used_at = now()
   where id = k.id and (last_used_at is null or last_used_at < now() - interval '5 minutes');
  v_acc := k.account_id;
  v_admin := v_acc is null;
  v_from := (v_today - 59)::timestamp at time zone 'Asia/Kolkata';

  return jsonb_build_object(
    'meta', jsonb_build_object(
      'generated_at', now(), 'today', v_today, 'today_label', to_char(v_today, 'Dy DD Mon'),
      'admin', v_admin, 'key_label', k.label,
      'per_account_cap', setting('per_account_cap'), 'max_new', setting('max_new_per_day'),
      'max_followups', setting('max_followups_per_day')),

    'accounts', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', a.id, 'email', a.email, 'name', coalesce(a.signature_name, a.owner_name), 'owner_name', a.owner_name,
               'status', a.status, 'paused_reason', a.paused_reason, 'daily_cap', a.daily_cap,
               'sent_today', (select count(*) from events e join leads l on l.id = e.lead_id
                               where e.account_id = a.id and e.type = 'sent' and l.added_by <> 'test'
                                 and (e.occurred_at at time zone 'Asia/Kolkata')::date = v_today),
               'replies_today', (select count(*) from events e join leads l on l.id = e.lead_id
                                  where e.account_id = a.id and e.type in ('reply', 'colleague_reply') and l.added_by <> 'test'
                                    and (e.occurred_at at time zone 'Asia/Kolkata')::date = v_today),
               'bounces_today', (select count(*) from events e join leads l on l.id = e.lead_id
                                  where e.account_id = a.id and e.type = 'bounce' and l.added_by <> 'test'
                                    and (e.occurred_at at time zone 'Asia/Kolkata')::date = v_today),
               'planned_today', (select count(*) from plan_items i join send_plans p on p.id = i.plan_id
                                   join leads l on l.id = i.lead_id
                                  where i.account_id = a.id and l.added_by <> 'test' and i.status in ('planned', 'sending')
                                    and p.status in ('awaiting_approval', 'approved')
                                    and (i.send_at at time zone 'Asia/Kolkata')::date = v_today),
               'leads', (select count(*) from leads l where l.account_id = a.id and l.added_by <> 'test'),
               'in_sequence', (select count(*) from leads l where l.account_id = a.id and l.added_by <> 'test'
                                 and l.status in ('queued', 'active', 'ooo')),
               'replied', (select count(*) from leads l where l.account_id = a.id and l.added_by <> 'test'
                             and l.first_reply_at is not null),
               'won', (select count(*) from leads l where l.account_id = a.id and l.added_by <> 'test' and l.stage = 'won'))
             order by a.created_at)
        from accounts a where v_admin or a.id = v_acc), '[]'),

    -- 60 IST days, oldest first: enough for "last 30 days vs the 30 before".
    'daily', (
      with ev as (
        select (e.occurred_at at time zone 'Asia/Kolkata')::date as d, e.type, e.step, e.detail
          from events e join leads l on l.id = e.lead_id
         where l.added_by <> 'test' and (v_admin or l.account_id = v_acc) and e.occurred_at >= v_from
      )
      select jsonb_agg(jsonb_build_object(
               'day', g.d, 'sent', c.sent, 'new_leads', c.new_leads, 'replies', c.replies,
               'interested', c.interested, 'not_interested', c.not_interested, 'other_replies', c.replies - c.interested - c.not_interested,
               'ooo', c.ooo, 'bounced_unsubscribed', c.bounced_unsubscribed, 'won', c.won)
             order by g.d)
        from (select generate_series(v_today - 59, v_today, interval '1 day')::date as d) g
        cross join lateral (
          select count(*) filter (where ev.type = 'sent') as sent,
                 count(*) filter (where ev.type = 'sent' and ev.step = 1) as new_leads,
                 count(*) filter (where ev.type in ('reply', 'colleague_reply')) as replies,
                 count(*) filter (where ev.type in ('reply', 'colleague_reply')
                                    and ev.detail ->> 'intent' in ('interested', 'accepted')) as interested,
                 count(*) filter (where ev.type in ('reply', 'colleague_reply')
                                    and ev.detail ->> 'intent' in ('not_interested', 'declined')) as not_interested,
                 count(*) filter (where ev.type = 'ooo') as ooo,
                 count(*) filter (where ev.type in ('bounce', 'unsubscribe')) as bounced_unsubscribed,
                 count(*) filter (where ev.type = 'stage_change' and ev.detail ->> 'to' = 'won') as won
            from ev where ev.d = g.d) c),

    'leads', coalesce((
      with s as (
        select e.lead_id, jsonb_object_agg(e.step::text, e.occurred_at) as sent
          from events e where e.type = 'sent' and e.step is not null group by e.lead_id
      ), pi as (
        select distinct on (i.lead_id) i.lead_id, i.step, i.send_at, i.status, p.status as plan_status
          from plan_items i join send_plans p on p.id = i.plan_id
         where i.status in ('planned', 'sending') and p.status in ('awaiting_approval', 'approved')
           and p.window_end > now()
         order by i.lead_id, i.send_at
      ), lr as (
        select e.lead_id, max(e.occurred_at) as last_reply from events e
         where e.type in ('reply', 'colleague_reply') group by e.lead_id
      ), tm as (
        select e.lead_id, max(e.occurred_at) as last_team from events e
         where e.type in ('team_message', 'team_reply') group by e.lead_id
      ), le as (
        select distinct on (e.lead_id) e.lead_id, e.type, e.occurred_at from events e
         where e.type <> 'stage_change' order by e.lead_id, e.occurred_at desc
      )
      select jsonb_agg(jsonb_build_object(
               'id', l.id, 'name', coalesce(l.full_name, l.first_name, l.email::text), 'first_name', l.first_name,
               'email', l.email, 'company', l.company, 'title', l.title, 'country', l.country, 'tz', l.time_zone,
               'brand', l.brand, 'model', l.model_token, 'variant', l.variant, 'sequence', l.sequence,
               'seq_len', (setting('sequence_length') ->> l.sequence)::int,
               'account', a.email, 'account_name', coalesce(a.signature_name, a.owner_name),
               'status', l.status, 'stage', l.stage, 'col', (pipeline_column(l)).col, 'col_order', (pipeline_column(l)).col_order,
               'step', l.current_step, 'next_due', l.next_due_date, 'ooo_until', l.ooo_until, 'last_sent_at', l.last_sent_at,
               'first_reply_at', l.first_reply_at, 'replied_after_step', l.replied_after_step,
               'evidence', l.stage_evidence, 'stage_updated_at', l.stage_updated_at, 'created_at', l.created_at,
               'sent', coalesce(s.sent, '{}'),
               'planned', case when pi.lead_id is null then null else jsonb_build_object(
                            'step', pi.step, 'send_at', pi.send_at, 'status', pi.status, 'plan_status', pi.plan_status) end,
               'needs_reply', lr.last_reply is not null and l.stage not in ('won', 'lost', 'not_interested')
                              and (tm.last_team is null or tm.last_team < lr.last_reply),
               'last_activity', coalesce(le.occurred_at, l.created_at), 'last_activity_type', le.type,
               'thread_url', case when l.thread_id is not null and a.email is not null
                                  then 'https://mail.google.com/mail/?authuser=' || a.email || '#all/' || l.thread_id end)
             order by coalesce(le.occurred_at, l.created_at) desc)
        from leads l
        left join accounts a on a.id = l.account_id
        left join s on s.lead_id = l.id
        left join pi on pi.lead_id = l.id
        left join lr on lr.lead_id = l.id
        left join tm on tm.lead_id = l.id
        left join le on le.lead_id = l.id
       where l.added_by <> 'test' and (v_admin or l.account_id = v_acc)), '[]'),

    'plan', (
      select jsonb_build_object(
               'plan_date', p.plan_date, 'label', to_char(p.window_start at time zone 'Asia/Kolkata', 'Dy DD Mon'),
               'status', case when p.status = 'awaiting_approval' and now() >= p.window_end then 'expired' else p.status end,
               'window_start', p.window_start, 'window_end', p.window_end, 'approved_at', p.approved_at,
               'summary', case when v_admin then p.summary end,
               'approve_url', case when v_admin and p.status = 'awaiting_approval' and now() < p.window_end
                                   then (setting('approval_page_url') #>> '{}') || '?token=' || p.approval_token end)
        from send_plans p order by p.plan_date desc limit 1),

    -- Everything planned or sent from the start of today (IST) to 24 hours ahead.
    'schedule', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'lead_id', l.id, 'name', coalesce(l.full_name, l.first_name, l.email::text), 'email', l.email,
               'company', l.company, 'account', a.email, 'account_name', coalesce(a.signature_name, a.owner_name),
               'step', i.step, 'send_at', i.send_at, 'ist_day', (i.send_at at time zone 'Asia/Kolkata')::date,
               'ist', to_char(i.send_at at time zone 'Asia/Kolkata', 'HH24:MI'),
               'local', to_char(i.send_at at time zone l.time_zone, 'HH24:MI'), 'tz', l.time_zone,
               'subject', i.subject, 'status', i.status, 'skip_reason', i.skip_reason, 'plan_status', p.status)
             order by i.send_at)
        from plan_items i
        join send_plans p on p.id = i.plan_id
        join leads l on l.id = i.lead_id
        join accounts a on a.id = i.account_id
       where l.added_by <> 'test' and (v_admin or i.account_id = v_acc)
         and p.status in ('awaiting_approval', 'approved')
         and i.send_at >= v_today::timestamp at time zone 'Asia/Kolkata'
         and i.send_at < now() + interval '24 hours'), '[]'),

    'replies', coalesce((
      select jsonb_agg(y.x order by y.at desc)
        from (select e.occurred_at as at, jsonb_build_object(
                       'id', e.id, 'type', e.type, 'intent', e.detail ->> 'intent', 'summary', e.detail ->> 'summary',
                       'text', left(e.detail ->> 'text', 600), 'from', e.detail ->> 'from', 'at', e.occurred_at,
                       'return_date', e.detail ->> 'return_date', 'lead_id', l.id,
                       'name', coalesce(l.full_name, l.first_name, l.email::text), 'company', l.company, 'email', l.email,
                       'account', a.email, 'account_name', coalesce(a.signature_name, a.owner_name),
                       'thread_url', case when e.thread_id is not null and a.email is not null
                                          then 'https://mail.google.com/mail/?authuser=' || a.email || '#all/' || e.thread_id end) as x
                from events e
                join leads l on l.id = e.lead_id
                left join accounts a on a.id = coalesce(e.account_id, l.account_id)
               where l.added_by <> 'test' and (v_admin or l.account_id = v_acc)
                 and e.type in ('reply', 'colleague_reply', 'ooo', 'bounce', 'unsubscribe')
               order by e.occurred_at desc limit 100) y), '[]'),

    'health', case when v_admin then (select jsonb_object_agg(worker, last_seen_at) from heartbeats) end
  );
end $$;

-- One lead in full: every event with its text, and every planned or sent email with its body.
create function dashboard_lead(p_key text, p_lead uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k dashboard_keys := dashboard_key_row(p_key);
  l leads;
begin
  if k.id is null then return null; end if;
  select * into l from leads where id = p_lead and added_by <> 'test' and (k.account_id is null or account_id = k.account_id);
  if l.id is null then return null; end if;
  return jsonb_build_object(
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
               'type', e.type, 'at', e.occurred_at, 'step', e.step, 'source', e.label_source,
               'intent', e.detail ->> 'intent', 'summary', e.detail ->> 'summary', 'from', e.detail ->> 'from',
               'subject', e.detail ->> 'subject', 'text', left(e.detail ->> 'text', 3000),
               'stage_from', e.detail ->> 'from', 'stage_to', e.detail ->> 'to', 'evidence', e.detail ->> 'evidence',
               'reason', e.detail ->> 'reason', 'return_date', e.detail ->> 'return_date')
             order by e.occurred_at)
        from events e where e.lead_id = l.id), '[]'),
    'emails', coalesce((
      select jsonb_agg(jsonb_build_object(
               'step', i.step, 'send_at', i.send_at, 'sent_at', i.sent_at, 'status', i.status, 'skip_reason', i.skip_reason,
               'subject', i.subject, 'body', i.body)
             order by i.send_at)
        from plan_items i where i.lead_id = l.id and i.status <> 'removed'), '[]'));
end $$;

revoke execute on function create_dashboard_key(text, citext), dashboard_key_row(text) from public, anon, authenticated;
revoke execute on function dashboard(text), dashboard_lead(text, uuid) from public, authenticated;
grant execute on function dashboard(text), dashboard_lead(text, uuid) to anon, service_role;
