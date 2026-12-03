-- AI Conversion. Every lead who replies goes into "AI Handles": the conversations the AI works on to turn replies
-- into sales. The AI never sends by itself: each reply it writes is emailed to the owner first and goes out only after
-- he answers "send" (the reply engine comes next; ai_replies_enabled stays false until then). The knowledge base holds
-- what the AI may draw on (videos and their transcripts, Looms, prices, notes); the owner adds to it from the dashboard.

-- ---------------------------------------------------------------- AI Handles
create table ai_handles (
  id           uuid primary key default gen_random_uuid(),
  lead_id      uuid not null unique references leads (id),
  inbox        citext not null,                  -- the mailbox the conversation lives in
  account_id   uuid references accounts (id),    -- set when that mailbox is a connected account the system reads
  thread_id    text,                             -- Gmail thread in that mailbox
  subject      text,                             -- helps find the thread the first time
  source       text not null default 'reply' check (source in ('reply', 'import')),
  state        text not null default 'open' check (state in ('open', 'later', 'closed', 'off')),
               -- open: in play. later: they asked us to wait. closed: nothing to do unless they write again.
               -- off: never contact; the AI must not write to them.
  handed_at    timestamptz not null default now(),
  last_in_at   timestamptz,                      -- the lead's side last wrote, as last read from Gmail
  last_in_text text,
  last_out_at  timestamptz,                      -- our side last wrote, as last read from Gmail
  quote_value  numeric(12, 2),                   -- the latest price we quoted
  sale_value   numeric(12, 2),                   -- what they paid
  currency     text not null default 'USD',
  note         text,                             -- where it stands, in plain words
  note_at      timestamptz,
  synced_at    timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index ai_handles_account on ai_handles (account_id);
create trigger ai_handles_touch before update on ai_handles for each row execute function touch_updated_at();

-- A real reply from a lead puts the conversation in AI Handles (once).
create function ai_handle_from_reply() returns trigger language plpgsql as $$
begin
  if new.type in ('reply', 'colleague_reply') and new.lead_id is not null then
    insert into ai_handles (lead_id, inbox, account_id, thread_id, source)
    select l.id, a.email, a.id, coalesce(l.thread_id, new.thread_id), 'reply'
      from leads l join accounts a on a.id = coalesce(new.account_id, l.account_id)
     where l.id = new.lead_id
    on conflict (lead_id) do nothing;
  end if;
  return new;
end $$;
create trigger events_ai_handle after insert on events for each row execute function ai_handle_from_reply();

-- ---------------------------------------------------------------- knowledge base
create table knowledge_base (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('video', 'loom', 'price', 'note', 'link')),
  title      text not null check (length(btrim(title)) between 1 and 200),
  url        text check (url is null or (url ~* '^https?://[^[:space:]]+$' and length(url) <= 1000)),
  brand      text check (brand is null or length(brand) <= 100),
  body       text check (body is null or length(body) <= 200000),   -- a transcript, price details or notes
  added_by   text not null,
  created_at timestamptz not null default now(),
  removed_at timestamptz
);

insert into settings (key, value, note) values
  ('ai_replies_enabled', 'false', 'AI replies to leads: Claude drafts, the draft is emailed to approval_email_to, and it is sent only after "send". Off until the reply engine is live.')
on conflict (key) do nothing;

alter table ai_handles enable row level security;
alter table knowledge_base enable row level security;
revoke all on table ai_handles, knowledge_base from anon, authenticated;

-- ---------------------------------------------------------------- the dashboard page
-- Admin dashboard keys only. Replies and our messages recorded after the last Gmail read (check-inbox events) are
-- folded in, so "whose move" stays current between reads.
create function ai_conversion(p_key text) returns jsonb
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
      ), x as (
        select h.*, l.full_name, l.first_name, l.email, l.company, l.country, l.time_zone, l.brand, l.model_token,
               l.stage, l.stage_evidence, l.first_reply_at, coalesce(a.signature_name, a.owner_name) as inbox_name,
               case when ins.at > coalesce(h.last_in_at, '-infinity') then ins.at else h.last_in_at end as in_at,
               case when ins.at > coalesce(h.last_in_at, '-infinity') then ins.text else h.last_in_text end as in_text,
               case when ins.at > coalesce(h.last_in_at, '-infinity') then ins.summary end as in_summary,
               greatest(h.last_out_at, outs.at) as out_at,
               won.at as won_at
          from ai_handles h
          join leads l on l.id = h.lead_id
          left join accounts a on a.id = h.account_id
          left join ins on ins.lead_id = h.lead_id
          left join outs on outs.lead_id = h.lead_id
          left join won on won.lead_id = h.lead_id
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
               'note', x.note, 'note_at', x.note_at, 'synced_at', x.synced_at)
             order by x.in_at desc nulls last)
        from x), '[]'),
    'kb', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', b.id, 'kind', b.kind, 'title', b.title, 'url', b.url, 'brand', b.brand,
               'preview', left(b.body, 400), 'chars', coalesce(length(b.body), 0), 'created_at', b.created_at)
             order by b.created_at desc)
        from knowledge_base b where b.removed_at is null), '[]'));
end $$;

-- Add to the knowledge base from the dashboard (admin keys only).
create function kb_add(p_key text, p_kind text, p_title text, p_url text default null, p_brand text default null,
                       p_body text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k dashboard_keys := dashboard_key_row(p_key);
  v_id uuid;
begin
  if k.id is null or k.account_id is not null then raise exception 'not allowed' using errcode = '42501'; end if;
  insert into knowledge_base (kind, title, url, brand, body, added_by)
  values (p_kind, btrim(p_title), nullif(btrim(p_url), ''), nullif(btrim(p_brand), ''), nullif(btrim(p_body), ''),
          'dashboard: ' || k.label)
  returning id into v_id;
  return jsonb_build_object('id', v_id);
end $$;

-- One item in full (the list shows only the first lines).
create function kb_item(p_key text, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  k dashboard_keys := dashboard_key_row(p_key);
begin
  if k.id is null or k.account_id is not null then return null; end if;
  return (select jsonb_build_object('id', b.id, 'kind', b.kind, 'title', b.title, 'url', b.url, 'brand', b.brand, 'body', b.body)
            from knowledge_base b where b.id = p_id and b.removed_at is null);
end $$;

-- Remove from the knowledge base. Kept in the table with removed_at, so nothing is lost by a wrong tap.
create function kb_remove(p_key text, p_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  k dashboard_keys := dashboard_key_row(p_key);
begin
  if k.id is null or k.account_id is not null then raise exception 'not allowed' using errcode = '42501'; end if;
  update knowledge_base set removed_at = now() where id = p_id and removed_at is null;
  return found;
end $$;

revoke execute on function ai_handle_from_reply() from public, anon, authenticated;
revoke execute on function ai_conversion(text), kb_add(text, text, text, text, text, text), kb_item(text, uuid),
  kb_remove(text, uuid) from public, authenticated;
grant execute on function ai_conversion(text), kb_add(text, text, text, text, text, text), kb_item(text, uuid),
  kb_remove(text, uuid) to anon, service_role;
