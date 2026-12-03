-- Approving the daily send plan from a phone (task 9.2). The page at your-app.vercel.app/approve calls
-- these two functions with the public (publishable) key. Each answers only to a plan's secret approval_token
-- (64 random hex characters), and they are the only things the public key can reach. Approving sends nothing
-- by itself: the sender (send-due) sends approved plan items at their times.

insert into settings (key, value, note) values
  ('approval_email_to', '"owner@example.com"', 'Who gets the daily plan email with the Approve link'),
  ('approval_page_url', '"https://your-app.vercel.app/approve"', 'Approval page; the plan email links here with ?token=');

-- The plan behind an approval link, or null when the link is wrong.
create function plan_for_approval(p_token text) returns jsonb
language sql stable security definer set search_path = public as $$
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
  where p.approval_token = p_token and length(p_token) >= 32
$$;

-- Approve a plan, minus the items the owner removed. A removed new lead (Email 1) is dropped for good
-- (status rejected, the "Removed by you" column); a removed follow-up is skipped today and comes back in the
-- next plan. Items whose send time has already passed are skipped too (their leads come back in the next
-- plan) rather than sent at the wrong hour.
create function approve_plan(p_token text, p_remove uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  p         send_plans;
  v_removed int;
  v_late    int;
begin
  select * into p from send_plans where approval_token = p_token and length(p_token) >= 32 for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'This approval link is not valid.');
  end if;
  if p.status = 'approved' then
    return jsonb_build_object('ok', true, 'status', 'approved', 'already', true);
  end if;
  if p.status <> 'awaiting_approval' or now() >= p.window_end then
    update send_plans set status = 'expired' where id = p.id and status = 'awaiting_approval';
    return jsonb_build_object('ok', false, 'error', 'This plan has expired. Its leads come back in the next plan.');
  end if;

  with gone as (
    update plan_items set status = 'removed', skip_reason = 'removed by the owner'
     where plan_id = p.id and status = 'planned' and id = any(coalesce(p_remove, '{}'))
    returning lead_id, account_id, step
  ), dropped as (
    update leads l set status = 'rejected', status_reason = 'removed from the send plan by the owner'
      from gone g where g.step = 1 and l.id = g.lead_id and l.status = 'queued'
    returning l.id, g.account_id
  ), logged as (
    insert into events (lead_id, account_id, type, detail)
    select id, account_id, 'status_change',
           jsonb_build_object('from', 'queued', 'to', 'rejected', 'reason', 'removed from the send plan by the owner')
      from dropped
  )
  select count(*) into v_removed from gone;

  update plan_items set status = 'skipped', skip_reason = 'approved after its send time'
   where plan_id = p.id and status = 'planned' and send_at <= now();
  get diagnostics v_late = row_count;

  update send_plans set status = 'approved', approved_at = now() where id = p.id;
  return jsonb_build_object('ok', true, 'status', 'approved', 'removed', v_removed, 'too_late', v_late,
                            'to_send', (select count(*) from plan_items where plan_id = p.id and status = 'planned'));
end $$;

revoke execute on function plan_for_approval(text), approve_plan(text, uuid[]) from public, authenticated;
grant execute on function plan_for_approval(text), approve_plan(text, uuid[]) to anon, service_role;
