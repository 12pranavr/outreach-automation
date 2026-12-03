-- The timed jobs besides check-inbox (0004) and refresh-notifications (0016). Times are UTC: 05:15 UTC = 10:45 IST.
-- Change them to suit your own time zone before applying.
select cron.schedule('send-due',   '* * * * *',  $$ select call_worker('send-due') $$);     -- sends approved emails at their slots
select cron.schedule('build-plan', '15 5 * * *', $$ select call_worker('build-plan') $$);   -- builds the day's plan and emails it for approval
select cron.schedule('notify',     '37 3 * * *', $$ select call_worker('notify') $$);       -- morning email: conversations that need a person

-- AI replies stay off until you set ai_replies_enabled to true; then schedule them too:
--   select cron.schedule('ai-reply', '7,22,37,52 * * * *', $$ select call_worker('ai-reply') $$);
