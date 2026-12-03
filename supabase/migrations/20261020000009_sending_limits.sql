-- Sending limits (20 Oct): 15 emails per account per day from day one, no warm-up; the database
-- refuses more than 15 per account; each day is at most 15 new leads + 15 follow-ups (30, replacing the fixed
-- 40) and never more than 15 x active accounts; sends on one account are 4 to 8 minutes apart. The 2 bounces
-- a day auto-pause (bounce_pause_limit) is unchanged.
-- Also rewrites build_send_plan's dash check with ASCII escapes: 0008 was applied from Windows, where Python
-- read the file as cp1252 and garbled the en and em dash in it.

update settings set value = '15',
       note = 'Sends per account per day, from day one (no warm-up). The daily total is this times the active accounts'
 where key = 'per_account_cap';
update settings set value = '[240, 480]', note = 'Random gap between two sends on one account: 4 to 8 minutes'
 where key = 'gap_seconds';
insert into settings (key, value, note) values
  ('max_followups_per_day', '15', 'Most follow-ups (Emails 2 to 11) per plan; with max_new_per_day (15) the day is 15 new + 15 follow-ups');
delete from settings where key = 'daily_cap';   -- now max_new_per_day + max_followups_per_day, never more than 15 x active accounts

update accounts set daily_cap = 15;
alter table accounts alter column daily_cap set default 15;
alter table accounts drop constraint accounts_daily_cap_check;
alter table accounts add constraint accounts_daily_cap_check check (daily_cap between 0 and 15);

-- Builds the plan for the window from p_now + approval_lead_minutes to plan_window_hours later.
-- Every lead gets one 09:00 to 11:00 slot in its own time zone, on a weekday, inside that window.
-- Follow-ups go first (most overdue first, at most max_followups_per_day), then queued new leads (oldest first,
-- at most max_new_per_day); the day never goes above per_account_cap x active accounts, and each account stays
-- under its own daily_cap. Sends on one account are gap_seconds apart. One plan per IST day: an unapproved plan
-- is rebuilt, an approved one is never touched.
create or replace function build_send_plan(p_now timestamptz default now()) returns jsonb
language plpgsql as $$
declare
  v_plan_date date        := (p_now at time zone 'Asia/Kolkata')::date;
  v_start     timestamptz := p_now + make_interval(mins => setting('approval_lead_minutes')::int);
  v_end       timestamptz := v_start + make_interval(hours => setting('plan_window_hours')::int);
  v_max_new   int  := setting('max_new_per_day')::int;
  v_max_fu    int  := setting('max_followups_per_day')::int;
  v_cap       int  := least(v_max_new + v_max_fu,
                            setting('per_account_cap')::int * (select count(*) from accounts where status = 'active')::int);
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
         where acc.id = c.account_id and acc.status = 'active'
           and acc.daily_cap > (select count(*) from plan_items p where p.plan_id = v_plan.id and p.account_id = acc.id);
        if v_acc is null then v_why := 'its account is paused or full'; end if;
      else
        select acc.id into v_acc from accounts acc
         where acc.status = 'active'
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
end $$;
