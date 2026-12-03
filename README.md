# Outreach automation

Cold email outreach that runs by itself, with one human approval a day.

- **Leads in:** a daily Markdown file of researched leads (`leads by date/YYYY-MM-DD.md`, format in `_TEMPLATE.md`), or pushed through the leads API (`supabase/functions/muse-api`).
- **Plan:** every morning the system builds the day's send plan (new leads plus due follow-ups) and emails it to the owner with an Approve link. Nothing is sent without that approval.
- **Send:** the approved emails go out from several Gmail accounts, at random, a few minutes apart, in each lead's own morning. Follow-ups are replies in the same thread.
- **Read:** every 15 minutes all inboxes are read. Replies, bounces, out of office and unsubscribes stop or pause a lead and alert the owner. The pipeline stage moves by itself.
- **See:** a dashboard and the approval page (`web/`, hosted on Vercel).

Everything runs on Supabase (Postgres, Edge Functions, pg_cron) and the Gmail API. Vercel only hosts the two pages.

## Placeholders to replace

Search the code for these and put in your own values:

| Placeholder | What it is |
|---|---|
| `your-project-ref` | your Supabase project ref (migrations 0004, `supabase/config.toml`, `web/config.js`) |
| `sb_publishable_YOUR_KEY` | your Supabase publishable key (`web/config.js`) |
| `your-app.vercel.app` | where you host `web/` |
| `Your Company`, `Team Your Company` | your company name and the email sign-off (`sop/templates.py`, `_shared/html.ts`, `_shared/ai.ts`, `_shared/classify.ts`) |
| `yourcompany.com` | your company's email domain |
| `owner@example.com` | the person who approves plans and gets alerts |
| `main@example.com` | your main inbox: read for replies, never used for cold email |
| `sender1@example.com` ... | the team Gmail accounts that send (migration 0002 adds the first one) |
| `expert@example.com` | who the AI asks about prices before replying (setting `ai_info_email`) |

The prompts in `_shared/ai.ts` and `_shared/classify.ts` describe the business ("pitching car brands"). Rewrite them for yours.

## Setup

1. **Supabase project.** Create one, then copy `.env.example` to `.env` and fill it in.
2. **Database.** Apply every file in `supabase/migrations` in order:
   `for f in supabase/migrations/*.sql; do ./run-sql.sh "$f"; done`
   Then put the admin key in Vault: `select vault.create_secret('<ADMIN_KEY>', 'admin_key');`
3. **Email copy.** Edit `sop/templates.py`, then `python sop/templates.py > supabase/seed/sop_templates.sql && ./run-sql.sh supabase/seed/sop_templates.sql`.
   Templates start unapproved. Approve each one when it's ready: `update sop_templates set is_approved = true where ...;`
4. **Google.** In Google Cloud, create an OAuth client (Web), scope `https://www.googleapis.com/auth/gmail.modify`, redirect URI `https://<ref>.supabase.co/functions/v1/gmail-oauth`. Publish the app ("In production"), or logins expire after 7 days.
5. **Function secrets.** Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OAUTH_STATE_SECRET`, `ADMIN_KEY`, `ANTHROPIC_API_KEY` and `MUSE_API_KEY` in Supabase.
6. **Deploy the functions:**
   `for f in ai-reply ai-sync build-plan check-inbox gmail-oauth history-import muse-api notify send-due send-test; do npx -y supabase@2.121.0 functions deploy $f --project-ref "$SUPABASE_PROJECT_REF" --use-api --no-verify-jwt; done`
7. **Sending accounts.** For each team Gmail, add it to the `accounts` table (email, owner_name, owner_alert_email, signature_name), then open `https://<ref>.supabase.co/functions/v1/gmail-oauth?account=<that gmail>` signed in as that account and click Allow.
8. **Pages.** Deploy `web/` to Vercel. Make a dashboard link with `select create_dashboard_key('Owner (all accounts)');` (it is shown once).
9. **Daily leads.** Put a file per day in `leads by date/`, then run `python scripts/load-outreach.py` before the plan time (a Windows Task Scheduler or cron job does it daily).

## Limits and timing

Everything is in the `settings` table: emails per account per day (`per_account_cap`), new leads per account (`max_new_per_account`), the gap between two sends (`gap_seconds`), the local sending window (`local_window`), follow-up days (`followup_gaps_days`), and weekend sending. The plan time is the `build-plan` cron in migration 0030 (UTC).

## Rules the code keeps

- Nothing is sent without the day's approval, and only approved templates are used.
- The sender sends exactly the approved text. No AI runs at send time.
- Plain text only: no tracking pixels and no link shorteners.
- Before every send, the whole thread is checked again. A reply, bounce or unsubscribe stops the lead; out of office pauses it.
- Secrets live in `.env` and Supabase secrets or Vault, never in the code.
