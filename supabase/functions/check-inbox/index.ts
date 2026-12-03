// Every 15 minutes: read new mail on every connected account, label it, act on it, and move each lead along the
// pipeline. Nobody labels anything by hand: stages come from the threads.
//   Gmail accounts are read through the Gmail API from a history cursor. The Hostinger mailboxes (provider 'smtp') are
//   read over IMAP: INBOX, Sent and Junk, read only (nothing is marked read or moved), each folder from the last
//   message read (accounts.imap_last_uid; the first run starts at the newest message, so old mail is never read).
//   IMAP has no thread ids: a Hostinger message is in a lead's thread when it answers (In-Reply-To, References) one of
//   the lead's emails. No labels there.
//   Received mail: matched to a lead by thread, then by the sender's address (for a bounce: the address it failed
//   for), then by the sender's company domain (only leads we emailed, and never on the main Gmail). An email seen in two
//   of our inboxes counts once.
//   Sent mail: a message from our side to a lead (in the lead's thread, or to the lead's address in a new thread) that
//   is not one of the system's own sends is a team message and stops the sequence. Mail to the owner or the expert is ours.
//   Mail in a team (sending) inbox or the main Gmail that matches no lead and is not automatic is forwarded to the owner, so a reply from
//   an unexpected address is never lost; not from the inboxes he reads himself (accounts.forward_unmatched false).
//   A message that fails (a Gmail, IMAP or database error, or the run is out of time) goes to a retry list
//   (inbox_pending) and is tried again on the next runs, up to 5 times, then the owner is told; the cursor still moves on.
import { db } from "../_shared/db.ts";
import { accessTokenFor, addLabel, ensureLabel, getMessage, gmail, newMessageIds, ParsedMessage, sendEmail, SendError } from "../_shared/gmail.ts";
import { ImapCursor, ImapReader } from "../_shared/smtp.ts";
import {
  claudeVerdict, fallbackVerdict, Intent, isAutomatic, isDeliveryReport, Label, ruleVerdict, teamStage, TRACKER_FROM, Verdict,
} from "../_shared/classify.ts";

const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.in", "yahoo.in", "yahoo.co.uk", "ymail.com",
  "outlook.com", "outlook.in", "hotmail.com", "hotmail.co.uk", "live.com", "live.in", "msn.com", "icloud.com", "me.com",
  "mac.com", "aol.com", "proton.me", "protonmail.com", "pm.me", "zoho.com", "yandex.com", "mail.ru", "gmx.com", "gmx.de",
  "web.de", "mail.com", "rediffmail.com", "qq.com", "163.com", "naver.com"]);

const GMAIL_LABEL: Record<Label, string> = {
  reply: "Outreach/Replied", team_reply: "Outreach/Replied", colleague_reply: "Outreach/Replied",
  ooo: "Outreach/Out of office", bounce: "Outreach/Bounced", unsubscribe: "Outreach/Unsubscribed",
  auto_reply: "Outreach/Auto reply",
};

const INTENT_STAGE: Partial<Record<Intent, string>> = {
  interested: "interested", not_interested: "not_interested", accepted: "won", declined: "lost",
};

const LIVE = ["waiting_approval", "queued", "active", "ooo"];
const LEAD_COLS = "id, email, domain, full_name, company, status, stage, account_id, thread_id, gmail_message_id, current_step, first_reply_at";
const BUDGET_MS = 100_000;        // after this, messages wait for the next run (the call itself is cut at 140 s)
const MAX_TRIES = 5;
const UNMATCHED_ALERTS_PER_RUN = 5;
const WEBMAIL = "https://mail.hostinger.com";   // Hostinger webmail has no link to one message: alerts name the folder

interface Account {
  id: string; email: string; owner_name: string; owner_alert_email: string; last_history_id: string | null; role: string;
  provider: string; imap_host: string | null; imap_port: number | null; password_secret: string | null;
  imap_last_uid: Record<string, ImapCursor> | null; forward_unmatched: boolean;
}
interface Lead {
  id: string; email: string; domain: string; full_name: string | null; company: string; status: string; stage: string;
  account_id: string | null; thread_id: string | null; gmail_message_id: string | null; current_step: number; first_reply_at: string | null;
}
interface Ctx { team: Set<string>; internal: Set<string>; today: string; unmatchedAlerts: number }

const addrs = (v?: string) => (v ?? "").split(",").map((x) => (x.match(/<([^>]+)>/)?.[1] ?? x).trim().toLowerCase()).filter((x) => x.includes("@"));
const recipients = (m: ParsedMessage) => [...addrs(m.headers["to"]), ...addrs(m.headers["cc"]), ...addrs(m.headers["bcc"])];
const threadLink = (acc: string, thread: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(acc)}#all/${thread}`;
// events.thread_id holds Gmail thread ids (the dashboard links to them); a Hostinger message has none.
const gmailThread = (acc: Account, m: ParsedMessage) => (acc.provider === "gmail" ? m.threadId : null);

// Where to open a message: its Gmail thread, or the Hostinger folder it is in.
function openAt(acc: Account, m: ParsedMessage, gmailWords: string) {
  if (acc.provider === "gmail") return `${gmailWords} (signed in as ${acc.email}):\n${threadLink(acc.email, m.threadId)}`;
  const folder = m.labelIds.includes("SENT") ? "Sent" : m.labelIds.includes("SPAM") ? "Junk" : "Inbox";
  return `Open it in Hostinger webmail (${WEBMAIL}), signed in as ${acc.email}: ${folder}, "${m.subject}" from ${m.from}.`;
}

// The Message-IDs an email answers: In-Reply-To, the first of References (the thread's start), then the rest of
// References, newest first.
function answers(m: ParsedMessage): string[] {
  const ids = (v?: string) => v?.match(/<[^<>\s",()]+>/g) ?? [];
  const refs = ids(m.headers["references"]);
  return [...new Set([...ids(m.headers["in-reply-to"]), ...refs.slice(0, 1), ...refs.slice(1).reverse()])].slice(0, 40);
}

const tokens = new Map<string, string>();
async function tokenFor(accountId: string) {
  if (!tokens.has(accountId)) tokens.set(accountId, await accessTokenFor(accountId));
  return tokens.get(accountId)!;
}

// Alerts go to the account's owner from the first sending account that works (never from the main Gmail), so one
// expired login does not silence them.
let alertSenders: { id: string; email: string }[] = [];
async function sendAlert(to: string, subject: string, body: string) {
  let last: unknown = "no sending account";
  for (const s of alertSenders) {
    try {
      await sendEmail(await tokenFor(s.id), { from: s.email, fromName: "Outreach", to, subject, body });
      return;
    } catch (e) {
      last = e;
      if (e instanceof SendError && e.sent === "unknown") return;   // it may have gone out; never twice
    }
  }
  throw new Error(`alert not sent: ${last}`);
}

async function leadWhere(column: "thread_id" | "email" | "id", value: string): Promise<Lead | null> {
  const { data, error } = await db.from("leads").select(LEAD_COLS).eq(column, value).limit(1);
  if (error) throw new Error(`leads: ${error.message}`);
  return (data?.[0] as Lead) ?? null;
}

// The lead whose thread a message is in. Gmail: by thread id. Hostinger: by the emails it answers, one of which is the
// lead's Email 1 (leads.rfc_message_id), a message recorded for the lead (events), or an approved email sent to them
// from that mailbox (outbox).
async function threadLead(acc: Account, m: ParsedMessage): Promise<Lead | null> {
  if (acc.provider === "gmail") return await leadWhere("thread_id", m.threadId);
  const ids = answers(m);
  if (!ids.length) return null;
  const { data: first, error } = await db.from("leads").select(LEAD_COLS).in("rfc_message_id", ids).limit(1);
  if (error) throw new Error(`leads: ${error.message}`);
  if (first?.length) return first[0] as Lead;
  for (const [table, column] of [["events", "rfc_message_id"], ["outbox", "gmail_message_id"]]) {
    const { data, error } = await db.from(table).select("lead_id").in(column, ids).not("lead_id", "is", null).limit(1);
    if (error) throw new Error(`${table}: ${error.message}`);
    if (data?.length) return await leadWhere("id", data[0].lead_id);
  }
  return null;
}

// Received mail outside a lead's thread: by the sender's address (for a bounce: the address it failed for), then by
// the sender's company domain.
async function findLead(m: ParsedMessage, acc: Account): Promise<Lead | null> {
  const byFrom = await leadWhere("email", m.from);
  if (byFrom) return byFrom;
  // A bounce names the address it failed for, in a header or in its text. Other mail is never matched by its text.
  if (isDeliveryReport(m)) {
    const failed = m.headers["x-failed-recipients"] ?? m.rawBody.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g)?.join(",") ?? "";
    for (const addr of failed.split(/[,\s]+/).filter(Boolean)) {
      const lead = await leadWhere("email", addr.toLowerCase());
      if (lead) return lead;
    }
    return null;
  }
  // Someone else at the company (a colleague, an alias): only in the team inboxes, only leads we actually emailed.
  if (acc.role !== "sender" || m.labelIds.includes("SPAM")) return null;
  const domain = m.from.split("@")[1];
  if (!domain || FREE_MAIL.has(domain)) return null;
  const { data, error } = await db.from("leads").select(LEAD_COLS).eq("domain", domain).not("last_sent_at", "is", null)
    .order("last_sent_at", { ascending: false }).limit(1);
  if (error) throw new Error(`leads: ${error.message}`);
  return (data?.[0] as Lead) ?? null;
}

// The system's own sends: plan emails, approved single emails (outbox), AI replies, and anything being sent right now.
// A Hostinger send is known by its Message-ID (what the outbox stores for it).
async function isSystemSend(lead: Lead, messageId: string): Promise<boolean> {
  if (lead.gmail_message_id === messageId) return true;
  const recent = new Date(Date.now() - 3600e3).toISOString();
  const found = await Promise.all([
    ...["plan_items", "outbox"].flatMap((t) => [
      db.from(t).select("id").eq("lead_id", lead.id).eq("gmail_message_id", messageId).limit(1),
      db.from(t).select("id").eq("lead_id", lead.id).eq("status", "sending").gt("claimed_at", recent).limit(1),
    ]),
    db.from("ai_drafts").select("id").eq("sent_message_id", messageId).limit(1),
  ]);
  return found.some((r) => (r.data?.length ?? 0) > 0);
}

function writesTo(m: ParsedMessage, lead: Lead) {
  const domain = String(lead.domain).toLowerCase();
  return recipients(m).some((a) => a === String(lead.email).toLowerCase() || (!FREE_MAIL.has(domain) && a.endsWith(`@${domain}`)));
}

function bounceIsFor(m: ParsedMessage, email: string) {
  const e = email.toLowerCase();
  return (m.headers["x-failed-recipients"] ?? "").toLowerCase().includes(e) || m.rawBody.toLowerCase().includes(e);
}

async function cancelPlanned(leadId: string, reason: string) {
  await db.from("plan_items").update({ status: "skipped", skip_reason: reason }).eq("lead_id", leadId).eq("status", "planned");
}

async function advance(lead: Lead, stage: string, evidence: string, at: string) {
  await db.rpc("advance_stage", { p_lead: lead.id, p_stage: stage, p_evidence: evidence, p_at: at });
}

async function alertOwner(acc: Account, lead: Lead, m: ParsedMessage, v: Verdict) {
  const who = lead.full_name ? `${lead.full_name} (${lead.company})` : lead.company;
  const asksForLoom = v.intent === "interested" && /loom|video|send it|yes/i.test(m.body);
  await sendAlert(acc.owner_alert_email, `${v.label === "colleague_reply" ? "Colleague replied" : "Reply"}: ${who}`, [
    `${m.from} replied to ${acc.email}.`,
    v.summary ? `\nSummary: ${v.summary}` : "",
    asksForLoom ? "\nThey look interested: send the Loom." : "",
    `\nTheir message:\n${m.body.slice(0, 1500)}`,
    `\n${openAt(acc, m, "Open the thread")}`,
    `\nThe sequence for this lead has stopped. Reply from the thread to continue the conversation.`,
  ].join("\n"));
}

// Something our team wrote to a lead: it ends the automatic sequence.
async function handleTeamMessage(acc: Account, lead: Lead, m: ParsedMessage) {
  if (await isSystemSend(lead, m.id)) return "system send";
  // The same email in two of our mailboxes (a Hostinger Sent copy and its BCC in the main Gmail) counts once.
  const rfc = m.headers["message-id"] ?? null;
  if (rfc) {
    const { data: dup } = await db.from("events").select("id").eq("rfc_message_id", rfc).eq("lead_id", lead.id).limit(1);
    if (dup?.length) return "already handled in another inbox";
  }
  if (LIVE.includes(lead.status)) {
    const { error } = await db.from("leads").update({ status: "replied", status_reason: `team replied ${m.internalDate.slice(0, 10)}` })
      .eq("id", lead.id).in("status", LIVE);
    if (error) throw new Error(`leads: ${error.message}`);
    await cancelPlanned(lead.id, "team replied");
  }
  const { error: evErr } = await db.from("events").insert({
    lead_id: lead.id, account_id: acc.id, type: "team_message", thread_id: gmailThread(acc, m), gmail_message_id: m.id,
    rfc_message_id: rfc, occurred_at: m.internalDate,
    detail: { from: m.from, subject: m.subject, text: m.body.slice(0, 4000) },
  });
  if (evErr?.code === "23505") return "already handled";
  if (evErr) throw new Error(`events: ${evErr.message}`);
  let found = null;
  try {
    found = await teamStage(m);
  } catch (e) {
    console.error("team stage failed", e);
  }
  if (found) await advance(lead, found.stage, found.evidence, m.internalDate);
  return `team message${found ? `, stage ${found.stage} (${found.source})` : ""} for ${lead.email}`;
}

// Mail in a team inbox or the main Gmail that matches no lead: forwarded to the owner unless it is automatic, spam, old,
// or from us, or the inbox is one he reads himself (owner@ and founder@, asked 20 Oct). The main Gmail too since
// 23 Nov (The owner: every email that comes to it should notify him).
async function unmatched(acc: Account, m: ParsedMessage, ctx: Ctx) {
  if (!["sender", "replies_only"].includes(acc.role) || !acc.forward_unmatched || m.labelIds.includes("SPAM") || isAutomatic(m) || ctx.team.has(m.from) || ctx.internal.has(m.from)
      || m.from.endsWith("@yourcompany.com") || Date.now() - Date.parse(m.internalDate) > 2 * 864e5) return "not a lead";
  if (ctx.unmatchedAlerts >= UNMATCHED_ALERTS_PER_RUN) return "not a lead (alert limit for this run reached)";
  ctx.unmatchedAlerts++;
  await sendAlert(acc.owner_alert_email, `Email for ${acc.owner_name} from ${m.from}`, [
    `${m.from} wrote to ${acc.email}, and it matches no lead. If it answers our outreach (a colleague, a personal address, a forward), reply from that inbox.`,
    `\nSubject: ${m.subject}`,
    `\n${m.body.slice(0, 1500)}`,
    `\n${openAt(acc, m, "Open it")}`,
  ].join("\n"));
  return "not a lead; sent to the owner";
}

// token: the Gmail access token, for labels; null for a Hostinger mailbox.
async function handle(token: string | null, acc: Account, m: ParsedMessage, ctx: Ctx) {
  const seen = await db.from("events").select("id").eq("gmail_message_id", m.id).limit(1);
  if (seen.data?.length) return "already handled";
  // A Mailsuite "no reply yet" reminder lands inside the lead's thread; it is not the lead writing.
  if (TRACKER_FROM.test(m.from)) return "tracker reminder, ignored";
  // The AI's approval and the expert emails (ai-reply reads those; the owner's address is also the test lead's). Gmail only.
  if (acc.provider === "gmail") {
    const { data: aiThread } = await db.rpc("is_ai_thread", { p_thread: m.threadId });
    if (aiThread) return "AI approval thread, left to ai-reply";
  }

  const sentByUs = m.labelIds.includes("SENT") || m.from === acc.email;
  if (sentByUs) {
    const rcpt = recipients(m);
    if (rcpt.length && rcpt.every((a) => ctx.internal.has(a) || ctx.team.has(a))) return "internal mail";
    let lead = await threadLead(acc, m);
    if (lead && !writesTo(m, lead)) return "own message, not to the lead";
    for (const a of lead ? [] : rcpt) {
      lead = await leadWhere("email", a);
      if (lead) break;
    }
    return lead ? await handleTeamMessage(acc, lead, m) : "own message";
  }

  // The owner or the expert writing into a team inbox (answering an alert, say) is not a lead, unless it is in a lead's
  // thread (that is how the test leads work).
  const inThread = await threadLead(acc, m);
  if (ctx.internal.has(m.from) && !inThread) return "mail from the owner or the expert";
  const lead = inThread ?? await findLead(m, acc);
  if (!lead) return await unmatched(acc, m, ctx);
  const rfc = m.headers["message-id"] ?? null;
  if (rfc) {
    const { data: dup } = await db.from("events").select("id").eq("rfc_message_id", rfc).eq("lead_id", lead.id).limit(1);
    if (dup?.length) return "already handled in another inbox";
  }

  let v = ruleVerdict(m, ctx.team);
  if (v?.label === "team_reply") return await handleTeamMessage(acc, lead, m);
  if (!v) {
    try {
      v = await claudeVerdict(m, ctx.today);
    } catch (e) {
      console.error("claude failed", e);
    }
    v ??= fallbackVerdict(m);
  }
  // A bounce counts only when it is about the lead's own address (not a colleague copied in, not a delay notice).
  if (v.label === "bounce" && !bounceIsFor(m, lead.email)) v = { label: "auto_reply", source: "rule", summary: "a delivery report about another address" };
  if (v.label === "reply" && m.from !== lead.email && !inThread) v = { ...v, label: "colleague_reply" };
  // Won or lost only on the lead's own word: in their thread or from their own address.
  if ((v.intent === "accepted" || v.intent === "declined") && m.from !== lead.email && !inThread) {
    v = { ...v, intent: v.intent === "accepted" ? "interested" : "not_interested" };
  }

  const live = LIVE.includes(lead.status);
  const update: Record<string, unknown> = {};
  const isReply = v.label === "reply" || v.label === "colleague_reply";
  const suppress: string[] = [];
  let alert = false;

  switch (v.label) {
    case "reply":
    case "colleague_reply":
      if (live) update.status = "replied";
      update.status_reason = `${v.label} ${m.internalDate.slice(0, 10)}`;
      if (!lead.first_reply_at) Object.assign(update, { first_reply_at: m.internalDate, replied_after_step: lead.current_step });
      alert = true;
      break;
    case "ooo": {
      if (!live) break;
      const back = v.returnDate ?? new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
      const { data: due } = await db.rpc("next_business_day", { d: new Date(Date.parse(back) + 864e5).toISOString().slice(0, 10) });
      Object.assign(update, { status: "ooo", ooo_until: back, next_due_date: due, status_reason: `out of office until ${back}` });
      break;
    }
    case "bounce":
      if (live) Object.assign(update, { status: "bounced", status_reason: "bounced" });
      suppress.push(lead.email);
      break;
    case "unsubscribe":
      if (lead.status !== "won") Object.assign(update, { status: "stopped", status_reason: "asked to stop" });
      suppress.push(lead.email, m.from);
      break;
    case "auto_reply":
      break;
  }

  // Act first, record last: if anything here fails, the message is retried (an alert may repeat; never get lost).
  if (Object.keys(update).length) {
    const { error } = await db.from("leads").update(update).eq("id", lead.id);
    if (error) throw new Error(`leads: ${error.message}`);
    if (update.status && update.status !== lead.status) await cancelPlanned(lead.id, String(update.status_reason));
  }
  for (const value of [...new Set(suppress.map((x) => x.toLowerCase()))].filter((x) => !ctx.team.has(x) && !ctx.internal.has(x))) {
    await db.from("suppression").upsert({ value, value_type: "email", reason: v.label === "bounce" ? "bounce" : "unsubscribe" },
      { onConflict: "value,reason", ignoreDuplicates: true });
  }
  if (v.label === "unsubscribe") await db.from("ai_handles").update({ state: "off" }).eq("lead_id", lead.id);
  if (isReply) {
    const evidence = v.summary ?? m.body.split("\n").find((l) => l.trim()) ?? "";
    await advance(lead, "replied", evidence, m.internalDate);
    const stage = v.intent ? INTENT_STAGE[v.intent] : undefined;
    if (stage) await advance(lead, stage, evidence, m.internalDate);
  }
  if (alert) await alertOwner(acc, lead, m, v);

  const { error: evErr } = await db.from("events").insert({
    lead_id: lead.id, account_id: acc.id, type: v.label, thread_id: gmailThread(acc, m), gmail_message_id: m.id, rfc_message_id: rfc,
    label_source: v.source, occurred_at: m.internalDate,
    detail: { from: m.from, subject: m.subject, summary: v.summary ?? null, intent: v.intent ?? null,
              return_date: v.returnDate ?? null, text: m.body.slice(0, 4000) },
  });
  if (evErr?.code === "23505") return "already handled";
  if (evErr) throw new Error(`events: ${evErr.message}`);

  if (token) {
    try {
      await addLabel(token, m.id, await ensureLabel(token, acc.email, GMAIL_LABEL[v.label]));
    } catch (e) {
      console.error("label failed", e);   // a missing label never loses the reply
    }
  }
  if (v.label === "bounce") await maybePause(acc);
  return `${v.label} (${v.source}${v.intent ? `, ${v.intent}` : ""}) for ${lead.email}`;
}

async function maybePause(acc: Account) {
  const { data: limit } = await db.rpc("setting", { k: "bounce_pause_limit" });
  const since = new Date(Date.now() - 864e5).toISOString();
  const { count } = await db.from("events").select("id", { count: "exact", head: true })
    .eq("account_id", acc.id).eq("type", "bounce").gte("occurred_at", since);
  if ((count ?? 0) < Number(limit ?? 2)) return;
  const { data: changed } = await db.from("accounts").update({ status: "paused", paused_reason: `${count} bounces in 24 hours` })
    .eq("id", acc.id).eq("status", "active").select("id");
  if (!changed?.length) return;
  await db.from("events").insert({ account_id: acc.id, type: "account_paused", detail: { bounces_24h: count } });
  try {
    await sendAlert(acc.owner_alert_email, `Account paused: ${acc.email}`,
      `${acc.email} had ${count} bounces in 24 hours, so it stopped sending to protect the account. Its inbox is still read, and its follow-ups wait (they are not closed) until it is switched back on.\n\nUsually a bad batch of addresses causes this. Once the cause is clear, ask Claude to switch it back on.`);
  } catch (e) {
    console.error("pause alert failed", e);   // the plan email lists paused accounts too
  }
}

// What one run reads in one account.
interface Mailbox {
  ids: string[];                                     // new since the cursor
  notes: string[];                                   // for the report: a cursor started or reset
  token: string | null;                              // Gmail only, for labels
  read(id: string): Promise<ParsedMessage | null>;   // null: deleted before it was read
  where(id: string): string;                         // for the owner, when a message can't be read
  save(): Promise<void>;                             // moves the cursor on
  close(): Promise<void>;
}

async function gmailBox(acc: Account): Promise<Mailbox> {
  const token = await tokenFor(acc.id);
  let found = acc.last_history_id ? await newMessageIds(token, acc.last_history_id) : null;
  if (!found) {
    // Cursor missing or too old: look back two days. The profile first, so nothing falls between the two.
    const profile = await gmail(token, "/profile");
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const list = await gmail(token, "/messages?q=" + encodeURIComponent("(in:inbox OR in:sent OR in:spam) newer_than:2d") +
        `&maxResults=100${pageToken ? `&pageToken=${pageToken}` : ""}`);
      ids.push(...(list.messages ?? []).map((x: { id: string }) => x.id));
      pageToken = list.nextPageToken;
    } while (pageToken && ids.length < 500);
    found = { ids, historyId: String(profile.historyId) };
  }
  const { ids, historyId } = found;
  return {
    ids, notes: [], token,
    read: async (id) => {
      try {
        return await getMessage(token, id);
      } catch (e) {
        if (String(e).includes(" 404:")) return null;   // deleted in Gmail before it was read: nothing to do
        throw e;
      }
    },
    where: (id) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(acc.email)}#all/${id}`,
    save: async () => { await db.from("accounts").update({ last_history_id: historyId }).eq("id", acc.id); },
    close: async () => {},
  };
}

// A Hostinger mailbox over IMAP. news() opens the three folders first, so retries (keyed by folder) can be read too.
async function imapBox(acc: Account): Promise<Mailbox> {
  const box = await ImapReader.open({ email: acc.email, imap_host: acc.imap_host!, imap_port: acc.imap_port!, password_secret: acc.password_secret! });
  try {
    const { keys, next, notes } = await box.news(acc.imap_last_uid ?? {}, new Date(Date.now() - 2 * 864e5));
    return {
      ids: keys, notes, token: null,
      read: (key) => box.read(key),
      where: (key) => `Hostinger webmail (${WEBMAIL}), signed in as ${acc.email}: the ${box.folderOf(key)} folder`,
      save: async () => { await db.from("accounts").update({ imap_last_uid: next }).eq("id", acc.id); },
      close: () => box.close(),
    };
  } catch (e) {
    await box.close();
    throw e;
  }
}

Deno.serve(async (req) => {
  if (req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) return new Response("forbidden", { status: 403 });
  const started = Date.now();
  const { data: rows } = await db.from("accounts")
    .select("id, email, owner_name, owner_alert_email, last_history_id, role, created_at, status, provider, imap_host, imap_port, password_secret, imap_last_uid, forward_unmatched")
    .in("status", ["active", "paused"]);
  // Gmail first: a slow mail server can only hold up the Hostinger mailboxes.
  const accounts = ((rows ?? []) as (Account & { created_at: string; status: string })[])
    .sort((a, b) => Number(a.provider !== "gmail") - Number(b.provider !== "gmail"));
  const { data: all } = await db.from("accounts").select("email, owner_alert_email");
  const { data: s } = await db.from("settings").select("key, value").in("key", ["approval_email_to", "ai_info_email"]);
  const ctx: Ctx = {
    team: new Set((all ?? []).map((a) => String(a.email).toLowerCase())),
    internal: new Set([...(all ?? []).map((a) => a.owner_alert_email), ...(s ?? []).map((r) => r.value)]
      .filter(Boolean).map((x) => String(x).toLowerCase())),
    today: new Date().toISOString().slice(0, 10),
    unmatchedAlerts: 0,
  };
  // Alerts are Gmail sends (sendAlert), so only Gmail sending accounts can send them.
  alertSenders = accounts.filter((a) => a.role === "sender" && a.provider === "gmail")
    .sort((a, b) => Number(a.status !== "active") - Number(b.status !== "active") || a.created_at.localeCompare(b.created_at));
  const report: Record<string, unknown> = {};
  let ok = true;

  for (const acc of accounts) {
    const results: string[] = [];
    let box: Mailbox | null = null;
    try {
      const mb = acc.provider === "gmail" ? await gmailBox(acc) : await imapBox(acc);
      box = mb;
      results.push(...mb.notes);
      // the retry list first, then what is new
      const { data: pending } = await db.from("inbox_pending").select("message_id, tries").eq("account_id", acc.id).lt("tries", MAX_TRIES);
      const tries = new Map((pending ?? []).map((p) => [p.message_id as string, p.tries as number]));
      const queue = [...new Set([...tries.keys(), ...mb.ids])];
      const leftover: string[] = [];
      for (const id of queue) {
        if (Date.now() - started > BUDGET_MS) {
          leftover.push(id);
          continue;
        }
        try {
          const m = await mb.read(id);
          results.push(`${id}: ${m ? await handle(mb.token, acc, m, ctx) : "deleted before it was read"}`);
          if (tries.has(id)) await db.from("inbox_pending").delete().eq("account_id", acc.id).eq("message_id", id);
        } catch (e) {
          ok = false;
          const n = (tries.get(id) ?? 0) + 1;
          results.push(`${id}: error (try ${n}) ${e}`);
          await db.from("events").insert({ account_id: acc.id, type: "error", detail: { where: "check-inbox", message_id: id, try: n, error: String(e).slice(0, 500) } });
          await db.from("inbox_pending").upsert({ account_id: acc.id, message_id: id, tries: n, last_error: String(e).slice(0, 300) });
          if (n >= MAX_TRIES) {
            try {
              await sendAlert(acc.owner_alert_email, `Could not read an email in ${acc.email}`,
                `An email in ${acc.email} failed ${MAX_TRIES} times, so I stopped trying. It may be a reply; please look at it:\n${mb.where(id)}\n\n${String(e).slice(0, 500)}`);
            } catch (_) { /* counted in the plan email's errors */ }
          }
        }
      }
      if (leftover.length) {
        await db.from("inbox_pending").upsert(leftover.map((id) => ({ account_id: acc.id, message_id: id, tries: tries.get(id) ?? 0 })));
        results.push(`${leftover.length} left for the next run (time limit)`);
      }
      await mb.save();
    } catch (e) {
      ok = false;
      results.push(`account error: ${e}`);
      await db.from("events").insert({ account_id: acc.id, type: "error", detail: { where: "check-inbox", error: String(e).slice(0, 500) } });
    } finally {
      await box?.close();
    }
    report[acc.email] = results;
  }

  await db.from("heartbeats").upsert({ worker: "check-inbox", last_seen_at: new Date().toISOString(), detail: { ok, ...report } });
  return Response.json({ ok, ...report });
});
