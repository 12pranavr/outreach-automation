-- Deal stages, worked out automatically from the email threads, plus the numbers for the dashboard and MCP.

alter table leads add column stage text not null default 'not_emailed'
  check (stage in ('not_emailed', 'emailed', 'replied', 'interested', 'not_interested',
                   'loom_sent', 'call_booked', 'proposal_sent', 'won', 'lost'));
alter table leads add column stage_updated_at timestamptz;
alter table leads add column stage_evidence text;          -- the sentence the stage is based on
alter table leads add column first_reply_at timestamptz;
alter table leads add column replied_after_step int;       -- which email got the reply

alter table events drop constraint events_type_check;
alter table events add constraint events_type_check check (type in (
  'sent', 'reply', 'team_reply', 'colleague_reply', 'ooo', 'bounce', 'unsubscribe', 'auto_reply',
  'team_message', 'stage_change', 'status_change', 'account_paused', 'error'));

-- Forward-only, except that a clear yes or no can always land.
create function stage_rank(s text) returns int language sql immutable as $$
  select case s when 'not_emailed' then 0 when 'emailed' then 1 when 'replied' then 2
                when 'not_interested' then 3 when 'interested' then 3 when 'loom_sent' then 4
                when 'call_booked' then 5 when 'proposal_sent' then 6 when 'lost' then 7 when 'won' then 8 end
$$;

create function advance_stage(p_lead uuid, p_stage text, p_evidence text, p_at timestamptz default now())
returns boolean language plpgsql as $$
declare cur text;
begin
  select stage into cur from leads where id = p_lead for update;
  if cur = 'won' then return false; end if;
  if stage_rank(p_stage) <= stage_rank(cur) and p_stage not in ('won', 'lost', 'interested', 'not_interested') then
    return false;
  end if;
  if p_stage = cur then return false; end if;
  update leads set stage = p_stage, stage_updated_at = p_at, stage_evidence = left(p_evidence, 500) where id = p_lead;
  insert into events (lead_id, type, detail, occurred_at)
  values (p_lead, 'stage_change', jsonb_build_object('from', cur, 'to', p_stage, 'evidence', left(p_evidence, 500)), p_at);
  return true;
end $$;

-- ---------------------------------------------------------------- numbers
-- Real leads only: test rows never count.
create view v_real_leads as select * from leads where added_by <> 'test';

create view v_daily as
select (e.occurred_at at time zone 'Asia/Kolkata')::date as day,
       a.email as account,
       count(*) filter (where e.type = 'sent') as sent,
       count(*) filter (where e.type = 'sent' and e.step = 1) as new_leads,
       count(*) filter (where e.type in ('reply', 'colleague_reply')) as replies,
       count(*) filter (where e.type = 'bounce') as bounces,
       count(*) filter (where e.type = 'ooo') as out_of_office,
       count(*) filter (where e.type = 'unsubscribe') as unsubscribes
  from events e
  join v_real_leads l on l.id = e.lead_id
  left join accounts a on a.id = e.account_id
 group by 1, 2;

create view v_funnel as
select count(*) filter (where stage_rank(stage) >= 1)                      as emailed,
       count(*) filter (where first_reply_at is not null)                   as replied,
       count(*) filter (where stage in ('interested', 'loom_sent', 'call_booked', 'proposal_sent', 'won')) as interested,
       count(*) filter (where stage in ('loom_sent', 'call_booked', 'proposal_sent', 'won')) as loom_sent,
       count(*) filter (where stage in ('call_booked', 'proposal_sent', 'won')) as call_booked,
       count(*) filter (where stage in ('proposal_sent', 'won')) as proposal_sent,
       count(*) filter (where stage = 'won') as won,
       count(*) filter (where stage = 'lost') as lost,
       count(*) filter (where stage = 'not_interested') as not_interested
  from v_real_leads;

create view v_accounts_today as
select a.email, a.owner_name, a.status, a.paused_reason, a.daily_cap,
       count(e.*) filter (where e.type = 'sent') as sent_today,
       count(e.*) filter (where e.type in ('reply', 'colleague_reply')) as replies_today,
       count(e.*) filter (where e.type = 'bounce') as bounces_today,
       (select count(*) from v_real_leads l where l.account_id = a.id and l.status in ('active', 'queued', 'ooo')) as leads_in_sequence
  from accounts a
  left join events e on e.account_id = a.id
       and (e.occurred_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date
       and e.lead_id in (select id from v_real_leads)
 group by a.id;

create view v_replies_by_step as
select replied_after_step as step, count(*) as replies
  from v_real_leads where replied_after_step is not null group by 1;

-- One call for headline numbers over any window, optionally for one account.
create function get_stats(p_from date default null, p_to date default null, p_account citext default null)
returns jsonb language sql stable as $$
  with d as (
    select * from v_daily
     where (p_from is null or day >= p_from) and (p_to is null or day <= p_to)
       and (p_account is null or account = p_account)
  ), f as (
    select l.* from v_real_leads l left join accounts a on a.id = l.account_id
     where (p_account is null or a.email = p_account)
  )
  select jsonb_build_object(
    'sent', coalesce((select sum(sent) from d), 0),
    'new_leads', coalesce((select sum(new_leads) from d), 0),
    'replies', coalesce((select sum(replies) from d), 0),
    'bounces', coalesce((select sum(bounces) from d), 0),
    'leads_emailed', (select count(*) from f where stage_rank(stage) >= 1),
    'leads_replied', (select count(*) from f where first_reply_at is not null),
    'won', (select count(*) from f where stage = 'won'),
    'reply_rate', round(100.0 * (select count(*) from f where first_reply_at is not null)
                        / nullif((select count(*) from f where stage_rank(stage) >= 1), 0), 1),
    'closing_rate_of_emailed', round(100.0 * (select count(*) from f where stage = 'won')
                        / nullif((select count(*) from f where stage_rank(stage) >= 1), 0), 1),
    'closing_rate_of_replied', round(100.0 * (select count(*) from f where stage = 'won')
                        / nullif((select count(*) from f where first_reply_at is not null), 0), 1)
  )
$$;

do $$
declare v text;
begin
  foreach v in array array['v_real_leads', 'v_daily', 'v_funnel', 'v_accounts_today', 'v_replies_by_step'] loop
    execute format('alter view %I set (security_invoker = true)', v);
    execute format('revoke all on %I from anon, authenticated', v);
  end loop;
end $$;
revoke execute on function stage_rank(text), advance_stage(uuid, text, text, timestamptz),
  get_stats(date, date, citext) from public, anon, authenticated;

-- Existing rows: anything that was sent counts as emailed; the test lead already replied.
update leads set stage = 'emailed' where current_step >= 1;
update leads l set stage = 'replied', first_reply_at = e.occurred_at, replied_after_step = l.current_step
  from events e where e.lead_id = l.id and e.type = 'reply';
