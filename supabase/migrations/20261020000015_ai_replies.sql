-- AI replies (CLAUDE.md rule 13). For a conversation in AI Handles the AI writes the next email, emails it to
-- The owner (approval_email_to) from the handle's inbox, and sends it to the lead only after he answers "send" in that
-- approval thread. A change request produces a new version in the same thread. Prices and anything new are asked of
-- The expert (ai_info_email) first. One row per piece of work: the answer to one lead message, or one nudge.

create table ai_drafts (
  id                 uuid primary key default gen_random_uuid(),
  handle_id          uuid not null references ai_handles (id),
  lead_id            uuid not null references leads (id),
  account_id         uuid not null references accounts (id),  -- the inbox the reply goes from
  kind               text not null check (kind in ('reply', 'nudge')),
  based_on           text not null,          -- Gmail id of the lead message answered, or 'nudge:<YYYY-MM-DD>'
  status             text not null check (status in ('drafting', 'asked_expert', 'awaiting_approval', 'sending', 'sent', 'cancelled',
                                                      'superseded', 'no_reply', 'needs_human', 'failed')),
  version            int  not null default 1,
  subject            text,                   -- "Re: <thread subject>"
  body               text,                   -- exactly what the owner approves; sent unchanged
  to_address         text,
  cc_addresses       text[] not null default '{}',
  in_reply_to        text,                   -- Message-ID of the lead's message
  references_ids     text,
  reason             text,                   -- why the AI wrote this, for the owner
  summary            text,                   -- where the conversation stands, in a line
  flags              text[] not null default '{}',   -- things to check: price not confirmed, unknown link ...
  question           text,                   -- what was asked of the expert
  answer             text,                   -- The expert's answer
  instructions       text[] not null default '{}',   -- The owner's change requests, in order
  history            jsonb not null default '[]',    -- earlier versions of the body
  approval_thread_id text,                   -- Gmail thread of the approval email, in account_id's mailbox
  approval_last_rfc  text,                   -- Message-ID of the latest approval email we sent
  approval_sent_at   timestamptz,
  info_thread_id     text,                   -- Gmail thread of the question to the expert
  info_last_rfc      text,
  handled_ids        text[] not null default '{}',   -- approver and the expert messages already acted on
  sent_message_id    text,                   -- Gmail id of the reply sent to the lead
  sent_at            timestamptz,
  error              text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (handle_id, based_on)
);
create index ai_drafts_open on ai_drafts (status) where status in ('asked_expert', 'awaiting_approval', 'sending');
create index ai_drafts_approval_thread on ai_drafts (approval_thread_id);
create index ai_drafts_info_thread on ai_drafts (info_thread_id);
create index ai_drafts_handle on ai_drafts (handle_id, created_at desc);
create trigger ai_drafts_touch before update on ai_drafts for each row execute function touch_updated_at();
alter table ai_drafts enable row level security;
revoke all on table ai_drafts from anon, authenticated;

insert into settings (key, value, note) values
  ('ai_nudges_per_day', '2', 'Most nudges (follow ups to leads who have not answered us) the AI drafts per day, all needing approval'),
  ('ai_nudge_after_days', '7', 'A nudge is drafted only when we last wrote at least this many days ago'),
  ('ai_nudge_gap_days', '14', 'At most one AI nudge per conversation in this many days')
on conflict (key) do nothing;

-- Threads that belong to the AI's approval and the expert emails. check-inbox leaves them alone (The owner's own address is
-- also the test lead's, so his "send" must never be read as a lead reply).
create function is_ai_thread(p_thread text) returns boolean language sql stable as $$
  select exists (select 1 from ai_drafts where approval_thread_id = p_thread or info_thread_id = p_thread)
$$;

-- The page shows the latest draft of each handle.
create or replace function ai_conversion(p_key text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k dashboard_keys := dashboard_key_row(p_key);
begin
  if k.id is null or k.account_id is not null then return null; end if;
  return jsonb_build_object(
    'meta', jsonb_build_object('generated_at', now(), 'ai_replies_enabled', setting('ai_replies_enabled'),
                               'approver', setting('approval_email_to') #>> '{}'),
    'handles', coalesce((
      with ins as (
        select distinct on (e.lead_id) e.lead_id, e.occurred_at as at, e.detail ->> 'text' as text, e.detail ->> 'summary' as summary
          from events e where e.type in ('reply', 'colleague_reply') order by e.lead_id, e.occurred_at desc
      ), outs as (
        select e.lead_id, max(e.occurred_at) as at from events e
         where e.type in ('sent', 'team_message', 'team_reply') group by e.lead_id
      ), won as (
        select e.lead_id, max(e.occurred_at) as at from events e
         where e.type = 'stage_change' and e.detail ->> 'to' = 'won' group by e.lead_id
      ), dr as (
        select distinct on (d.handle_id) d.handle_id, d.kind, d.status, d.version, d.body, d.reason, d.question,
               d.flags, d.created_at, d.updated_at, d.sent_at
          from ai_drafts d order by d.handle_id, d.created_at desc
      ), x as (
        select h.*, l.full_name, l.first_name, l.email, l.company, l.country, l.time_zone, l.brand, l.model_token,
               l.stage, l.stage_evidence, l.first_reply_at, coalesce(a.signature_name, a.owner_name) as inbox_name,
               case when ins.at > coalesce(h.last_in_at, '-infinity') then ins.at else h.last_in_at end as in_at,
               case when ins.at > coalesce(h.last_in_at, '-infinity') then ins.text else h.last_in_text end as in_text,
               case when ins.at > coalesce(h.last_in_at, '-infinity') then ins.summary end as in_summary,
               greatest(h.last_out_at, outs.at) as out_at,
               won.at as won_at,
               case when dr.handle_id is not null then jsonb_build_object(
                 'kind', dr.kind, 'status', dr.status, 'version', dr.version, 'body', dr.body, 'reason', dr.reason,
                 'question', dr.question, 'flags', dr.flags, 'created_at', dr.created_at, 'updated_at', dr.updated_at,
                 'sent_at', dr.sent_at) end as draft
          from ai_handles h
          join leads l on l.id = h.lead_id
          left join accounts a on a.id = h.account_id
          left join ins on ins.lead_id = h.lead_id
          left join outs on outs.lead_id = h.lead_id
          left join won on won.lead_id = h.lead_id
          left join dr on dr.handle_id = h.id
         where l.added_by <> 'test'
      )
      select jsonb_agg(jsonb_build_object(
               'id', x.id, 'lead_id', x.lead_id, 'name', coalesce(x.full_name, x.first_name, x.email::text), 'email', x.email,
               'company', x.company, 'country', x.country, 'tz', x.time_zone, 'brand', x.brand, 'model', x.model_token,
               'inbox', x.inbox, 'inbox_name', coalesce(x.inbox_name, case when x.inbox = 'main@example.com' then 'Main Gmail' end, x.inbox::text),
               'watched', x.account_id is not null,
               'thread_url', case when x.thread_id is not null
                                  then 'https://mail.google.com/mail/?authuser=' || x.inbox || '#all/' || x.thread_id end,
               'state', x.state, 'source', x.source, 'handed_at', x.handed_at,
               'stage', x.stage, 'evidence', x.stage_evidence, 'first_reply_at', x.first_reply_at,
               'in_at', x.in_at, 'in_text', left(x.in_text, 1500), 'in_summary', x.in_summary, 'out_at', x.out_at,
               -- They wrote last: our move, even on a conversation parked as later or closed. Never for "off".
               'move', case when x.state = 'off' then 'off'
                            when x.in_at is not null and (x.out_at is null or x.in_at > x.out_at) then 'us'
                            when x.state <> 'open' then x.state
                            when x.stage = 'lost' then 'closed'
                            else 'them' end,
               'quote_value', x.quote_value, 'sale_value', x.sale_value, 'currency', x.currency,
               'won_at', x.won_at, 'won_since_handover', x.won_at is not null and x.won_at >= x.handed_at,
               'note', x.note, 'note_at', x.note_at, 'synced_at', x.synced_at, 'draft', x.draft)
             order by x.in_at desc nulls last)
        from x), '[]'),
    'kb', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', b.id, 'kind', b.kind, 'title', b.title, 'url', b.url, 'brand', b.brand,
               'preview', left(b.body, 400), 'chars', coalesce(length(b.body), 0), 'created_at', b.created_at)
             order by b.created_at desc)
        from knowledge_base b where b.removed_at is null), '[]'));
end $$;

revoke execute on function is_ai_thread(text) from public, anon, authenticated;
