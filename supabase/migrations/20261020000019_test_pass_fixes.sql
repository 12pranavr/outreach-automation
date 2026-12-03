-- Fixes from the test pass of 20 Oct (CLAUDE.md §12).
-- Sending: a send that went out is recorded in one step (record_send), rows a dead run left in 'sending' can be
--   checked against Gmail (claimed_at), follow-ups close only when they really found no room, new leads that can
--   never go out are rejected instead of holding room, updates that race with the inbox reader are guarded.
-- Reading: a retry list for messages that failed, reconnecting keeps the inbox cursor, cross-mailbox dedupe.
-- Imports: stricter checks, one bad row no longer stops the file, blocked companies match by name and sub-domain.

-- ---------------------------------------------------------------- sending
alter table plan_items add column claimed_at timestamptz;     -- when a run took it; a run that died is found by this
alter table outbox add column claimed_at timestamptz;
alter table outbox add column moves int not null default 0;    -- days it was moved; after 3 it is held and the owner told

-- Everything that follows a send that went out, in one transaction: the item, the 'sent' event, the lead (step,
-- next due date, thread ids at Email 1, stage). A reply or stop recorded at the same moment wins: the status only
-- moves on for a lead still in the sequence. Called by send-due right after Gmail accepted the email, and again by
-- its check of half-finished sends; a second call does nothing.
create or replace function record_send(p_item uuid, p_thread text, p_gmail_id text, p_rfc text, p_sent_at timestamptz)
returns jsonb language plpgsql set search_path = public as $$
declare
  it     plan_items;
  l      leads;
  v_last boolean;
  v_due  date;
begin
  select * into it from plan_items where id = p_item for update;
  if not found then raise exception 'no plan item %', p_item; end if;
  if it.status = 'sent' then return jsonb_build_object('already', true); end if;
  select * into l from leads where id = it.lead_id for update;
  v_last := it.step >= coalesce((setting('sequence_length') ->> l.sequence)::int, 11);
  v_due := case when v_last then null else next_due_date(l.sequence, it.step, p_sent_at, l.time_zone) end;

  update plan_items set status = 'sent', sent_at = p_sent_at, gmail_message_id = p_gmail_id, skip_reason = null
   where id = it.id;
  insert into events (lead_id, account_id, type, step, thread_id, gmail_message_id, occurred_at, detail)
  values (l.id, it.account_id, 'sent', it.step, p_thread, p_gmail_id, p_sent_at,
          jsonb_build_object('subject', it.subject, 'plan_item', it.id));
  update leads set
    current_step     = greatest(current_step, it.step),
    last_sent_at     = p_sent_at,
    next_due_date    = v_due,
    status           = case when status in ('queued', 'active') then case when v_last then 'done' else 'active' end
                            else status end,
    status_reason    = case when status in ('queued', 'active')
                            then case when v_last then 'sequence finished' else 'Email ' || it.step || ' sent' end
                            else status_reason end,
    thread_id        = case when it.step = 1 then p_thread else thread_id end,
    gmail_message_id = case when it.step = 1 then p_gmail_id else gmail_message_id end,
    rfc_message_id   = case when it.step = 1 then p_rfc else rfc_message_id end,
    subject          = case when it.step = 1 then it.subject else subject end,
    email1_body      = case when it.step = 1 then it.body else email1_body end
  where id = l.id;
  if it.step = 1 then
    perform advance_stage(l.id, 'emailed', 'Email 1 sent: ' || it.subject, p_sent_at);
  end if;
  return jsonb_build_object('lead', l.id, 'step', it.step, 'next_due_date', v_due, 'done', v_last);
end $$;

-- The same local time n days later (an outbox email that moves a day keeps its local hour across clock changes).
create or replace function shift_local_days(p_ts timestamptz, p_tz text, p_days int)
returns timestamptz language sql stable as $$
  select ((p_ts at time zone coalesce(p_tz, 'UTC')) + make_interval(days => p_days)) at time zone coalesce(p_tz, 'UTC')
$$;

-- ---------------------------------------------------------------- blocking
alter table suppression drop constraint suppression_value_type_check;
alter table suppression add constraint suppression_value_type_check check (value_type in ('email', 'domain', 'company'));

-- Text from a research file, tidied: zero-width characters dropped, non-breaking and repeated spaces made single.
create or replace function clean_text(t text) returns text language sql immutable as $$
  select nullif(btrim(regexp_replace(replace(regexp_replace(coalesce(t, ''), '[\u200B-\u200D\uFEFF]', '', 'g'),
                                             chr(160), ' '), '\s+', ' ', 'g')), '')
$$;

-- A company blocked by name: whole words, any case ("example motors" blocks "Example Motors Ltd").
create or replace function company_blocked(p_company text) returns text language sql stable as $$
  select 'blocked company: ' || s.reason || ' (' || s.value || ')'
    from suppression s
   where s.value_type = 'company'
     and (' ' || lower(regexp_replace(coalesce(p_company, ''), '[^[:alnum:]]+', ' ', 'g')) || ' ')
         like ('% ' || lower(s.value) || ' %')
   limit 1
$$;

insert into suppression (value, value_type, reason, note) values
  ('example motors', 'company', 'live_deal', 'Example Motors: working together (an example row; replace with your own)'),
  ('another example ltd', 'company', 'manual', 'Do not contact (an example row; replace with your own)')
on conflict (value, reason) do nothing;

-- A blocked domain also covers its sub-domains (uk.brand.com is blocked by brand.com).
CREATE OR REPLACE FUNCTION public.lead_block_reason(p_email citext, p_domain citext)
 RETURNS text
 LANGUAGE sql
 STABLE
AS $function$
  select coalesce(
    (select 'already a lead (' || status || ')' from leads where email = p_email limit 1),
    (select 'suppressed email: ' || reason from suppression
      where value_type = 'email' and value = p_email limit 1),
    (select 'suppressed domain: ' || reason from suppression
      where value_type = 'domain' and (value = p_domain or p_domain like '%.' || value) and not is_free_mail(p_domain)
      limit 1),
    (select 'domain already in sequence: ' || email from leads
      where domain = p_domain and not is_free_mail(p_domain)
        and status in ('waiting_approval', 'queued', 'active', 'ooo', 'replied') limit 1)
  )
$function$;

CREATE OR REPLACE FUNCTION public.plan_block_reason(p_lead uuid)
 RETURNS text
 LANGUAGE sql
 STABLE
AS $function$
  select coalesce(
    (select 'suppressed email: ' || s.reason from suppression s
      where s.value_type = 'email' and s.value = l.email
        and (l.current_step = 0 or s.reason <> 'emailed_history') limit 1),
    (select 'suppressed domain: ' || s.reason from suppression s
      where s.value_type = 'domain' and (s.value = l.domain or l.domain like '%.' || s.value)
        and not is_free_mail(l.domain)
        and (l.current_step = 0 or s.reason <> 'emailed_history') limit 1),
    company_blocked(l.company),
    (select 'domain already in sequence: ' || o.email from leads o
      where l.current_step = 0 and o.domain = l.domain and o.id <> l.id and not is_free_mail(l.domain)
        and (o.status in ('active', 'ooo', 'replied')
             or (o.status = 'queued' and (o.created_at, o.id) < (l.created_at, l.id)))
      limit 1))
  from leads l where l.id = p_lead
$function$;

CREATE OR REPLACE FUNCTION public.is_free_mail(d citext)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  select lower(d::text) = any (array['gmail.com','googlemail.com','yahoo.com','yahoo.co.in','yahoo.in','yahoo.co.uk',
    'yahoo.fr','yahoo.de','yahoo.es','yahoo.it','yahoo.com.br','yahoo.com.au','ymail.com','rocketmail.com',
    'outlook.com','outlook.in','outlook.fr','outlook.de','hotmail.com','hotmail.co.uk','hotmail.fr','hotmail.de',
    'hotmail.it','hotmail.es','live.com','live.in','live.co.uk','live.fr','msn.com','icloud.com','me.com','mac.com',
    'aol.com','proton.me','protonmail.com','pm.me','zoho.com','zohomail.in','yandex.com','yandex.ru','mail.ru',
    'gmx.com','gmx.de','gmx.net','web.de','mail.com','rediffmail.com','qq.com','163.com','126.com','naver.com'])
$function$;

-- ---------------------------------------------------------------- the plan builder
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
  v_weekends  boolean := coalesce(setting('send_on_weekends') = 'true'::jsonb, false);
  v_stale     int  := coalesce((setting('followup_stale_days') #>> '{}')::int, 5);
  v_new_ready int;
  v_plan      send_plans;
  v_skipped   jsonb := '[]';
  v_closed    jsonb := '[]';
  v_total     int := 0;
  v_new       int := 0;
  v_fu        int := 0;
  v_weekend   int := 0;
  v_acc       uuid;
  v_acc_state text;
  v_room      boolean;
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

  -- A follow-up that found no room in followup_stale_days approved plans is not sent late: the lead is closed instead
  -- (with 15 follow-up slots a day this is what ends most sequences after Email 2). Only waits for room count, so days
  -- without an approved plan, or with the lead's account paused, never close a lead.
  with closed as (
    update leads l set status = 'done',
           status_reason = 'Email ' || (l.current_step + 1) || ' found no room in ' || v_stale
                           || ' approved plans; closed instead of sending it late'
     where l.status = 'active' and l.next_due_date < v_plan_date - v_stale
       and (select count(distinct sp.id)
              from send_plans sp cross join lateral jsonb_array_elements(coalesce(sp.skipped, '[]')) e
             where sp.status = 'approved' and sp.plan_date >= l.next_due_date and sp.plan_date < v_plan_date
               and e ->> 'lead_id' = l.id::text and e ->> 'kind' = 'wait'
               and e ->> 'reason' ~ '^(daily cap|follow-up limit|its account is full|no free slot)') >= v_stale
    returning l.id, l.email, l.company, l.account_id, l.current_step
  ), logged as (
    insert into events (lead_id, account_id, type, detail)
    select id, account_id, 'status_change', jsonb_build_object('from', 'active', 'to', 'done',
           'reason', 'Email ' || (current_step + 1) || ' found no room') from closed
  )
  select coalesce(jsonb_agg(jsonb_build_object('lead_id', id, 'email', email, 'company', company, 'step', current_step + 1,
           'kind', 'closed', 'reason', 'found no room in ' || v_stale || ' approved plans, so its sequence ends here')), '[]')
    into v_closed from closed;

  insert into send_plans (plan_date, window_start, window_end)
  values (v_plan_date, v_start, v_end) returning * into v_plan;

  -- The day's total is fixed (new + follow-ups). New leads whose file date has come and that nothing blocks claim
  -- their share first; follow-ups get the rest, so a short file leaves more room for follow-ups.
  select count(*) into v_new_ready from leads
   where status = 'queued' and current_step = 0 and (start_on is null or start_on <= v_plan_date)
     and plan_block_reason(id) is null;
  v_max_fu := greatest(v_cap - least(v_max_new, v_new_ready), 0);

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
     where (d.status = 'queued' and d.current_step = 0 and (d.start_on is null or d.start_on <= v_plan_date))
        or (d.status = 'active' and d.current_step between 1 and d.seq_len - 1
            and d.next_due_date <= d.send_day)
        or (d.status = 'ooo' and d.current_step between 1 and d.seq_len - 1
            and d.ooo_until < d.send_day and coalesce(d.next_due_date, d.send_day) <= d.send_day)
     -- follow-ups first: the lowest email number first (Email 2 before Email 3 ...), then the longest waiting;
     -- then new leads, oldest file first
     order by (d.status = 'queued'), d.current_step, d.next_due_date nulls last, d.start_on nulls first, d.created_at, d.id
  loop
    if c.slot_from >= v_end then continue; end if;
    if c.weekend and not v_weekends then v_weekend := v_weekend + 1; continue; end if;

    if c.status = 'ooo' then
      -- only if it is still out of office: a reply recorded while the plan was being built wins
      update leads set status = 'active', status_reason = 'back from out of office' where id = c.id and status = 'ooo';
      if not found then continue; end if;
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
        v_acc_state := null;
        select acc.id, acc.status,
               acc.daily_cap > (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id)
          into v_acc, v_acc_state, v_room
          from accounts acc where acc.id = c.account_id and acc.role = 'sender' and acc.provider = 'gmail';
        if v_acc is null then
          v_why := 'its account does not send plan emails';
          v_wait := false;
        elsif v_acc_state <> 'active' then
          v_why := 'its account is ' || v_acc_state;
          v_acc := null;
        elsif not v_room then
          v_why := 'its account is full';
          v_acc := null;
        end if;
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
          update leads set account_id = v_acc where id = c.id and status = 'queued' and current_step = 0;
          if not found then
            v_why := 'it changed while the plan was being made';
            v_acc := null;
          end if;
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
      -- A new lead that can never go out (blocked, or its fields don't fit the template) is rejected now, so it doesn't
      -- hold its company or the new-lead room day after day. It is listed in the plan email.
      if c.kind = 'new' and not v_wait and v_why not like 'Email % template not approved%' then
        update leads set status = 'rejected', status_reason = 'left out of the plan: ' || v_why
         where id = c.id and status = 'queued';
        if found then
          insert into events (lead_id, type, detail)
          values (c.id, 'status_change', jsonb_build_object('from', 'queued', 'to', 'rejected', 'reason', v_why));
        end if;
      end if;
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

  update send_plans sp set status = 'awaiting_approval', skipped = v_closed || v_skipped,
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
           'closed',     jsonb_array_length(v_closed),
           'weekend_waiting', v_weekend)
   where sp.id = v_plan.id
   returning * into v_plan;

  return jsonb_build_object('plan_id', v_plan.id, 'plan_date', v_plan.plan_date, 'status', v_plan.status,
                            'window_start', v_plan.window_start, 'window_end', v_plan.window_end) || v_plan.summary;
end $function$;

-- The approval page shows a plan (lead addresses, every email) for two days after its window at most.
CREATE OR REPLACE FUNCTION public.plan_for_approval(p_token text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select jsonb_build_object(
    'plan_date', p.plan_date,
    'plan_label', to_char(p.window_start at time zone 'Asia/Kolkata', 'Dy DD Mon'),
    'status', case when p.status = 'awaiting_approval' and now() >= p.window_end then 'expired' else p.status end,
    'approved_ist', to_char(p.approved_at at time zone 'Asia/Kolkata', 'Dy DD Mon HH24:MI'),
    'first_send_ist', (select to_char(min(i.send_at) at time zone 'Asia/Kolkata', 'Dy HH24:MI')
                         from plan_items i where i.plan_id = p.id and i.status in ('planned', 'sending', 'sent')),
    'summary', p.summary,
    'skipped', p.skipped,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'account', a.email, 'account_name', a.signature_name,
               'lead_email', l.email, 'lead_name', coalesce(l.full_name, l.first_name), 'company', l.company,
               'time_zone', l.time_zone, 'step', i.step,
               'ist_time', to_char(i.send_at at time zone 'Asia/Kolkata', 'Dy HH24:MI'),
               'local_time', to_char(i.send_at at time zone l.time_zone, 'Dy HH24:MI'),
               'subject', i.subject, 'body', i.body, 'status', i.status, 'skip_reason', i.skip_reason)
             order by a.created_at, i.send_at)
        from plan_items i join leads l on l.id = i.lead_id join accounts a on a.id = i.account_id
       where i.plan_id = p.id), '[]'))
  from send_plans p
  where p.approval_token = p_token and length(p_token) >= 32 and p.window_end > now() - interval '2 days'
$function$;

-- ---------------------------------------------------------------- imports
-- Stricter checks: a real address (no mailto:, no example or test domains), no filler ("-", "N/A", "TBD"), no
-- brackets, links or dashes in what goes into the email, sane lengths, a region/city time zone. A row that fails for
-- any other reason is listed with the database's message instead of stopping the whole file.
CREATE OR REPLACE FUNCTION public.import_leads(p_rows jsonb, p_file_date date, p_source text DEFAULT 'cowork'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  r        jsonb;
  v_email  citext;
  v_domain citext;
  v_tz     text;
  v_var    text;
  v_why    text;
  v_added  jsonb := '[]';
  v_skip   jsonb := '[]';
  v_seen   text[] := '{}';
  v_id     uuid;
  v_dash   text := '[' || chr(8211) || chr(8212) || ']| - ';
  v_fill   text := '^(-+|n/?a|tbd|tbc|unknown|none|null|nil|\?+|x+|\.+|' || chr(8211) || '|' || chr(8212) || ')$';
  f        text;
  v        text;
  v_max    int;
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    begin
      v_email := lower(regexp_replace(regexp_replace(coalesce(r ->> 'email', ''), '^\s*mailto:', '', 'i'),
                                      '[\s<>\u200B-\u200D\uFEFF]', '', 'g'));
      v_domain := split_part(v_email::text, '@', 2);
      v_tz := clean_text(r ->> 'time_zone');
      v_var := lower(coalesce(clean_text(r ->> 'variant'), 'standard'));
      v_why := case
        when v_email::text !~ '^[a-z0-9._%+''-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$' then 'no valid email'
        when v_domain::text ~ '(^|\.)(example\.(com|net|org)|example|invalid|test|localhost|local)$' then 'a test or example address'
        when clean_text(r ->> 'first_name') is null then 'no first name'
        when clean_text(r ->> 'company') is null then 'no company'
        when clean_text(r ->> 'brand') is null then 'no brand'
        when clean_text(r ->> 'model') is null then 'no model'
        when clean_text(r ->> 'month') is null and v_var <> 'distributor' then 'no launch month'
        when v_var not in ('standard', 'upcoming', 'importer', 'distributor') then 'unknown variant ' || v_var
        when v_var in ('importer', 'distributor') and clean_text(r ->> 'country') is null then 'no country'
        when v_tz is null or v_tz !~ '^[A-Za-z]+/[A-Za-z0-9_+/-]+$' or v_tz ~* '^etc/' or not is_valid_time_zone(v_tz)
          then 'no valid time zone (use a name like Europe/London)'
        when v_email::text = any (v_seen) then 'twice in the file'
      end;
      -- what goes into the email copy must read as plain words
      if v_why is null then
        foreach f in array array['first_name', 'company', 'brand', 'model', 'month', 'country', 'full_name', 'title'] loop
          v := clean_text(r ->> f);
          continue when v is null;
          v_max := case f when 'company' then 120 when 'title' then 120 when 'full_name' then 80
                          when 'model' then 60 when 'country' then 60 else 40 end;
          if lower(v) ~ v_fill then
            v_why := 'placeholder value in ' || replace(f, '_', ' ') || ': ' || v;
          elsif v ~ '[\[\]{}<>]' then
            v_why := 'brackets in ' || replace(f, '_', ' ') || ': ' || v;
          elsif v ~* '(https?:|www\.|@)' then
            v_why := 'a link or address in ' || replace(f, '_', ' ');
          elsif f in ('first_name', 'brand', 'model', 'month', 'country') and v ~ v_dash then
            v_why := 'a dash in ' || replace(f, '_', ' ') || ': ' || v;
          elsif length(v) > v_max then
            v_why := replace(f, '_', ' ') || ' is too long';
          end if;
          exit when v_why is not null;
        end loop;
      end if;
      if v_why is null then v_why := lead_block_reason(v_email, v_domain); end if;
      if v_why is null then v_why := company_blocked(clean_text(r ->> 'company')); end if;
      if v_why is null and not is_free_mail(v_domain)
         and exists (select 1 from leads l where l.domain = v_domain and l.status = 'queued') then
        v_why := 'someone at this company is already waiting to start';
      end if;
      if v_why is not null then
        v_skip := v_skip || jsonb_build_object('email', coalesce(nullif(v_email::text, ''), r ->> 'email'),
                                               'company', r ->> 'company', 'reason', v_why);
        continue;
      end if;
      v_seen := v_seen || v_email::text;
      insert into leads (email, domain, first_name, full_name, title, company, country, time_zone, brand, model_token,
                         launch_month, variant, subject, email1_body, status, status_reason, added_by, research_batch,
                         start_on, opening_fact)
      values (v_email, v_domain, clean_text(r ->> 'first_name'), clean_text(r ->> 'full_name'),
              clean_text(r ->> 'title'), clean_text(r ->> 'company'), clean_text(r ->> 'country'), v_tz,
              clean_text(r ->> 'brand'), clean_text(r ->> 'model'), clean_text(r ->> 'month'), v_var,
              '(written by the plan)', '(written by the plan from the approved template)', 'queued',
              'from the ' || p_source || ' file for ' || p_file_date, p_source, p_file_date::text, p_file_date,
              clean_text(r ->> 'note'))
      returning id into v_id;
      v_added := v_added || jsonb_build_object('email', v_email, 'company', r ->> 'company', 'id', v_id);
    exception when others then
      v_skip := v_skip || jsonb_build_object('email', r ->> 'email', 'company', r ->> 'company',
                                             'reason', 'could not be added: ' || sqlerrm);
    end;
  end loop;
  return jsonb_build_object('file_date', p_file_date, 'added', jsonb_array_length(v_added), 'skipped', v_skip,
                            'added_leads', v_added);
end $function$;

-- ---------------------------------------------------------------- reading
-- Reconnecting an account keeps its inbox cursor, so mail that came in while it was cut off is still read (an old
-- cursor Gmail no longer knows falls back to a two-day search). A login that was paused because Google stopped
-- accepting it starts again by itself; a pause for bounces stays until someone lifts it.
CREATE OR REPLACE FUNCTION public.store_account_token(p_email citext, p_refresh_token text, p_history_id text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'vault'
AS $function$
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
         last_history_id = coalesce(last_history_id, p_history_id),
         status = case when status = 'pending_oauth'
                         or (status = 'paused' and paused_reason like 'the Google login%') then 'active' else status end,
         paused_reason = case when status = 'paused' and paused_reason like 'the Google login%' then null
                              else paused_reason end
   where id = acc.id;
  return acc.id;
end $function$;

-- Messages the inbox reader could not handle (a Gmail or database error, or out of time): tried again on the next
-- runs, up to 5 times, instead of being skipped for good when the cursor moves on.
create table inbox_pending (
  account_id uuid not null references accounts(id) on delete cascade,
  message_id text not null,
  tries      int  not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  primary key (account_id, message_id)
);
alter table inbox_pending enable row level security;
revoke all on inbox_pending from anon, authenticated;

-- The email's own Message-ID, so one reply seen in two of our inboxes counts once.
alter table events add column rfc_message_id text;
create index events_rfc_message_id on events (rfc_message_id) where rfc_message_id is not null;

-- "Interested" no longer pulls a lead back from a later stage (loom sent, call booked, proposal); it can still follow
-- "not interested". Won, lost and not interested always land; won is final.
CREATE OR REPLACE FUNCTION public.advance_stage(p_lead uuid, p_stage text, p_evidence text, p_at timestamp with time zone DEFAULT now())
 RETURNS boolean
 LANGUAGE plpgsql
AS $function$
declare cur text;
begin
  select stage into cur from leads where id = p_lead for update;
  if cur = p_stage or cur = 'won' then return false; end if;
  if stage_rank(p_stage) <= stage_rank(cur) and p_stage not in ('won', 'lost', 'not_interested')
     and not (p_stage = 'interested' and cur = 'not_interested') then
    return false;
  end if;
  update leads set stage = p_stage, stage_updated_at = p_at, stage_evidence = left(p_evidence, 500) where id = p_lead;
  insert into events (lead_id, type, detail, occurred_at)
  values (p_lead, 'stage_change', jsonb_build_object('from', cur, 'to', p_stage, 'evidence', left(p_evidence, 500)), p_at);
  return true;
end $function$;

-- An AI Handle's inbox and thread come from the same place: the reply's own inbox and thread when the reply has them,
-- the lead's otherwise (before, a reply in the main Gmail could be paired with a thread from another team inbox).
CREATE OR REPLACE FUNCTION public.ai_handle_from_reply()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
begin
  if new.type in ('reply', 'colleague_reply') and new.lead_id is not null then
    insert into ai_handles (lead_id, inbox, account_id, thread_id, source)
    select l.id, a.email, a.id,
           coalesce(new.thread_id, case when a.id = l.account_id then l.thread_id end), 'reply'
      from leads l join accounts a on a.id = coalesce(new.account_id, l.account_id)
     where l.id = new.lead_id
    on conflict (lead_id) do nothing;
  end if;
  return new;
end $function$;

-- ---------------------------------------------------------------- who may call what
revoke execute on function record_send(uuid, text, text, text, timestamptz) from public, anon, authenticated;
revoke execute on function shift_local_days(timestamptz, text, int) from public, anon, authenticated;
revoke execute on function clean_text(text) from public, anon, authenticated;
revoke execute on function company_blocked(text) from public, anon, authenticated;
-- These were still callable by anyone holding the public key (harmless, but nothing outside needs them).
revoke execute on function is_valid_time_zone(text) from public, anon, authenticated;
revoke execute on function setting(text) from public, anon, authenticated;
revoke execute on function next_business_day(date) from public, anon, authenticated;
