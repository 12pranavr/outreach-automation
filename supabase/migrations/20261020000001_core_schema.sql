-- Outreach: core schema.
-- Everything lives in public with RLS on and no policies, so only the
-- secret / service_role key (MCP server, edge functions) can touch it.

create extension if not exists citext;

create function is_valid_time_zone(tz text) returns boolean
language sql stable as $$
  select exists (select 1 from pg_timezone_names where name = tz)
$$;

-- ---------------------------------------------------------------- settings
create table settings (
  key        text primary key,
  value      jsonb not null,
  note       text,
  updated_at timestamptz not null default now()
);

insert into settings (key, value, note) values
  ('daily_cap',            '40',                     'Total emails per plan, follow-ups included'),
  ('max_new_per_day',      '15',                     'Most new leads (Email 1) per plan'),
  ('per_account_cap',      '10',                     'Default sends per account per plan'),
  ('gap_seconds',          '[120, 180]',             'Random gap between two sends on one account'),
  ('local_window',         '["09:00", "11:00"]',     'Send window in the lead''s own time zone'),
  ('followup_gaps_days',   '[2, 3, 3, 3, 3, 3]',     'Days after the previous email for Emails 2..7 (day 1, 3, 6, 9, 12, 15, 18)'),
  ('plan_window_hours',    '24',                     'An approved plan covers this many hours from approval'),
  ('bounce_pause_limit',   '2',                      'Bounces in one day that pause an account');

-- ---------------------------------------------------------------- accounts
create table accounts (
  id                      uuid primary key default gen_random_uuid(),
  email                   citext not null unique,
  owner_name              text not null,
  owner_alert_email       citext not null,
  daily_cap               int  not null default 10 check (daily_cap between 0 and 50),
  status                  text not null default 'pending_oauth'
                          check (status in ('pending_oauth', 'active', 'paused', 'disabled')),
  paused_reason           text,
  paused_until            timestamptz,
  refresh_token_secret_id uuid,           -- vault.secrets id; the token itself never sits in this table
  last_history_id         text,           -- Gmail history cursor for the inbox check
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

-- ---------------------------------------------------------------- SOP templates
create table sop_templates (
  id         uuid primary key default gen_random_uuid(),
  sequence   text not null check (sequence in ('v10', 'v9')),
  voice      text not null check (voice in ('owner', 'team')),
  step       int  not null check (step between 1 and 7),
  version    int  not null default 1,
  subject    text,                         -- only Email 1 has its own subject
  body       text not null,
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  unique (sequence, voice, step, version)
);
create unique index sop_templates_one_active
  on sop_templates (sequence, voice, step) where is_active;

-- ---------------------------------------------------------------- suppression
-- Day-one import (emailed history, excluded domains, live deals) plus every
-- bounce and unsubscribe from here on.
create table suppression (
  id         bigint generated always as identity primary key,
  value      citext not null,              -- an email address or a bare domain
  value_type text not null check (value_type in ('email', 'domain')),
  reason     text not null check (reason in ('emailed_history', 'excluded_domain', 'live_deal', 'unsubscribe', 'bounce', 'manual')),
  note       text,
  created_at timestamptz not null default now(),
  unique (value, reason)
);
create index suppression_value on suppression (value);

-- ---------------------------------------------------------------- leads
create table leads (
  id                 uuid primary key default gen_random_uuid(),
  email              citext not null unique,
  domain             citext not null,
  first_name         text,
  full_name          text,
  title              text,
  company            text not null,
  country            text,
  time_zone          text not null,        -- IANA, e.g. Europe/Berlin
  sequence           text not null default 'v10' check (sequence in ('v10', 'v9')),
  voice              text not null default 'team' check (voice in ('owner', 'team')),
  model_token        text,                 -- the car / model the email is about
  opening_fact       text,
  fact_source_url    text,
  subject            text not null,
  email1_body        text not null,
  account_id         uuid references accounts (id),
  status             text not null default 'waiting_approval'
                     check (status in ('waiting_approval', 'rejected', 'queued', 'active',
                                       'replied', 'ooo', 'bounced', 'stopped', 'done')),
  status_reason      text,
  current_step       int  not null default 0 check (current_step between 0 and 7),
  thread_id          text,                 -- Gmail thread of Email 1
  gmail_message_id   text,                 -- Gmail API id of Email 1
  rfc_message_id     text,                 -- Message-ID header of Email 1, used for In-Reply-To
  last_sent_at       timestamptz,
  next_due_date      date,                 -- calendar date in the lead's time zone
  ooo_until          date,
  research_batch     text,                 -- e.g. 2026-10-21, the day Claude added it
  added_by           text not null default 'claude',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  check (domain = lower(domain)),
  check (is_valid_time_zone(time_zone))
);
create index leads_domain on leads (domain);
create index leads_status_due on leads (status, next_due_date);
create index leads_account on leads (account_id);
create index leads_thread on leads (thread_id);

-- ---------------------------------------------------------------- events (append only)
create table events (
  id               bigint generated always as identity primary key,
  lead_id          uuid references leads (id),
  account_id       uuid references accounts (id),
  type             text not null check (type in ('sent', 'reply', 'team_reply', 'colleague_reply', 'ooo',
                                                 'bounce', 'unsubscribe', 'auto_reply', 'status_change',
                                                 'account_paused', 'error')),
  step             int,
  thread_id        text,
  gmail_message_id text,
  label_source     text check (label_source in ('rule', 'claude', 'manual')),
  detail           jsonb not null default '{}',   -- reply text, OOO return date, error message ...
  occurred_at      timestamptz not null default now(),
  created_at       timestamptz not null default now()
);
create index events_lead on events (lead_id, occurred_at);
create index events_type_time on events (type, occurred_at);
create unique index events_one_per_message on events (gmail_message_id, type) where gmail_message_id is not null;

create function events_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'events is append only';
end $$;
create trigger events_no_update before update or delete on events
  for each row execute function events_append_only();

-- ---------------------------------------------------------------- send plans
create table send_plans (
  id             uuid primary key default gen_random_uuid(),
  plan_date      date not null unique,        -- the IST day the plan was built
  window_start   timestamptz not null,
  window_end     timestamptz not null,
  status         text not null default 'draft'
                 check (status in ('draft', 'awaiting_approval', 'approved', 'expired')),
  approval_token text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  built_at       timestamptz not null default now(),
  sent_for_approval_at timestamptz,
  approved_at    timestamptz,
  check (window_end > window_start)
);

create table plan_items (
  id               uuid primary key default gen_random_uuid(),
  plan_id          uuid not null references send_plans (id) on delete cascade,
  lead_id          uuid not null references leads (id),
  account_id       uuid not null references accounts (id),
  step             int  not null check (step between 1 and 7),
  send_at          timestamptz not null,
  subject          text not null,             -- exact text you approved; the sender never rewrites it
  body             text not null,
  status           text not null default 'planned'
                   check (status in ('planned', 'removed', 'sending', 'sent', 'skipped', 'failed')),
  skip_reason      text,
  sent_at          timestamptz,
  gmail_message_id text,
  attempts         int not null default 0,
  unique (plan_id, lead_id)
);
create index plan_items_due on plan_items (status, send_at);
create index plan_items_account_time on plan_items (account_id, send_at);

-- ---------------------------------------------------------------- heartbeats
create table heartbeats (
  worker       text primary key,              -- send-due, check-inbox, build-plan ...
  last_seen_at timestamptz not null default now(),
  detail       jsonb not null default '{}'
);

-- ---------------------------------------------------------------- updated_at
create function touch_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;
create trigger leads_touch before update on leads for each row execute function touch_updated_at();
create trigger accounts_touch before update on accounts for each row execute function touch_updated_at();
create trigger settings_touch before update on settings for each row execute function touch_updated_at();

-- ---------------------------------------------------------------- helpers
create function setting(k text) returns jsonb language sql stable as $$
  select value from settings where key = k
$$;

-- Saturday and Sunday move to Monday.
create function next_business_day(d date) returns date language sql immutable as $$
  select case extract(isodow from d)
           when 6 then d + 2
           when 7 then d + 1
           else d
         end
$$;

-- Due date of the email after `sent_step`, counted from when that email went out,
-- in the lead's own calendar.
create function next_due_date(sent_step int, sent_at timestamptz, tz text) returns date
language sql stable as $$
  select case
           when sent_step >= 7 then null
           else next_business_day(
                  (sent_at at time zone tz)::date
                  + (setting('followup_gaps_days') ->> (sent_step - 1))::int)
         end
$$;

-- Why a new lead may not be emailed, or null when it is clear.
create function lead_block_reason(p_email citext, p_domain citext) returns text
language sql stable as $$
  select coalesce(
    (select 'already a lead (' || status || ')' from leads where email = p_email limit 1),
    (select 'suppressed email: ' || reason from suppression
      where value_type = 'email' and value = p_email limit 1),
    (select 'suppressed domain: ' || reason from suppression
      where value_type = 'domain' and value = p_domain limit 1),
    (select 'domain already in sequence: ' || email from leads
      where domain = p_domain and status in ('waiting_approval', 'queued', 'active', 'ooo', 'replied') limit 1)
  )
$$;

-- ---------------------------------------------------------------- lock it down
do $$
declare t text;
begin
  foreach t in array array['settings', 'accounts', 'sop_templates', 'suppression', 'leads',
                           'events', 'send_plans', 'plan_items', 'heartbeats']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('revoke all on table %I from anon, authenticated', t);
  end loop;
end $$;

revoke execute on all functions in schema public from anon, authenticated;
