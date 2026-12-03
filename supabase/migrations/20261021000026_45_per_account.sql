-- Up to 45 emails a day per account (21 Oct: 15 new + 30 follow-ups from every account; "everything is
-- warming up, do not worry"). Raises the database limit set on 20 Oct (0009) from 15 to 45 per account per day.
-- Exactly 15 new leads per account at most (max_new_per_account), the new leads spread evenly and at random, and each
-- account keeps room for its share of new leads before its follow-ups fill it (so a day is 15 new + up to 30 follow-ups
-- per account). With 7 Gmail accounts: 105 new + up to 210 follow-ups = up to 315 a day.

alter table accounts drop constraint accounts_daily_cap_check;
alter table accounts add constraint accounts_daily_cap_check check (daily_cap between 0 and 45);
update accounts set daily_cap = 45 where role = 'sender' and provider = 'gmail';
update settings set value = '45'::jsonb, note = 'Most emails one account sends a day (15 new + 30 follow-ups); also the multiplier for the day''s total'
 where key = 'per_account_cap';
insert into settings (key, value, note) values
  ('max_new_per_account', '15', 'Most new leads (Email 1) one account starts a day (21 Oct)')
on conflict (key) do update set value = excluded.value, note = excluded.note;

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
  v_catch_up  boolean := coalesce(setting('same_day_catch_up') = 'true'::jsonb, false);
  v_accounts  int  := (select count(*) from accounts where status = 'active' and role = 'sender' and provider = 'gmail');
  v_new_per_acc int := coalesce((setting('max_new_per_account') #>> '{}')::int, setting('max_new_per_day')::int);
  v_reserve   int;
  v_day_end   timestamptz := ((p_now at time zone 'Asia/Kolkata')::date + 1)::timestamp at time zone 'Asia/Kolkata';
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
  -- each account keeps room for its share of today's new leads (at most max_new_per_account) before follow-ups fill it
  v_reserve := least(v_new_per_acc, ceil(least(v_max_new, v_new_ready)::numeric / greatest(v_accounts, 1))::int);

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
    ), n as (
      -- the lead's next 09:00 to 11:00, in their own time zone
      select l.*, case when local_start::time <= v_from then local_start::date
                       else local_start::date + 1 end as next_day
        from l
    ), d as (
      -- Same day (21 Oct): when that next morning would only come after midnight IST, its morning has already
      -- passed today (India, Asia, Australia, NZ at plan time), and the email still goes today, from 15 minutes after the
      -- plan starts, instead of waiting for tomorrow.
      select n.*, v_catch_up and ((n.next_day + v_from) at time zone n.time_zone) >= v_day_end as catch_up
        from n
    )
    select d.id, d.email, d.company, d.status, d.account_id, d.time_zone,
           case when d.catch_up then (v_start at time zone d.time_zone)::date else d.next_day end as send_day,
           d.current_step + 1 as step,
           case when d.status = 'queued' then 'new' else 'followup' end as kind,
           case when d.catch_up then v_start + interval '15 minutes'
                else (d.next_day + v_from) at time zone d.time_zone end as slot_from,
           extract(isodow from case when d.catch_up then (v_start at time zone d.time_zone)::date else d.next_day end) >= 6 as weekend
      from d
     where (d.status = 'queued' and d.current_step = 0 and (d.start_on is null or d.start_on <= v_plan_date))
        or (d.status = 'active' and d.current_step between 1 and d.seq_len - 1
            and d.next_due_date <= case when d.catch_up then (v_start at time zone d.time_zone)::date else d.next_day end)
        or (d.status = 'ooo' and d.current_step between 1 and d.seq_len - 1
            and d.ooo_until < case when d.catch_up then (v_start at time zone d.time_zone)::date else d.next_day end
            and coalesce(d.next_due_date, d.next_day) <= case when d.catch_up then (v_start at time zone d.time_zone)::date else d.next_day end)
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
               acc.daily_cap - v_reserve > (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id)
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
           and (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id and p.step = 1) < v_new_per_acc
         -- the account with the fewest new leads so far, then the most room; among equals a random one, so the new
         -- leads spread evenly and at random over the accounts (at most max_new_per_account each)
         order by (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id and p.step = 1),
                  acc.daily_cap - (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id) desc,
                  random()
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
