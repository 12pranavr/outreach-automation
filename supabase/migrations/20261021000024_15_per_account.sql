-- 15 new emails from every sending account (21 Oct: "From one account alone, we should send 15 emails ... from every
-- account"), up to 45 a day per account once follow-ups start (15 new + 30 follow-ups). Corrects 0022, which read
-- "45 a day" as the total. Today: 7 team Gmail accounts x 15 = 105 new; the 2 Hostinger accounts are not set up to
-- send plan emails (and would put the company domain at risk), so the other 30 of the 135 go the next day.
-- The database still refuses more than 15 per account per day (0009, the owner 20 Oct): until that limit is raised the
-- follow-ups only get room on days with fewer than 105 new leads (see CLAUDE.md §10.12).
-- Sends on one account are 10 to 20 minutes apart: a dry run on the 21 Oct file fitted all 105 into the leads'
-- 09:00 to 11:00 (or the same-day catch-up), 15 per account; 20 to 40 minutes fitted only 91.

update settings set value = '105'::jsonb where key = 'max_new_per_day';
update settings set value = '210'::jsonb where key = 'max_followups_per_day';
update settings set value = '15'::jsonb where key = 'per_account_cap';
update settings set value = '[600, 1200]'::jsonb where key = 'gap_seconds';
update accounts set daily_cap = 15 where role = 'sender' and provider = 'gmail';
