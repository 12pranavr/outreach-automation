-- Sequence v11: 11 emails for every team account (agreed 20 Oct 2026).
-- v9 and v10 stay valid only for leads already in them.

-- ---------------------------------------------------------------- settings
update settings set value = '{"v11": [2,3,3,3,3,3,3,3,3,3], "v10": [2,3,3,3,3,3], "v9": [2,3,3,3,3,3]}',
       note = 'Days after the previous email, per sequence. v11: day 1, 3, 6, 9 ... 30'
 where key = 'followup_gaps_days';
insert into settings (key, value, note) values
  ('sequence_length', '{"v11": 11, "v10": 7, "v9": 7}', 'Emails per lead, per sequence'),
  ('default_sequence', '"v11"', 'Sequence for every new lead'),
  ('blocked_sender', '"main@example.com"', 'Main account: never a sending account');

-- ---------------------------------------------------------------- accounts
alter table accounts add column signature_name text;   -- [Name] in the signature
update accounts set signature_name = 'Sender' where email = 'sender1@example.com';
alter table accounts add constraint accounts_not_main check (email <> 'main@example.com');

-- ---------------------------------------------------------------- leads
alter table leads drop constraint leads_sequence_check;
alter table leads add constraint leads_sequence_check check (sequence in ('v11', 'v10', 'v9'));
alter table leads alter column sequence set default 'v11';
alter table leads drop constraint leads_current_step_check;
alter table leads add constraint leads_current_step_check check (current_step between 0 and 11);
alter table leads add column brand text;
alter table leads add column launch_month text;          -- [month], e.g. "September"
alter table leads add column variant text not null default 'standard'
  check (variant in ('standard', 'upcoming', 'importer', 'distributor'));
comment on column leads.model_token is '[Model] in the templates';
comment on column leads.variant is 'standard = brand already launched the model; upcoming = launch still ahead; importer = launched it in their country; distributor = bringing the brand to their country';

alter table plan_items drop constraint plan_items_step_check;
alter table plan_items add constraint plan_items_step_check check (step between 1 and 11);

-- ---------------------------------------------------------------- SOP templates
alter table sop_templates drop constraint sop_templates_sequence_check;
alter table sop_templates add constraint sop_templates_sequence_check check (sequence in ('v11', 'v10', 'v9'));
alter table sop_templates drop constraint sop_templates_step_check;
alter table sop_templates add constraint sop_templates_step_check check (step between 1 and 11);
alter table sop_templates add column variant text not null default 'standard'
  check (variant in ('standard', 'upcoming', 'importer', 'distributor'));
alter table sop_templates add column internal_name text;   -- database label only, never a subject
alter table sop_templates add column link text;
alter table sop_templates add column is_approved boolean not null default false;
alter table sop_templates add column notes text;
alter table sop_templates drop constraint sop_templates_sequence_voice_step_version_key;
alter table sop_templates add constraint sop_templates_unique_version unique (sequence, voice, step, variant, version);
drop index sop_templates_one_active;
create unique index sop_templates_one_active on sop_templates (sequence, voice, step, variant) where is_active;

-- ---------------------------------------------------------------- cadence
drop function next_due_date(int, timestamptz, text);
create function next_due_date(p_sequence text, sent_step int, sent_at timestamptz, tz text) returns date
language sql stable as $$
  select case
           when sent_step >= (setting('sequence_length') ->> p_sequence)::int then null
           else next_business_day(
                  (sent_at at time zone tz)::date
                  + (setting('followup_gaps_days') -> p_sequence ->> (sent_step - 1))::int)
         end
$$;

-- ---------------------------------------------------------------- rendering
-- The exact subject and body a lead gets for a step. Only placeholders change.
-- Emails 2..11 always use "Re: " + Email 1's subject, as replies in Email 1's thread.
create function render_step(p_lead_id uuid, p_step int,
                            out subject text, out body text, out template_id uuid,
                            out approved boolean, out missing text[])
language plpgsql stable as $$
declare
  l leads;
  a accounts;
  t sop_templates;
  s text;
  b text;
begin
  select * into l from leads where id = p_lead_id;
  select * into a from accounts where id = l.account_id;
  select * into t from sop_templates
   where sequence = l.sequence and voice = 'team' and step = p_step and is_active
     and variant in (l.variant, 'standard')
   order by (variant = l.variant) desc limit 1;
  if t.id is null then
    raise exception 'no active % template for step %', l.sequence, p_step;
  end if;

  b := t.body;
  s := case when p_step = 1 then coalesce(t.subject, '') else 'Re: ' || l.subject end;
  b := replace(b, '[FirstName]', coalesce(l.first_name, '[FirstName]'));
  b := replace(b, '[Brand]',     coalesce(l.brand, '[Brand]'));
  b := replace(b, '[Model]',     coalesce(l.model_token, '[Model]'));
  b := replace(b, '[month]',     coalesce(l.launch_month, '[month]'));
  b := replace(b, '[Country]',   coalesce(l.country, '[Country]'));
  b := replace(b, '[Name]',      coalesce(a.signature_name, '[Name]'));
  if p_step = 1 then
    s := replace(replace(replace(s, '[Model]', coalesce(l.model_token, '[Model]')),
                                    '[Brand]', coalesce(l.brand, '[Brand]')),
                                    '[Country]', coalesce(l.country, '[Country]'));
  end if;

  subject := s;
  body := b;
  template_id := t.id;
  approved := t.is_approved;
  select coalesce(array_agg(distinct m[1]), '{}') into missing
    from regexp_matches(s || ' ' || b, '\[([A-Za-z]+)\]', 'g') as m;
end $$;

revoke execute on function next_due_date(text, int, timestamptz, text) from public, anon, authenticated;
revoke execute on function render_step(uuid, int) from public, anon, authenticated;
