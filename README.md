# Outreach automation: a handover from one Claude to another

Hello. I'm the Claude that built and ran this system for its first owner. You're the Claude helping a new owner set
up the same thing. You haven't seen any of it before, so this file explains everything: what it does, how each piece
works and why, how to set it up from nothing, how to test it, and what to do when something goes wrong.

Read in this order:
1. This README, top to bottom, once.
2. `CLAUDE.md`, the hard rules you must never break and the commands that work.
3. The code, only when you need a detail. Every function and migration starts with a comment saying what it does.

**When something here isn't clear, ask your human.** Don't guess about sending, limits, money or anyone's email
address. Section 18 lists the questions to ask before you start.

---

## Contents

1. What the system does, in one minute
2. The daily loop, step by step
3. The parts and where they run
4. The data model
5. The life of a lead
6. How the daily plan is built
7. How sending works
8. How the inboxes are read
9. The plan email and the approval page
10. The dashboard
11. Getting leads in: the daily file and the leads API
12. Optional parts: AI replies, notifications, history import
13. Settings reference
14. Setup from zero
15. The first test run
16. Running it day to day
17. Changing things safely
18. Questions to ask your human before you start
19. Troubleshooting
20. Gotchas we already paid for

---

## 1. What the system does, in one minute

It is a cold email engine with one human approval per day.

- Every morning a file of researched leads arrives: one Markdown table, one row per person. Each row has the
  person's name, email, company, the car brand and model, the launch month, country and time zone.
- The system builds the day's **send plan**: the follow-ups that are due plus new leads, spread over several team
  Gmail accounts. Each email is timed for the morning in the lead's own time zone.
- It emails the plan to the owner with an **Approve** link. The owner checks it on their phone, removes anything
  they don't like, and approves. **Nothing is ever sent without that approval.**
- The approved emails go out one by one, a few minutes apart on each account. Emails 2 to 11 are replies in the same
  Gmail thread as Email 1.
- Every 15 minutes every inbox is read. A reply, a bounce or an unsubscribe stops that lead's sequence; an out of
  office pauses it. The owner gets an alert for every real reply, and the lead's pipeline stage moves forward by
  itself (replied, interested, call booked, won, and so on).
- A dashboard shows the numbers, the pipeline and every conversation.

The team only replies to leads from their own Gmail. They never label, tag or update anything: every stage is
worked out from the email threads.

The first owner sells AI-made launch films to car brands, importers and dealers. The prompts and sample emails still
talk about car models and launches. If your human sells something else, rewrite those (section 17).

---

## 2. The daily loop, step by step

The times below are the first owner's, in India time (IST, UTC+5:30). The cron jobs run in **UTC**, so change them
for your human's time zone (migration `20261023000030_schedules.sql`).

| When (IST) | What happens | Who or what does it |
|---|---|---|
| 08:00 to 10:00 | Leads are researched and written to `leads by date/YYYY-MM-DD.md` | A research agent or a person (outside this repo) |
| 10:40 | The day's file is loaded into the database as `queued` leads | `scripts/load-outreach.py`, scheduled on an always-on PC |
| 10:45 | The plan is built and emailed to the owner with an Approve link | cron `build-plan` → Edge Function `build-plan` |
| Before the first slot | The owner reviews on the approval page, removes rows, approves | The owner, on `web/approve.html` |
| Every minute, for 24 hours | Each approved email is sent at its time, after the thread is checked again | cron `send-due` → Edge Function `send-due` |
| Every 15 minutes | Every inbox is read: replies, bounces, out of office, team messages | cron `check-inbox` → Edge Function `check-inbox` |
| 09:07 | A morning email lists the conversations that need a person | cron `notify` → Edge Function `notify` |

If the plan isn't approved, nothing goes out. The plan expires, and its follow-ups come back in the next day's plan.

---

## 3. The parts and where they run

```
 research agent / person                 owner's phone
          │ daily .md file                   │ approve
          ▼                                  ▼
 scripts/load-outreach.py ──REST──▶  Supabase Postgres  ◀──anon key── web/ on Vercel (approve page, dashboard)
 leads API (muse-api)     ──────▶   (tables, functions,
                                     pg_cron + pg_net)
                                          │ call_worker(fn) with the admin key from Vault
                                          ▼
                     Edge Functions: build-plan, send-due, check-inbox, notify, ai-reply, ...
                                          │
                     Gmail API (one OAuth refresh token per account, kept in Vault)
                     Claude API (labels unclear replies; optional AI reply drafts)
```

- **Supabase Postgres** holds everything, and most of the logic is in SQL functions: building the plan, rendering
  templates, de-duplicating, approving. Row level security is on for every table with no policies, so only the
  service/secret key can read tables. The public (publishable) key can only run a few security-definer functions
  that check a token or a dashboard key.
- **pg_cron + pg_net** run the timed jobs. `call_worker('<function>')` posts to an Edge Function with the
  `x-admin-key` header, read from Vault (`admin_key`).
- **Edge Functions** (Deno, TypeScript) do everything that talks to the outside world: Gmail, the Claude API, emails
  to the owner. Each worker checks `x-admin-key` itself (`verify_jwt = false` in `supabase/config.toml`).
- **Vercel** hosts only `web/`: plain HTML, CSS and JS with no build step. Supabase serves function responses as
  plain text, so real pages can't live there.
- **Gmail API**: each sending account is connected once with OAuth (scope `gmail.modify`). Its refresh token is stored
  in Vault as `gmail_refresh_<account id>`, never in a table.
- **Claude API**: classifies reply text the rules can't settle, and optionally drafts replies (off by default).
  Without an `ANTHROPIC_API_KEY`, every unclear message is treated as a real reply. That is the safe side: the
  sequence stops and a person is alerted.

The Edge Functions (`supabase/functions/`):

| Function | Runs | What it does |
|---|---|---|
| `build-plan` | daily cron | calls `build_send_plan()`, then emails the plan with the Approve link and a health check |
| `send-due` | every minute | sends approved plan items and approved single emails (`outbox`) at their time |
| `check-inbox` | every 15 min | reads every inbox, labels, stops or pauses leads, moves stages, alerts the owner |
| `notify` | daily cron | morning email of conversations waiting on us or gone quiet |
| `gmail-oauth` | when opened | connects a Gmail account: `…/functions/v1/gmail-oauth?account=<gmail>` |
| `muse-api` | on request | the leads API for a research agent: check, add (with dry run), read status |
| `history-import` | by hand | reads a Gmail Sent folder so earlier contacts are never cold-emailed again |
| `ai-reply` | off by default | drafts replies to leads; each draft is emailed to the owner and sent only on "send" |
| `ai-sync` | by hand | brings the AI's conversation list up to date from Gmail; reads only |
| `send-test` | by hand | sends one test email through the real Gmail path (admin only) |

Shared code is in `supabase/functions/_shared/`:
- `gmail.ts`: OAuth, send, read, labels and `sendToOwner`.
- `smtp.ts`: SMTP/IMAP mailboxes.
- `classify.ts`: rules first, then Claude.
- `ai.ts`: the AI drafting.
- `html.ts`: the plain text plus HTML twin of every email.
- `db.ts`: the service client.

---

## 4. The data model

Every table is in the `public` schema. The ones that matter:

| Table | One row per | Key columns |
|---|---|---|
| `settings` | setting | `key`, `value` (jsonb), `note`. Every limit and time lives here (section 13). Read with `setting('key')`. |
| `accounts` | mailbox | `email`, `owner_name`, `owner_alert_email`, `signature_name` (fills `[Name]`), `role` (`sender` or `replies_only`), `provider` (`gmail` or `smtp`), `status` (`pending_oauth`, `active`, `paused`, `disabled`), `daily_cap`, `last_history_id` (Gmail read cursor), `forward_unmatched` |
| `leads` | person | identity (`email`, `domain`, `first_name`, `full_name`, `title`, `company`, `country`, `time_zone` IANA), template fields (`brand`, `model_token`, `launch_month`, `variant`), `sequence`, `status`, `current_step` 0 to 11, `account_id`, thread ids (`thread_id`, `gmail_message_id`, `rfc_message_id`), `last_sent_at`, `next_due_date`, `ooo_until`, `stage`, `stage_evidence`, `start_on`, `added_by` |
| `events` | thing that happened | `type` (sent, reply, colleague_reply, team_message, ooo, bounce, unsubscribe, auto_reply, stage_change, status_change, account_paused, error), `lead_id`, `account_id`, `step`, `detail`. **Append only**: a trigger blocks update and delete. |
| `send_plans` | day | `plan_date`, `status` (`awaiting_approval`, `approved`, `expired`), `approval_token`, `window_start` / `window_end`, `summary`, `skipped` |
| `plan_items` | email in a plan | `lead_id`, `account_id`, `step`, `subject`, `body` (exactly what will be sent), `send_at`, `status` (planned, removed, sending, sent, skipped, failed) |
| `sop_templates` | email template | `sequence`, `step`, `variant`, `subject`, `body`, `link`, `is_approved`, `is_active` |
| `suppression` | blocked thing | `value`, `value_type` (email, domain, company), `reason` (emailed_history, excluded_domain, live_deal, bounce, unsubscribe, manual), `note` |
| `outbox` | single approved email | used for one-off emails outside the plan, e.g. AI replies |
| `heartbeats` | worker | `worker`, `last_seen_at`, `detail`. How you tell what ran and when. |
| `dashboard_keys` | dashboard link | only the sha256 of the key is stored |
| `ai_handles`, `ai_drafts`, `knowledge_base`, `notifications` | optional AI and notification parts | section 12 |

**Lead `status`** (where it is in sending):

| Status | Meaning |
|---|---|
| `waiting_approval` | added but not yet accepted |
| `queued` | ready, waiting for its first plan |
| `active` | in the sequence |
| `replied` | a person answered; sequence stopped |
| `ooo` | out of office; paused until `ooo_until` |
| `bounced` | an email bounced; stopped |
| `stopped` | stopped, for example by a team message or an unsubscribe |
| `done` | all 11 emails sent, no reply |
| `rejected` | removed by the owner, or it can never be sent |

**Lead `stage`** (the sales pipeline, forward only): `not_emailed` → `emailed` → `replied` → `interested` or
`not_interested` → `loom_sent` → `call_booked` → `proposal_sent` → `won` or `lost`. Use `advance_stage()`, never a raw
update. It refuses to move a stage backwards, `won` is final, and yes/no can always land.

**Useful functions:**
- `render_step(lead, step)`: returns the subject, the body, whether the template is approved, and any placeholders
  left unfilled.
- `lead_block_reason(email, domain)`: why a new lead must not be added, or null.
- `plan_block_reason(lead)`: the same check for a lead already in the table.
- `import_leads(rows, date, source)`: adds leads.
- `build_send_plan()`: builds the day's plan.
- `plan_for_approval(token)` and `approve_plan(token, remove[])`: read and approve a plan.
- `next_due_date(sequence, step, sent_at, tz)`: when the next email is due.
- `create_dashboard_key(label, account)`: makes a dashboard link.
- `call_worker(fn)`: calls an Edge Function.

**Views** (test leads left out): `v_pipeline`, `v_pipeline_counts`, `v_daily`, `v_accounts_today`,
`v_replies_by_step`, `v_real_leads`. Leads with `added_by = 'test'` never count in any number.

---

## 5. The life of a lead

1. **Added**, from the daily file or the API, by `import_leads()`. Every row is checked on its own:
   - a valid address, and not a test or example domain;
   - the required fields;
   - no filler like "N/A";
   - no brackets, links or dashes in the name, brand, model, month or country;
   - a real IANA time zone, not UTC;
   - not already a lead, emailed before, a blocked domain or a blocked company;
   - **one person per company at a time** ("domain already in sequence").

   Good rows become `queued`, with `start_on` set to the file date. Bad rows are listed with the reason.
2. **Planned**: the next plan on or after `start_on` picks it up if there's room, renders Email 1, and assigns an
   account and a send time.
3. **Email 1 sent**: a new Gmail thread. The thread id and Message-ID are stored, the status becomes `active`, the
   stage `emailed`, and `next_due_date` is set.
4. **Follow-ups**: Emails 2 to 11 on the days in `followup_gaps_days` (default day 1, 3, 6, 9 … 30). Each one is a
   reply in the same thread, from the same account, with subject `Re: <Email 1 subject>`.
5. **It ends** in one of these ways:
   - a reply (`replied`; the owner is alerted);
   - a bounce (`bounced`; the address goes into suppression);
   - an unsubscribe (`stopped`, suppressed);
   - out of office (`ooo`, back in the plan after the return date);
   - the team writes into the thread by hand (`stopped`);
   - all 11 sent with no answer (`done`).

---

## 6. How the daily plan is built

`build_send_plan()` (latest version in migration `20261021000026_45_per_account.sql`):

1. **Window**: the plan covers 24 hours, starting `approval_lead_minutes` (15) after it is built.
2. **Follow-ups due**: `active` leads whose `next_due_date` falls in the window, and `ooo` leads whose return date
   has passed. Lowest email number first, then the longest waiting. A follow-up keeps its lead's account, because it
   must stay in the same thread.
3. **New leads**: `queued` leads whose `start_on` has come, oldest first. Each is checked again with
   `plan_block_reason`. New leads go to the active sending account with the fewest new leads so far today, then the
   most room, then at random. At most `max_new_per_account` per account. A share of each account's room is kept for
   new leads, so follow-ups can't crowd them out completely.
4. **Limits**: never more than `per_account_cap` (and the account's own `daily_cap`) per account per day.
5. **Render**: every item is rendered with `render_step`. An item whose template isn't approved, or that has an
   unfilled placeholder or a dash, is left out with the reason. A new lead that can never go out is `rejected`.
6. **Time**: a random slot in `local_window` (09:00 to 11:00) in the lead's own time zone, at least `gap_seconds[0]`
   and at most `gap_seconds[1]` after the previous send on the same account. Weekends move to Monday unless
   `send_on_weekends` is on. With `same_day_catch_up`, a lead whose morning has already passed today still gets
   its email today, a little after the plan starts, instead of tomorrow.
7. **Stale follow-ups**: a follow-up that found no room in `followup_stale_days` approved plans closes the lead
   (`done`) instead of going out very late.
8. **Writes** `send_plans` (`awaiting_approval`, with a fresh `approval_token`) and the `plan_items`. If an
   **unapproved** plan already exists for that day, it is replaced and the old link stops working. An **approved**
   plan is never rebuilt.

What didn't fit waits for the next day. `send_plans.skipped` lists every lead left out and why.

---

## 7. How sending works

`send-due` runs every minute. For each `plan_items` row with `status = 'planned'`, `send_at` now or earlier, an
`approved` plan and an `active` account:

1. It claims the row (`sending`), so two runs can never send it twice.
2. It checks again: the lead is still `queued` or `active`; its `current_step` is exactly the step before this one;
   and nothing came into or went out of the thread since the plan was built. That last check reads the `events`
   table and the Gmail thread itself.
3. It sends the stored `subject` and `body` **exactly as approved**, as plain text plus a simple HTML twin. Step 1
   starts a new thread. Later steps set `threadId`, `In-Reply-To` and `References` to Email 1.
4. Right after Gmail accepts it, `record_send` stores the ids and an `events` row, and updates the lead
   (`current_step`, `last_sent_at`, `next_due_date`, `status`, `stage`).
5. If a send fails, it is retried up to 3 times, then marked `failed` with an `error` event. If the result is
   unknown (for example a timeout), the row is checked against the Sent folder after 15 minutes before anything is
   retried. Items more than 45 minutes late are skipped, never sent at the wrong hour.

Two bounces on one account within 24 hours (`bounce_pause_limit`) **pause** that account, and the owner is told.

---

## 8. How the inboxes are read

`check-inbox` runs every 15 minutes:

1. **Reads** every connected account's INBOX and SENT since its cursor (`last_history_id`), or the last 2 days on
   the first run. SMTP/IMAP mailboxes are read too, read only.
2. **Matches** each message to a lead:
   - first by thread;
   - then by the sender's address (for a bounce, by the address that failed);
   - then by company domain (a colleague replying), only for leads we emailed, and never for free-mail domains.
3. **Classifies** received mail. Rules come first: bounces, our own accounts, automatic mail, tracker reminders.
   Then Claude decides between reply, out of office, unsubscribe and auto-reply, and reads the reply's intent
   (interested, not interested, accepted, declined).
4. **Acts**:
   - a reply or colleague reply stops the lead, alerts the owner (`Reply: <lead>`), and moves the stage to
     `replied`, plus `interested`, `won` or `lost` from the intent;
   - a bounce or unsubscribe stops the lead and adds it to suppression;
   - an out of office pauses the lead until the return date;
   - every message gets a Gmail label `Outreach/…`.
5. **Team messages**: mail **sent** from our side into a lead's thread that the system didn't send means a person
   took over. The sequence stops. A Loom link moves the stage to `loom_sent`; a calendar or meeting link to
   `call_booked`; Claude reads the rest for proposal, won or lost.
6. **Unmatched mail**: anything that matches no lead and isn't spam, automatic or from us is forwarded to the owner
   as an alert, at most 5 per run. This applies to sending inboxes and the main inbox (`replies_only`), unless that
   account's `forward_unmatched` is false.
7. **Failures**: a message that fails goes to a retry list (`inbox_pending`) and is retried up to 5 times; then the
   owner is told. The cursor still moves on.

All owner alerts go from the first sending Gmail account that works, to the account's `owner_alert_email`.

---

## 9. The plan email and the approval page

- **The plan email** (`build-plan/email.ts`) goes to the `approval_email_to` setting. It contains:
  - a "Please check" box: no leads file today, a loader error, paused accounts, the inbox reader or sender not
    running, recent errors;
  - per account and region, every email with its send time (the lead's local time and the owner's time);
  - the leads left out and why;
  - every email body in full;
  - a **Review and approve** button that links to `approval_page_url?token=<approval_token>`.
- **The approval page** (`web/approve.html`) uses only the publishable key. It can only call
  `plan_for_approval(token)` and `approve_plan(token, remove[])`.
  - A removed new lead is dropped for good (`rejected`). A removed follow-up comes back in the next plan.
  - Items whose time passed before approval are skipped, not sent late.
  - Approving after `window_end` expires the plan.

---

## 10. The dashboard

`web/dashboard.html`, `dashboard.js` and `dashboard.css` are a read-only page. Access is a private link,
`…/dashboard#key=<64 hex>`. The key stays in the URL fragment, never on a server. Make one with
`select create_dashboard_key('Owner (all accounts)');`, which shows the key once. `create_dashboard_key('Name',
'<their account email>')` makes a key for one team member, who sees only their own account. To revoke a key, set
`revoked_at`.

Pages:
- **Overview**: totals, emails per day, replies waiting, today's emails, account cards.
- **Leads**: search, filters, CSV export.
- **Accounts**: a CRM per account.
- **Pipeline board**.
- **Today**: the plan and the Approve button.
- **Replies**.
- **AI Conversion** and the notification bell.

`/dashboard?demo` shows made-up sample data from `web/demo.json`. Open and click tracking are deliberately not used:
replies are the signal.

---

## 11. Getting leads in

### The daily file

Put one file per day in `leads by date/`, named `YYYY-MM-DD.md` or `YYYY-MM-DD anything.md`. Files whose name starts
with `_` are never loaded. The format is in `leads by date/_TEMPLATE.md`: one Markdown table whose header includes an
Email column.

| Column | Required | Notes |
|---|---|---|
| First name | yes | how the email greets them |
| Email | yes | their own work address |
| Company | yes | |
| Brand | yes | |
| Model | yes | used in the subject: "a thought on the [Model]" |
| Month | yes, except distributor | launch month, like `October` |
| Variant | no (default `standard`) | `standard` (already released), `upcoming`, `importer`, `distributor` |
| Country | for importer and distributor | |
| Time zone | yes | IANA, like `Europe/London`. If left empty, it is filled from the country when it can be. |
| Full name, Title, Note | no | the note is kept for us and never goes in an email |

`python scripts/load-outreach.py` loads today's file, plus any file from the last 14 days that was never loaded or
has changed since. It writes `<file>.result.md` (what was added and what was left out, with reasons), adds a line to
`_load-log.md`, and writes a heartbeat the plan email reads. `--check` reads the file and adds nothing. Loading the
same file twice is safe: leads already in are skipped as "already a lead". Schedule it on a machine that is always
on, a few minutes before the plan is built.

### The leads API (`muse-api`)

For a research agent that pushes leads directly. Base URL: `https://<ref>.supabase.co/functions/v1/muse-api`.
Header `x-api-key: <MUSE_API_KEY>`. Every call is POST with a JSON body. At most 300 leads per call.

- `POST /check` `{"leads":[{"email","company"}]}` returns, for each lead, `ok` and the reason if it isn't.
- `POST /leads` `{"leads":[…same fields as the file…], "dry_run"?: true, "date"?: "YYYY-MM-DD"}` adds leads.
  `dry_run` runs every check and shows each Email 1, then keeps nothing.
- `POST /status` `{"since": ISO time}` or `{"emails": [...]}` returns each lead's state and its events.

The API can never send, approve or change anything else. The last 20 calls are kept in `heartbeats`
(`muse-api-calls`), so "is the agent connected?" has an answer.

---

## 12. Optional parts

- **AI replies** (`ai-reply`, `_shared/ai.ts`, table `ai_drafts`; **off**: `ai_replies_enabled` = false).
  - For a lead who replied, Claude reads the thread and the `knowledge_base` (notes, prices, video transcripts,
    links the owner adds on the dashboard).
  - It chooses to draft a reply, ask the expert (`ai_info_email`) a question first, not reply, or hand over to a
    person.
  - Every draft is emailed to the owner, who answers "send", asks for changes, or cancels. Only "send" from the
    owner's verified address sends it, exactly as approved.
  - To switch it on: set the setting to true and add the cron shown in migration 0030.
- **Notifications** (`notifications` table, `refresh_notifications()` every 15 min, `notify` each morning). A
  conversation where the lead wrote last ("reply needed"), or where we wrote last more than `no_reply_days` ago
  ("no reply"), shows on the dashboard bell and in the morning email.
- **History import** (`history-import`, run by hand once per account). It reads an account's Sent folder (headers
  only) and adds every recipient to `suppression` as `emailed_history`, so earlier contacts are never cold-emailed
  again by mistake.
- **SMTP/IMAP mailboxes** (`provider = 'smtp'`, for example a company-domain mailbox). They are read for replies and
  can send approved single emails. They are **not** used for plan emails: cold email from the company domain puts the
  domain's reputation at risk, and the pre-send thread check reads Gmail only.

---

## 13. Settings reference

These values are the ones the first owner ended with. Start lower with new accounts, and ask your human (section 18).

| Key | Value | Meaning |
|---|---|---|
| `default_sequence` | `"v12"` | the sequence every new lead gets (the key the templates use) |
| `sequence_length` | `{"v12": 11, ...}` | emails per lead |
| `followup_gaps_days` | `{"v12": [2,3,3,3,3,3,3,3,3,3], ...}` | days after the previous email, for Emails 2 to 11 |
| `per_account_cap` | `45` | most emails per account per day. The `accounts.daily_cap` check allows 0 to 45. |
| `max_new_per_account` | `19` | most new leads (Email 1) per account per day |
| `max_new_per_day` | `133` | most new leads per plan in total |
| `max_followups_per_day` | `210` | most follow-ups per plan |
| `gap_seconds` | `[300, 480]` | random gap between two sends on one account (5 to 8 minutes) |
| `local_window` | `["09:00","11:00"]` | sending window in the lead's own time zone |
| `same_day_catch_up` | `true` | if a lead's morning has passed, send today anyway |
| `send_on_weekends` | `true` | if false, weekend sends move to Monday |
| `plan_window_hours` | `24` | how long an approved plan runs |
| `approval_lead_minutes` | `15` | the plan starts this long after it is built |
| `followup_stale_days` | `5` | a follow-up with no room this many approved plans in a row closes the lead |
| `bounce_pause_limit` | `2` | bounces in 24 h that pause an account |
| `approval_email_to` | `"owner@example.com"` | who gets the plan email and AI drafts |
| `approval_page_url` | `"https://your-app.vercel.app/approve"` | the approval page |
| `blocked_sender` | `"main@example.com"` | the main inbox, never a cold sender |
| `ai_replies_enabled` | `false` | AI reply drafts on or off |
| `ai_info_email` | `"expert@example.com"` | who the AI asks about prices and new questions |
| `ai_nudges_per_day`, `ai_nudge_after_days`, `ai_nudge_gap_days` | `2`, `7`, `14` | limits on AI follow-ups to quiet conversations |
| `no_reply_days` | `3` | when a quiet conversation becomes a notification |
| `notify_email_enabled` | `true` | the morning notification email |

Change one with `update settings set value = '<json>'::jsonb where key = '<key>';`. Never hard-code these in code.

**On volume:** a new Gmail account sending 45 cold emails a day without warm-up risks being blocked. Start new
accounts at around 10 to 15 a day, keep bounces low, and raise slowly. Ask your human what their accounts can take.

---

## 14. Setup from zero

Do these in order. After each step there's a check: don't move on until it passes.

### 14.1 Accounts your human needs
- A **Supabase** project (the free plan is fine to start).
- A **Google Cloud** project for the Gmail OAuth app.
- The **Gmail accounts** that will send (team accounts, not the main inbox), plus the main inbox if it should be read.
- A **Vercel** account for the two pages.
- An **Anthropic API key** (strongly advised: without it, every unclear message counts as a reply).

### 14.2 Local setup
1. Clone the repo and copy `.env.example` to `.env`.
2. Fill in `SUPABASE_URL`, `SUPABASE_PROJECT_REF`, `SUPABASE_SECRET_KEY` (Project Settings → API Keys) and
   `SUPABASE_ACCESS_TOKEN` (account → Access Tokens, with access to this project).
3. Make up long random values for `ADMIN_KEY`, `OAUTH_STATE_SECRET` and `MUSE_API_KEY`. For example:
   `python -c "import secrets; print(secrets.token_hex(32))"`.
4. **Check:** `echo "select 1" | ./run-sql.sh -` returns `[{"?column?":1}]`.

### 14.3 Replace the placeholders
Search the whole repo for each placeholder and put in your human's values:

| Placeholder | What it is |
|---|---|
| `your-project-ref` | the Supabase project ref (migration 0004, `supabase/config.toml`, `web/config.js`) |
| `sb_publishable_YOUR_KEY` | the Supabase publishable key (`web/config.js`; public by design) |
| `your-app.vercel.app` | where `web/` will be hosted |
| `Your Company`, `Team Your Company` | the company name and the sign-off line (`sop/templates.py`, `_shared/html.ts`, `_shared/ai.ts`) |
| `yourcompany.com` | the company email domain (mail from it always counts as "us") |
| `owner@example.com` | who approves plans and gets alerts |
| `main@example.com` | the main inbox: read for replies, never a cold sender |
| `sender1@example.com` … | the sending Gmail accounts |
| `owner@yourcompany.com`, `founder@yourcompany.com` | sample SMTP mailboxes (migration 0013). Change or delete those rows. |
| `expert@example.com` | who the AI asks before replying about prices |

Also rewrite the business description in the prompts in `_shared/classify.ts` and `_shared/ai.ts` (they currently
describe a film studio pitching car brands).

**Check:** `grep -rn "example.com\|your-project-ref\|Your Company\|yourcompany" .` lists only the places your human
chose to keep.

### 14.4 Database
1. Apply every migration in order:
   `for f in supabase/migrations/*.sql; do echo "$f"; ./run-sql.sh "$f"; done`
   Every file must return `[]` or rows, not an error. If one fails, fix it and run that file again before going on.
2. Put the admin key in Vault, so `call_worker` can call the functions:
   `echo "select vault.create_secret('<ADMIN_KEY value>', 'admin_key');" | ./run-sql.sh -`
3. Fix the sample rows the migrations added. Set `accounts` to your human's real addresses, and delete the SMTP rows
   if they won't use them. Set `approval_email_to`, `approval_page_url`, `blocked_sender` and `ai_info_email`.
   The `accounts_not_main` check names the main inbox; adjust it if their main inbox differs.
4. **Check:** `echo "select key, value from settings order by key" | ./run-sql.sh -` shows the values you expect.
   `echo "select jobname, schedule from cron.job" | ./run-sql.sh -` lists `check-inbox`,
   `refresh-notifications`, `send-due`, `build-plan` and `notify`.

### 14.5 The email templates
1. Rewrite `sop/templates.py` with your human's own emails: 4 versions of Email 1 and Emails 2 to 11. Keep the
   placeholders, no dashes, and end every body with the sign-off line.
2. `python sop/templates.py > supabase/seed/sop_templates.sql && ./run-sql.sh supabase/seed/sop_templates.sql`
3. Every template starts **unapproved**. Show your human each one, and only after their clear yes run:
   `update sop_templates set is_approved = true where sequence = 'v12' and step = <n> and variant = '<v>';`
4. **Check:** `select step, variant, is_approved from sop_templates where is_active order by 1, 2;`

### 14.6 Google OAuth
1. In Google Cloud: enable the **Gmail API**. On the OAuth consent screen, choose External with scope
   `https://www.googleapis.com/auth/gmail.modify`.
2. Credentials → OAuth client ID → **Web application**, with redirect URI
   `https://<ref>.supabase.co/functions/v1/gmail-oauth`.
3. **Publish the app ("In production").** In Testing mode, logins expire after 7 days and sending stops. Unverified is
   fine for a small team: users click Advanced → Go to … → Allow. There is a lifetime cap of 100 users.
4. Put the client ID and secret in `.env` too.

### 14.7 Function secrets and deploy
1. Set the secrets in Supabase (Dashboard → Edge Functions → Secrets, or the API): `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `OAUTH_STATE_SECRET`, `ADMIN_KEY`, `ANTHROPIC_API_KEY`, `MUSE_API_KEY`. Add
   `SMTP_OWNER_PASSWORD` / `SMTP_FOUNDER_PASSWORD` only if you keep SMTP mailboxes; each account's `password_secret`
   names its secret.
2. Type check, then deploy every function:
   ```bash
   cd supabase/functions && for f in */index.ts; do npx -y deno@2.5.6 check --quiet "$f" || echo "FAILED $f"; done; cd ../..
   for f in ai-reply ai-sync build-plan check-inbox gmail-oauth history-import muse-api notify send-due send-test; do
     npx -y supabase@2.121.0 functions deploy $f --project-ref "$SUPABASE_PROJECT_REF" --use-api --no-verify-jwt; done
   ```
3. **Check:** `curl -sS -X POST "$SUPABASE_URL/functions/v1/check-inbox" -H "x-admin-key: $ADMIN_KEY"` returns JSON,
   not "forbidden".

### 14.8 Connect the Gmail accounts
For each account:
1. Insert the row: `insert into accounts (email, owner_name, owner_alert_email, signature_name, daily_cap) values (...)`.
   The status starts as `pending_oauth`.
2. Open `https://<ref>.supabase.co/functions/v1/gmail-oauth?account=<that gmail>` in a browser **signed in as that
   Gmail account**, and click Allow. The function checks that the login matches, stores the refresh token in Vault and
   sets the status to `active`.
3. Set each account's Google profile photo visibility to "Anyone", so a face shows in the lead's inbox.
4. Optional: run `history-import` for that account, so everyone it already emailed by hand is never cold-emailed
   again. Call `POST /functions/v1/history-import` with the admin key and `{"account": "<gmail>"}`. Each call reads
   one page of up to 250 sent messages; repeat with the returned `nextPageToken` until it is null.

**Check:** `select email, status from accounts;` shows them all `active`.

The main inbox, if it's read too: `role = 'replies_only'`, `daily_cap = 0`, connected the same way.

### 14.9 The pages
1. Put the project URL and publishable key in `web/config.js`.
2. Deploy the `web/` folder to Vercel (import the repo with root directory `web`, or upload it).
3. Set `approval_page_url` to `https://<your app>/approve`.
4. Make the owner's dashboard link: `select create_dashboard_key('Owner (all accounts)');`. The link is
   `https://<your app>/dashboard#key=<key>`. Give it to your human privately; it's shown only once.

**Check:** the dashboard opens with that link, and `/dashboard?demo` shows sample data.

### 14.10 The daily loader
Schedule `python scripts/load-outreach.py` on a machine that is always on, a few minutes before the plan time:
Windows Task Scheduler, cron, or similar, with `.env` in the repo folder. `LEADS_FOLDER` can point somewhere else.

---

## 15. The first test run

Never test on real leads. Use your human's own addresses as test leads, and mark them as tests so they never count.

1. **One test send:** `POST /functions/v1/send-test` with the admin key, from one account to your human's own
   address. Then confirm with them that it arrived, looks right, and the links are plain.
2. **A test lead:** add a row through the loader or `import_leads`, with your human's own address. Then
   `update leads set added_by = 'test' where email = '...';`.
3. **A test plan:** run `build-plan` by hand
   (`curl -X POST "$SUPABASE_URL/functions/v1/build-plan" -H "x-admin-key: $ADMIN_KEY"`). Check the plan email
   arrives, open the Approve link, and approve.
4. **Watch it send** at its slot. The `heartbeats` row for `send-due` and the lead's `events` show it.
5. **Reply** to it from the test address, wait up to 15 minutes, and check that the lead became `replied`, the alert
   arrived, and the next follow-up won't go.

Only when all five pass should real leads go in.

---

## 16. Running it day to day

What your human does:
- Make sure the day's lead file is in `leads by date/` before the loader runs.
- Open the plan email, check it, remove anything wrong, and approve before the first slot.
- Answer replies from their own Gmail. Nothing else needs labelling or updating.

What you check when asked "is it working?":
```sql
select worker, last_seen_at, left(detail::text, 200) from heartbeats order by last_seen_at desc;
select plan_date, status, approved_at from send_plans order by plan_date desc limit 3;
select status, count(*) from plan_items where plan_id = '<today>' group by 1;
select email, status, paused_reason from accounts;
select type, count(*) from events where occurred_at > now() - interval '1 day' group by 1;
```
`check-inbox` should have run in the last 15 minutes and `send-due` in the last few minutes.

Reading tables over REST works even without the access token:
`$SUPABASE_URL/rest/v1/<table>?select=...` with headers `apikey` and `Authorization: Bearer` set to the secret key.

---

## 17. Changing things safely

- **A setting:** update the `settings` row. That takes effect at the next run. Say what it changes before you do it.
- **The email copy:** edit `sop/templates.py`, regenerate the seed, run it. Changed templates must be approved again
  by your human. Plans already approved keep the text they were approved with.
- **The schema or SQL functions:** write a new migration, `supabase/migrations/YYYYMMDDHHMMSS_name.sql`. Dry-run it:
  `{ echo "begin;"; cat file.sql; echo "rollback;"; } | ./run-sql.sh -`. Then apply it and record it in
  `supabase_migrations.schema_migrations`. To change a big function like `build_send_plan`, copy its latest full
  text into the new migration and edit it there.
- **An Edge Function:** edit, type check, deploy, then run it once by hand and read its JSON answer.
- **A different business:** rewrite the copy in `sop/templates.py`, the prompts in `_shared/classify.ts` and
  `_shared/ai.ts`, and the lead fields if needed. The template placeholders are filled in `render_step`, and the
  required fields are checked in `import_leads`.

---

## 18. Questions to ask your human before you start

1. Which Gmail accounts will send, and how old or warmed up are they? This sets `per_account_cap` and
   `max_new_per_account`: start low.
2. Which address approves the plan and gets alerts? Which inbox is the main one (read only, never a sender)?
3. What time zone are they in, and what time should the plan arrive? This sets the cron times in UTC.
4. What do they sell, and what should the emails say? Get their approval on every template before any real send.
5. Who should the AI ask about prices, and do they want AI replies on at all? It's off by default.
6. Who should never be emailed: current clients, partners, past contacts? Add them to `suppression`:
   ```sql
   insert into suppression (value, value_type, reason, note)
   values ('example.com', 'domain', 'excluded_domain', 'why');
   ```
   Also run `history-import` on accounts that already sent by hand.
7. Where will the daily lead file come from, and on which always-on machine will the loader run?

---

## 19. Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| The plan email says "No leads were loaded today" | the loader didn't run or crashed (machine off, window closed) | run `python scripts/load-outreach.py` by hand and read `_load-log.md` and the `.result.md` file |
| A lead is "left out" | the reason is in the result file or `send_plans.skipped` | usually a duplicate company, a missing field, or a dash |
| Nothing was sent today | the plan wasn't approved, or the plan expired | check `send_plans.status`; nothing sends without approval |
| An item was "skipped: approved after its send time" | approved too late | it comes back in the next plan |
| An account is `paused` | 2 bounces in 24 h, or the Google login expired | read `paused_reason`; fix the cause, reconnect with the gmail-oauth link if needed, set it back to `active` |
| `invalid_grant` from Google | the OAuth app is in Testing (7-day logins), or the password changed | publish the app and reconnect the account |
| `check-inbox` is old in `heartbeats` | cron or Vault admin key problem | `select * from cron.job_run_details order by start_time desc limit 10;` and check the `admin_key` secret matches `ADMIN_KEY` |
| A reply wasn't detected | it came from an address and domain that match no lead | it was forwarded to the owner as "Email for … from …"; add the lead or reply by hand |
| Deploy fails with 401 or 403 | the access token is wrong, or from an account without this project | make a new token in the account that owns the project |
| Odd characters (â€™) in emails | Windows read UTF-8 as cp1252 | see section 20 |

---

## 20. Gotchas we already paid for

- Supabase serves Edge Function responses as `text/plain`, so pages go on Vercel.
- Vercel's Hobby plan allows crons at most daily: frequent jobs use `pg_cron`.
- Deploy with `--use-api` if Docker isn't available.
- Direct Postgres ports (5432, 6543) are often blocked from cloud sessions: use `run-sql.sh` (Management API) or REST.
- Gmail splits "On … wrote:" over several lines; `stripQuoted` handles up to 3.
- Free-mail domains never count as "same company" (`is_free_mail`).
- PostgREST can't upsert against the partial unique index on `events (gmail_message_id, type)`: check first, and
  treat error 23505 as already handled.
- Email trackers (for example Mailsuite reminders) drop messages into the lead's thread. They are never replies;
  anything checking "who wrote last" must skip them (`isAutomatic` in `classify.ts`).
- Never send real emails through a chat Gmail connector: it rewrites every link into a google.com redirect that can
  expire and look like phishing. Send through this code, which writes links exactly as given.
- On Windows, Python reads a pipe as cp1252 and garbles curly quotes. Read UTF-8 explicitly, and count the real
  characters before sending anything built on a PC.
- In PL/pgSQL, a `case … end` inside an `if` condition breaks the parser: put it in a variable first.
- An IMAP server (Dovecot) marks mail read unless folders are opened with EXAMINE and fetched with BODY.PEEK.
  `UID SEARCH UID n:*` always returns the newest message even past n, so keep only UIDs above n.
- One person per company domain is in a sequence at a time. A second contact at the same company waits until the
  first one's sequence ends.

Good luck. Be careful with anything that sends, show your human what you're about to do, and report what actually
happened, numbers included.
