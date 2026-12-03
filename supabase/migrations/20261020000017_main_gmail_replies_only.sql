-- The main Gmail as a replies-only account (20 Oct: "send it from the main Gmail itself", Option 1), and an
-- outbox for single emails he approved, sent at a set time by send-due.
--
-- main@example.com may now be an account, but only with role 'replies_only': the system reads it and sends
-- approved replies inside conversations that already exist there, never a cold email. Its daily_cap is 0, and the plan
-- builder only uses role 'sender' accounts. New leads also go to Gmail accounts only, until the Hostinger mailboxes'
-- replies are read over IMAP (without that, a reply there would not stop the follow-ups).

alter table accounts add column role text not null default 'sender' check (role in ('sender', 'replies_only'));
alter table accounts drop constraint accounts_not_main;
alter table accounts add constraint accounts_not_main check (email <> 'main@example.com' or role = 'replies_only');
alter table accounts add constraint accounts_replies_only_no_cap check (role <> 'replies_only' or daily_cap = 0);

insert into accounts (email, owner_name, owner_alert_email, signature_name, daily_cap, status, role)
values ('main@example.com', 'the owner', 'owner@example.com', 'the owner', 0, 'pending_oauth', 'replies_only')
on conflict (email) do nothing;

update settings set note = 'Main account: never sends cold email; it is a replies_only account (0017)' where key = 'blocked_sender';

-- The main Gmail threads of the conversations that live there, so check-inbox can match replies once it reads that inbox.
update leads l set thread_id = h.thread_id
  from ai_handles h
 where h.lead_id = l.id and h.inbox = 'main@example.com' and h.thread_id is not null and l.thread_id is null;

-- ---------------------------------------------------------------- outbox
-- One email the owner approved, sent exactly as written at send_at by send-due. In an existing thread when thread_id is
-- set (a replies_only account may send nothing else). If the lead writes after the email was approved, it is held
-- and the owner is told. Sent late by more than 3 hours, it moves to the same time the next day.
create table outbox (
  id               uuid primary key default gen_random_uuid(),
  account_id       uuid not null references accounts (id),
  lead_id          uuid references leads (id),
  to_address       text not null,
  cc_addresses     text[] not null default '{}',
  subject          text not null,
  body             text not null,            -- sent exactly as written; plain text plus the same words in HTML
  thread_id        text,                     -- the Gmail thread to answer in
  in_reply_to      text,                     -- Message-ID answered; empty = the thread's latest real message
  references_ids   text,
  send_at          timestamptz not null,
  status           text not null default 'scheduled'
                   check (status in ('scheduled', 'sending', 'sent', 'held', 'failed', 'cancelled')),
  approved_by      text not null,            -- who approved it, where and when
  note             text,
  hold_reason      text,
  attempts         int not null default 0,
  sent_at          timestamptz,
  gmail_message_id text,
  error            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index outbox_due on outbox (status, send_at);
create trigger outbox_touch before update on outbox for each row execute function touch_updated_at();
alter table outbox enable row level security;
revoke all on table outbox from anon, authenticated;

-- ---------------------------------------------------------------- plan builder: sending Gmail accounts only
CREATE OR REPLACE FUNCTION public.build_send_plan(p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
declare
  v_plan_date date        := (p_now at time zone 'Asia/Kolkata')::date;
  v_start     timestamptz := p_now + make_interval(mins => setting('approval_lead_minutes')::int);
  v_end       timestamptz := v_start + make_interval(hours => setting('plan_window_hours')::int);
  v_max_new   int  := setting('max_new_per_day')::int;
  v_max_fu    int  := setting('max_followups_per_day')::int;
  v_cap       int  := least(v_max_new + v_max_fu,
                            setting('per_account_cap')::int * (select count(*) from accounts where status = 'active' and role = 'sender' and provider = 'gmail')::int);
  v_gap_min   int  := (setting('gap_seconds') ->> 0)::int;
  v_gap_max   int  := (setting('gap_seconds') ->> 1)::int;
  v_from      time := (setting('local_window') ->> 0)::time;
  v_to        time := (setting('local_window') ->> 1)::time;
  v_plan      send_plans;
  v_skipped   jsonb := '[]';
  v_total     int := 0;
  v_new       int := 0;
  v_fu        int := 0;
  v_weekend   int := 0;
  v_acc       uuid;
  v_why       text;
  v_wait      boolean;
  v_prev      timestamptz;
  v_prev_slot timestamptz;
  v_t         timestamptz;
  c           record;
  a           record;
  it          record;
  r           record;
begin
  select * into v_plan from send_plans where plan_date = v_plan_date for update;
  if found then
    if v_plan.status = 'approved' then
      return jsonb_build_object('plan_id', v_plan.id, 'plan_date', v_plan_date, 'status', 'approved',
                                'note', 'already approved, left as it is');
    end if;
    delete from send_plans where id = v_plan.id;
  end if;
  -- Older plans nobody approved can no longer be approved; their leads come back in this one.
  update send_plans set status = 'expired'
   where status in ('draft', 'awaiting_approval') and plan_date < v_plan_date;

  insert into send_plans (plan_date, window_start, window_end)
  values (v_plan_date, v_start, v_end) returning * into v_plan;

  for c in
    with l as (
      select l.*, (setting('sequence_length') ->> l.sequence)::int as seq_len,
             (v_start at time zone l.time_zone) as local_start
        from leads l
       where l.status in ('queued', 'active', 'ooo')
         -- a lead already waiting in an approved plan that is still running stays out
         and not exists (select 1 from plan_items p join send_plans sp on sp.id = p.plan_id
                          where p.lead_id = l.id and p.status in ('planned', 'sending')
                            and sp.status = 'approved' and sp.window_end > p_now)
    ), d as (
      select l.*, case when local_start::time <= v_from then local_start::date
                       else local_start::date + 1 end as send_day
        from l
    )
    select d.id, d.email, d.company, d.status, d.account_id, d.time_zone, d.send_day,
           d.current_step + 1 as step,
           case when d.status = 'queued' then 'new' else 'followup' end as kind,
           (d.send_day + v_from) at time zone d.time_zone as slot_from,
           extract(isodow from d.send_day) >= 6 as weekend
      from d
     where (d.status = 'queued' and d.current_step = 0)
        or (d.status = 'active' and d.current_step between 1 and d.seq_len - 1
            and d.next_due_date <= d.send_day)
        or (d.status = 'ooo' and d.current_step between 1 and d.seq_len - 1
            and d.ooo_until < d.send_day and coalesce(d.next_due_date, d.send_day) <= d.send_day)
     order by (d.status = 'queued'), d.next_due_date nulls last, d.current_step desc, d.created_at, d.id
  loop
    if c.slot_from >= v_end then continue; end if;
    if c.weekend then v_weekend := v_weekend + 1; continue; end if;

    if c.status = 'ooo' then
      update leads set status = 'active', status_reason = 'back from out of office' where id = c.id;
      insert into events (lead_id, account_id, type, detail)
      values (c.id, c.account_id, 'status_change',
              jsonb_build_object('from', 'ooo', 'to', 'active', 'reason', 'back from out of office'));
    end if;

    v_why := plan_block_reason(c.id);
    v_wait := false;
    v_acc := null;
    if v_why is null then
      v_wait := true;
      if v_total >= v_cap then
        v_why := 'daily cap of ' || v_cap || ' reached';
      elsif c.kind = 'new' and v_new >= v_max_new then
        v_why := 'new lead limit of ' || v_max_new || ' reached';
      elsif c.kind = 'followup' and v_fu >= v_max_fu then
        v_why := 'follow-up limit of ' || v_max_fu || ' reached';
      elsif c.kind = 'followup' then
        -- follow-ups stay on their account, in Email 1's thread
        select acc.id into v_acc from accounts acc
         where acc.id = c.account_id and acc.status = 'active' and acc.role = 'sender'
           and acc.daily_cap > (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id);
        if v_acc is null then v_why := 'its account is paused or full'; end if;
      else
        select acc.id into v_acc from accounts acc
         where acc.status = 'active' and acc.role = 'sender' and acc.provider = 'gmail'
           and acc.daily_cap > (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id)
         order by acc.daily_cap - (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id) desc,
                  acc.created_at
         limit 1;
        if v_acc is null then
          v_why := 'no account has room';
        else
          update leads set account_id = v_acc where id = c.id;
        end if;
      end if;
    end if;

    if v_why is null then
      v_wait := false;
      begin
        select * into r from render_step(c.id, c.step);
        if not r.approved then
          v_why := 'Email ' || c.step || ' template not approved yet';
        elsif cardinality(r.missing) > 0 then
          v_why := 'placeholder not filled: ' || array_to_string(r.missing, ', ');
        elsif r.subject ~ '[\u2013\u2014]| - ' or r.body ~ '[\u2013\u2014]| - ' then   -- en dash, em dash, " - "
          v_why := 'dash in the copy';
        end if;
      exception when others then
        v_why := 'cannot render Email ' || c.step || ': ' || sqlerrm;
      end;
    end if;

    if v_why is not null then
      v_skipped := v_skipped || jsonb_build_object('lead_id', c.id, 'email', c.email, 'company', c.company,
                     'step', c.step, 'kind', case when v_wait then 'wait' else 'skip' end, 'reason', v_why);
      continue;
    end if;

    -- send_at holds the start of the lead's local window until the slots are handed out below
    insert into plan_items (plan_id, lead_id, account_id, step, send_at, subject, body)
    values (v_plan.id, c.id, v_acc, c.step, c.slot_from, r.subject, r.body);
    v_total := v_total + 1;
    if c.kind = 'new' then v_new := v_new + 1; else v_fu := v_fu + 1; end if;
  end loop;

  -- Slots: per account, leads that share a local window go out as one run, gap_seconds apart,
  -- starting at a random point that still leaves room for the whole run.
  for a in select distinct account_id from plan_items where plan_id = v_plan.id loop
    v_prev := null;
    v_prev_slot := null;
    for it in
      select p.id, p.lead_id, p.step, p.send_at as slot_from,
             least(p.send_at + (v_to - v_from), v_end) as slot_to,
             count(*) over (partition by p.send_at) as run_size
        from plan_items p
       where p.plan_id = v_plan.id and p.account_id = a.account_id
       order by p.send_at, random()
    loop
      if v_prev_slot is distinct from it.slot_from then
        -- a run of n sends has n - 1 gaps, so start anywhere that still leaves room for them all
        v_t := date_trunc('second', it.slot_from + random() * greatest(
                 it.slot_to - it.slot_from - make_interval(secs => (it.run_size - 1) * v_gap_max), interval '0'));
        if v_prev is not null then
          v_t := greatest(v_t, v_prev + make_interval(secs => v_gap_min));
        end if;
      else
        v_t := v_prev + make_interval(secs => v_gap_min + floor(random() * (v_gap_max - v_gap_min + 1)));
      end if;

      if v_t >= it.slot_to then
        delete from plan_items where id = it.id;
        v_skipped := v_skipped || (select jsonb_build_object('lead_id', l.id, 'email', l.email, 'company', l.company,
                       'step', it.step, 'kind', 'wait', 'reason', 'no free slot in the send window')
                       from leads l where l.id = it.lead_id);
        continue;
      end if;

      update plan_items set send_at = v_t where id = it.id;
      v_prev := v_t;
      v_prev_slot := it.slot_from;
    end loop;
  end loop;

  update send_plans sp set status = 'awaiting_approval', skipped = v_skipped,
         summary = jsonb_build_object(
           'daily_cap',  v_cap,
           'items',      (select count(*) from plan_items p where p.plan_id = sp.id),
           'follow_ups', (select count(*) from plan_items p where p.plan_id = sp.id and p.step > 1),
           'new_leads',  (select count(*) from plan_items p where p.plan_id = sp.id and p.step = 1),
           'per_account', coalesce((select jsonb_object_agg(acc.email, n) from
                            (select p.account_id, count(*) as n from plan_items p where p.plan_id = sp.id group by 1) x
                            join accounts acc on acc.id = x.account_id), '{}'),
           'skipped',    (select count(*) from jsonb_array_elements(v_skipped) e where e ->> 'kind' = 'skip'),
           'waiting',    (select count(*) from jsonb_array_elements(v_skipped) e where e ->> 'kind' = 'wait'),
           'weekend_waiting', v_weekend)
   where sp.id = v_plan.id
   returning * into v_plan;

  return jsonb_build_object('plan_id', v_plan.id, 'plan_date', v_plan.plan_date, 'status', v_plan.status,
                            'window_start', v_plan.window_start, 'window_end', v_plan.window_end) || v_plan.summary;
end $function$
;

-- ---------------------------------------------------------------- dashboard: sending accounts only on the cards
CREATE OR REPLACE FUNCTION public.dashboard(p_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
        from accounts a where a.role = 'sender' and (v_admin or a.id = v_acc)), '[]'),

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
end $function$
;
