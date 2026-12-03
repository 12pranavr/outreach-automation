-- Sequence v12 (20 Oct 2026): the same 11 emails on the same days as v11, new copy (sop/templates.py,
-- seeded by supabase/seed/sop_templates.sql), all 11 approved. Every new lead gets v12; v11 stays only for leads
-- already in it.

alter table leads drop constraint leads_sequence_check;
alter table leads add constraint leads_sequence_check check (sequence in ('v12', 'v11', 'v10', 'v9'));
alter table leads alter column sequence set default 'v12';

alter table sop_templates drop constraint sop_templates_sequence_check;
alter table sop_templates add constraint sop_templates_sequence_check check (sequence in ('v12', 'v11', 'v10', 'v9'));

update settings set value = value || '{"v12": [2, 3, 3, 3, 3, 3, 3, 3, 3, 3]}',
       note = 'Days after the previous email, per sequence. v11 and v12: day 1, 3, 6, 9 ... 30'
 where key = 'followup_gaps_days';
update settings set value = value || '{"v12": 11}' where key = 'sequence_length';
update settings set value = '"v12"' where key = 'default_sequence';
