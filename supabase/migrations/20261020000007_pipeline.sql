-- Full pipeline: every lead sits in exactly one column, from "waiting for approval" through
-- Email 1..11 to the deal stages. Replaces v_funnel, which only counted the stages.

drop view v_funnel;

-- Won is final; a clear yes or no can always land; everything else only moves forward.
create or replace function advance_stage(p_lead uuid, p_stage text, p_evidence text, p_at timestamptz default now())
returns boolean language plpgsql as $$
declare cur text;
begin
  select stage into cur from leads where id = p_lead for update;
  if cur = p_stage or cur = 'won' then return false; end if;
  if stage_rank(p_stage) <= stage_rank(cur) and p_stage not in ('won', 'lost', 'interested', 'not_interested') then
    return false;
  end if;
  update leads set stage = p_stage, stage_updated_at = p_at, stage_evidence = left(p_evidence, 500) where id = p_lead;
  insert into events (lead_id, type, detail, occurred_at)
  values (p_lead, 'stage_change', jsonb_build_object('from', cur, 'to', p_stage, 'evidence', left(p_evidence, 500)), p_at);
  return true;
end $$;

create function pipeline_column(l leads, out col text, out col_order int)
language sql immutable as $$
  select c.col, c.ord from (values
    (l.status = 'waiting_approval',               'Waiting for approval',  0),
    (l.status = 'rejected',                       'Removed by you',       90),
    (l.status = 'bounced',                        'Bounced',              91),
    (l.status = 'stopped',                        'Unsubscribed',         92),
    (l.stage = 'won',                             'Won',                  40),
    (l.stage = 'lost',                            'Lost',                 41),
    (l.stage = 'not_interested',                  'Not interested',       42),
    (l.stage = 'proposal_sent',                   'Proposal sent',        34),
    (l.stage = 'call_booked',                     'Call booked',          33),
    (l.stage = 'loom_sent',                       'Loom sent',            32),
    (l.stage = 'interested',                      'Interested',           31),
    (l.stage = 'replied',                         'Replied',              30),
    (l.status = 'done',                           'Finished, no reply',   43),
    (l.status = 'ooo',                            'Out of office',        25),
    (l.status = 'queued' or l.current_step = 0,   'Approved, not sent',    1),
    (true,                                        'Email ' || l.current_step, 1 + l.current_step)
  ) c(hit, col, ord)
  where c.hit
  limit 1
$$;

create view v_pipeline as
select l.id, (pipeline_column(l)).col as pipeline_column, (pipeline_column(l)).col_order,
       l.company, l.full_name, l.first_name, l.email, l.brand, l.model_token, l.country,
       a.email as account, a.owner_name,
       l.status, l.stage, l.current_step, l.last_sent_at, l.next_due_date, l.ooo_until,
       l.first_reply_at, l.replied_after_step, l.stage_evidence, l.stage_updated_at, l.thread_id
  from leads l left join accounts a on a.id = l.account_id
 where l.added_by <> 'test';

create view v_pipeline_counts as
select pipeline_column, col_order, count(*) as leads from v_pipeline group by 1, 2;

do $$
declare v text;
begin
  foreach v in array array['v_pipeline', 'v_pipeline_counts'] loop
    execute format('alter view %I set (security_invoker = true)', v);
    execute format('revoke all on %I from anon, authenticated', v);
  end loop;
end $$;
revoke execute on function advance_stage(uuid, text, text, timestamptz), pipeline_column(leads) from public, anon, authenticated;
