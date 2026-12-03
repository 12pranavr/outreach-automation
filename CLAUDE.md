# Outreach automation: instructions for Claude

Read this file and `README.md` before changing anything. `README.md` is the setup guide; this file is how to work on
the system safely. Secrets are never in this repo: they live in `.env` (gitignored) and in Supabase secrets / Vault.

## 1. What this is

Cold email outreach that runs on Supabase (Postgres, Edge Functions, pg_cron) and the Gmail API, with one human
approval per day. A daily file of researched leads (or the leads API) adds leads; at plan time the system builds the
day's send plan (due follow-ups plus new leads) and emails it to the owner with an Approve link; the sender sends the
approved emails from several team Gmail accounts; every 15 minutes every inbox is read and replies, bounces,
out-of-office and unsubscribes stop or pause leads and alert the owner. `web/` (Vercel) holds the approval page and
the dashboard.

## 2. Hard rules (never break these)

1. **Claude never sends outreach.** No tool or script you add may send to a lead. Only the sender (`send-due`) sends,
   and only items of an approved plan (or an approved single email in `outbox`).
2. **Nothing sends without the owner's approval of that day's plan.** An unapproved plan expires; its follow-ups
   roll into the next plan.
3. **The sender never rewrites text.** It sends `plan_items.subject/body` exactly as approved. No AI at send time.
4. **The main inbox never sends cold email** (`accounts.role = 'replies_only'`, enforced by the `accounts_not_main`
   constraint). Only accounts with `role = 'sender'` send plan emails.
5. **Only templates with `is_approved = true` are planned.** The plan builder skips the rest.
6. **Emails 2 to 11 are replies in Email 1's thread:** same account, `Re: <Email 1 subject>`, `In-Reply-To` /
   `References` = Email 1's Message-ID, and the Gmail `threadId`. Never a new thread.
7. **Plain text only.** No tracking pixel, no link shortener, no redirect links. No dashes (en dash, em dash, " - ")
   in email copy; `sop/templates.py` refuses them.
8. **Limits come from the `settings` table** (`per_account_cap`, `max_new_per_account`, `gap_seconds`,
   `local_window`, `followup_gaps_days`, weekend sending...). Read them; never hard-code them.
9. **Stop rules are checked again right before every send**, on the whole thread: a reply from the lead or a
   colleague, any team message, a bounce or an unsubscribe stops the lead; out of office pauses it until the return date.
10. **Test data never counts:** leads with `added_by = 'test'` are left out of every stat and view.
11. **No secrets in git, in code or in chat output.** Code reads them from env, Supabase secrets or Vault. Gmail
    refresh tokens are in Vault (`gmail_refresh_<account id>`), never in tables.
12. **Never invent facts in an email.** If a lead's launch month, model or name is missing, leave the lead out and say
    so; `render_step` reports any placeholder left unfilled and such an email is never planned.

## 3. Map

```
README.md                         setup guide and placeholder list
run-sql.sh                        run SQL through the Supabase Management API (direct port 5432 is often blocked)
scripts/load-outreach.py          loads the day's file from "leads by date" (schedule it daily before plan time)
leads by date/_TEMPLATE.md        the lead file format (one Markdown table; files starting with _ are never loaded)
sop/templates.py                  the 11-email sequence copy, source of truth -> supabase/seed/sop_templates.sql
supabase/migrations/*.sql         schema and functions, applied in order (0030 = the timed jobs)
supabase/functions/_shared/       db.ts (service client), gmail.ts (OAuth, send, read, labels), smtp.ts (IMAP/SMTP
                                  mailboxes), classify.ts (rules + Claude labelling), ai.ts (AI reply drafts), html.ts
supabase/functions/build-plan/    builds the day's plan and emails it for approval (email.ts = the plan email)
supabase/functions/send-due/      every minute: sends approved items at their slots, re-checking the thread first
supabase/functions/check-inbox/   every 15 minutes: reads every inbox, labels, stops/pauses leads, alerts the owner
supabase/functions/gmail-oauth/   connects a sending account (?account=<gmail>)
supabase/functions/muse-api/      leads API for a research agent: /check, /leads (dry_run), /status; x-api-key
supabase/functions/notify/        morning email of conversations that need a person
supabase/functions/ai-reply, ai-sync/   optional AI reply drafts, each emailed to the owner for approval first
supabase/functions/history-import/      imports past Sent folders so old contacts are never emailed again
supabase/functions/send-test/     admin-only manual test send
web/                              approve.html (phone approval page), dashboard.*, config.js (public settings)
```

Key database objects: `settings`, `accounts`, `leads`, `events` (append only), `send_plans` / `plan_items`,
`sop_templates`, `suppression` (emailed history, blocked domains and companies, bounces, unsubscribes), `heartbeats`,
`outbox`. Functions: `build_send_plan`, `render_step(lead, step)`, `lead_block_reason(email, domain)`,
`import_leads(rows, date, source)`, `approve_plan(token, remove[])`, `advance_stage`, `next_due_date`, `call_worker(fn)`.

## 4. Commands that work

```bash
set -a; . ./.env; set +a                         # load secrets
./run-sql.sh path/to/file.sql                    # run a SQL file
echo "select 1" | ./run-sql.sh -                 # inline SQL (returns JSON)
{ echo "begin;"; cat file.sql; echo "rollback;"; } | ./run-sql.sh -   # dry run: nothing persists
npx -y supabase@2.121.0 functions deploy <name> --project-ref "$SUPABASE_PROJECT_REF" --use-api --no-verify-jwt
cd supabase/functions && npx -y deno@2.5.6 check --quiet <name>/index.ts      # type check before deploying
curl -sS -X POST "$SUPABASE_URL/functions/v1/check-inbox" -H "x-admin-key: $ADMIN_KEY"   # run a worker now
python scripts/load-outreach.py --check          # read today's lead file, add nothing
```

**Migrations:** new file `supabase/migrations/YYYYMMDDHHMMSS_name.sql`, dry-run it, apply it, then record it:
`insert into supabase_migrations.schema_migrations (version, name) values ('...', '...');`

**Email copy:** edit `sop/templates.py`, then
`python sop/templates.py > supabase/seed/sop_templates.sql && ./run-sql.sh supabase/seed/sop_templates.sql`.

## 5. Gotchas already learned

- Supabase serves Edge Function responses as `text/plain` on `*.supabase.co`, so user-facing pages live on Vercel.
- Vercel Hobby crons run at most once a day: every frequent job uses Supabase `pg_cron` (`call_worker`).
- Deploy functions with `--use-api` when there is no Docker.
- The Google OAuth app must be "In production"; in Testing, logins expire after 7 days.
- Gmail splits "On ... wrote:" across lines; `stripQuoted` in `_shared/gmail.ts` handles up to 3 lines.
- Free-mail domains (gmail.com etc.) never count as "same company" (`is_free_mail`).
- The partial unique index on `events (gmail_message_id, type)` can't be targeted by a PostgREST upsert:
  check for the event first and treat error `23505` as already handled.
- On Windows: Python reads stdin as cp1252 and garbles curly quotes; read files as UTF-8 explicitly and check
  the real characters in what is stored, not what a console prints.
- A plan rebuilt before approval replaces the old one (the old Approve link stops working); an approved plan is
  never rebuilt.
- One person per company domain in a sequence at a time (`lead_block_reason`): a second contact waits.
- Claude API calls: always check `stop_reason === "refusal"`; if the key is missing or a call fails, an unclear
  message counts as a reply (safe: it stops the sequence and alerts a person).

## 6. Working with the owner

Explain in plain language, short steps, one thing at a time. Before any change that sends, deletes, or raises a
sending limit, say what it does and get a clear yes. Report what actually happened, with numbers, including what
was left out and why.
