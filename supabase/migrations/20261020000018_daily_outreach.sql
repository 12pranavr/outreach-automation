-- Daily outreach (20 Oct). Each morning Claude Cowork researches leads (08:00 to 10:00 IST) and writes
-- "outreach by date/YYYY-MM-DD.md" on his PC; at 10:40 a loader on the PC sends the rows to import_leads(); at 10:45
-- build-plan makes the day's plan (30 emails: 15 new leads + 15 follow-ups, the follow-ups taking any room the new
-- leads leave) and emails it for approval; from 11:00 IST, for 24 hours, send-due sends each email at 09:00 to 11:00 in
-- the lead's own time zone. Weekends send too.
--   Follow-ups: the lowest email number first, then the longest waiting. A follow-up that cannot go out within
--   followup_stale_days (5) of its date closes the lead instead of going out late. A lead never gets the same email
--   twice (unique index below). With 30 a day and 15 new a day each lead gets Email 1 and Email 2; raise
--   max_followups_per_day and Emails 3, 4 ... follow by themselves.

alter table leads add column start_on date;      -- the file date: the lead's first email goes out from this day on
create index leads_queued_start on leads (start_on) where status = 'queued';

insert into settings (key, value, note) values
  ('send_on_weekends', 'true', 'Emails also go out on Saturdays and Sundays (20 Oct)'),
  ('followup_stale_days', '5', 'A follow-up that cannot go out within this many days of its date closes the lead instead')
on conflict (key) do nothing;

-- Each email of the sequence reaches a lead at most once.
create unique index plan_items_step_once on plan_items (lead_id, step) where status in ('sending', 'sent');

-- ---------------------------------------------------------------- due dates
CREATE OR REPLACE FUNCTION public.next_due_date(p_sequence text, sent_step integer, sent_at timestamp with time zone, tz text)
 RETURNS date
 LANGUAGE sql
 STABLE
AS $function$
  select case
           when sent_step >= (setting('sequence_length') ->> p_sequence)::int then null
           when setting('send_on_weekends') = 'true'::jsonb then
                  (sent_at at time zone tz)::date
                  + (setting('followup_gaps_days') -> p_sequence ->> (sent_step - 1))::int
           else next_business_day(
                  (sent_at at time zone tz)::date
                  + (setting('followup_gaps_days') -> p_sequence ->> (sent_step - 1))::int)
         end
$function$
;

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

  -- A follow-up that could not go out within followup_stale_days of its date is never sent late: the lead is
  -- closed instead (with 15 follow-up slots a day this is what ends most sequences after Email 2).
  with closed as (
    update leads set status = 'done',
           status_reason = 'Email ' || (current_step + 1) || ' could not go out within ' || v_stale
                           || ' days of its date; closed instead of sending it late'
     where status = 'active' and next_due_date < v_plan_date - v_stale
    returning id, account_id, current_step)
  insert into events (lead_id, account_id, type, detail)
  select id, account_id, 'status_change', jsonb_build_object('from', 'active', 'to', 'done',
         'reason', 'Email ' || (current_step + 1) || ' too late') from closed;

  insert into send_plans (plan_date, window_start, window_end)
  values (v_plan_date, v_start, v_end) returning * into v_plan;

  -- The day's total is fixed (new + follow-ups). New leads whose file date has come claim their share first;
  -- follow-ups get the rest, so a short file leaves more room for follow-ups.
  select count(*) into v_new_ready from leads
   where status = 'queued' and current_step = 0 and (start_on is null or start_on <= v_plan_date);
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

-- The loader's way in: rows from one day's file, checked and added as queued leads for that date. Returns what was
-- added and what was skipped, with the reason. Service role only (the loader uses the secret key).
create function import_leads(p_rows jsonb, p_file_date date, p_source text default 'cowork') returns jsonb
language plpgsql security definer set search_path = public as $$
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
begin
  for r in select * from jsonb_array_elements(p_rows) loop
    v_email := lower(btrim(r ->> 'email'));
    v_domain := split_part(v_email::text, '@', 2);
    v_tz := nullif(btrim(r ->> 'time_zone'), '');
    v_var := lower(coalesce(nullif(btrim(r ->> 'variant'), ''), 'standard'));
    v_why := case
      when v_email is null or v_email::text !~ '^[^@[:space:]]+@[^@[:space:]]+\.[a-z]{2,}$' then 'no valid email'
      when nullif(btrim(r ->> 'first_name'), '') is null then 'no first name'
      when nullif(btrim(r ->> 'company'), '') is null then 'no company'
      when nullif(btrim(r ->> 'brand'), '') is null then 'no brand'
      when nullif(btrim(r ->> 'model'), '') is null then 'no model'
      when nullif(btrim(r ->> 'month'), '') is null and v_var <> 'distributor' then 'no launch month'
      when v_var not in ('standard', 'upcoming', 'importer', 'distributor') then 'unknown variant ' || v_var
      when v_var in ('importer', 'distributor') and nullif(btrim(r ->> 'country'), '') is null then 'no country'
      when v_tz is null or not is_valid_time_zone(v_tz) then 'no valid time zone'
      when v_email::text = any (v_seen) then 'twice in the file'
      else lead_block_reason(v_email, v_domain)
    end;
    if v_why is null and not is_free_mail(v_domain)
       and exists (select 1 from leads l where l.domain = v_domain and l.status = 'queued') then
      v_why := 'someone at this company is already waiting to start';
    end if;
    if v_why is not null then
      v_skip := v_skip || jsonb_build_object('email', v_email, 'company', r ->> 'company', 'reason', v_why);
      continue;
    end if;
    v_seen := v_seen || v_email::text;
    insert into leads (email, domain, first_name, full_name, title, company, country, time_zone, brand, model_token,
                       launch_month, variant, subject, email1_body, status, status_reason, added_by, research_batch,
                       start_on, opening_fact)
    values (v_email, v_domain, btrim(r ->> 'first_name'), nullif(btrim(r ->> 'full_name'), ''),
            nullif(btrim(r ->> 'title'), ''), btrim(r ->> 'company'), nullif(btrim(r ->> 'country'), ''), v_tz,
            btrim(r ->> 'brand'), btrim(r ->> 'model'), nullif(btrim(r ->> 'month'), ''), v_var,
            '(written by the plan)', '(written by the plan from the approved template)', 'queued',
            'from the ' || p_source || ' file for ' || p_file_date, p_source, p_file_date::text, p_file_date,
            nullif(btrim(r ->> 'note'), ''))
    returning id into v_id;
    v_added := v_added || jsonb_build_object('email', v_email, 'company', r ->> 'company', 'id', v_id);
  end loop;
  return jsonb_build_object('file_date', p_file_date, 'added', jsonb_array_length(v_added), 'skipped', v_skip,
                            'added_leads', v_added);
end $$;
revoke execute on function import_leads(jsonb, date, text) from public, anon, authenticated;
