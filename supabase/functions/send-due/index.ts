// The sender (every minute, cron 'send-due'). Sends exactly what the owner approved, as written (plain text plus the
// same words in HTML, links as given). Nothing goes out twice: a row is claimed before it is sent; once Gmail has
// taken an email it is recorded at once (record_send); a send whose outcome is unclear (timeout, network) is never
// tried again blindly but checked against the account's Sent folder 15 minutes later. Every failure is emailed to
// The owner.
// 1. The outbox: single emails, each at its send_at.
//    - A replies_only account (the main Gmail) only sends inside an existing thread, to someone in that thread.
//    - Right before it goes out: the address is not unsubscribed, bounced or do-not-contact, the lead is not stopped,
//      and nothing came in from them or went out from the team since it was approved (events and the thread itself).
//      Otherwise it is held and the owner is told.
//    - More than 3 hours late (account not connected, a pause): it moves to the same local time the next day, at most
//      3 times; then it is held and the owner is told.
// 2. The approved daily plan (task 9.3): each plan item at its send_at, at most 45 minutes late. Email 1 starts the
//    thread; Emails 2+ answer in it. Right before each one: the plan's 24 hours are not over, the lead is still at the
//    step before and on this account, nothing came in since the plan was made (reply, bounce, out of office,
//    unsubscribe, team message), and the thread has nothing new from their side, no message from the team and no
//    bounce or out-of-office notice since our last email; the account sent nothing in the last gap_seconds[0].
//    A reply the inbox check missed for 30 minutes is recorded here, the lead stopped and the owner told.
// Admin only (x-admin-key). POST {"only": [<outbox id>, ...]} runs only those outbox items (tests); no plan items.
import { db } from "../_shared/db.ts";
import {
  accessTokenFor, getThread, gmail, ParsedMessage, rfcMessageIdOf, sendEmail, SendError, sendToOwner,
} from "../_shared/gmail.ts";
import { isAutomatic, TRACKER_FROM } from "../_shared/classify.ts";
import { buildMessage, imapAppendSent, smtpSend } from "../_shared/smtp.ts";

const LATE_MS = 3 * 3600e3;       // outbox: later than this moves to the next day
const MAX_MOVES = 3;
const PLAN_LATE_MS = 45 * 60e3;   // plan emails: later than this wait for the next plan
const STUCK_MS = 15 * 60e3;       // a row still 'sending' after this: the run stopped half way; check Gmail
const MISSED_MS = 30 * 60e3;      // the inbox check runs every 15 minutes; a message older than this was missed
const STOP_EVENTS = ["reply", "colleague_reply", "ooo", "bounce", "unsubscribe", "team_message", "team_reply"];

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const ago = (iso: string) => Date.now() - Date.parse(iso);
const after = (m: ParsedMessage, iso: string | null) => !iso || Date.parse(m.internalDate) > Date.parse(iso);
const utc = (iso: string) => `${String(iso).slice(0, 16).replace("T", " ")} UTC`;
const short = (id: string) => String(id).slice(0, 8);
const addrs = (v?: string) => (v ?? "").split(",").map((x) => (x.match(/<([^>]+)>/)?.[1] ?? x).trim().toLowerCase()).filter((x) => x.includes("@"));
const threadLink = (acc: string, thread: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(acc)}#all/${thread}`;

async function tell(subject: string, text: string) {
  try {
    await sendToOwner(subject, text);
  } catch (e) {
    console.error("could not tell the owner", e);
  }
}

// Every message the system itself sent to this lead (plan emails, outbox emails, AI replies). Any other message from
// our side in a lead's thread was written by a person on the team.
async function systemIds(leadId: string, leadGmailId: string | null) {
  const ids = new Set<string>(leadGmailId ? [leadGmailId] : []);
  const [p, o, a] = await Promise.all([
    db.from("plan_items").select("gmail_message_id").eq("lead_id", leadId).not("gmail_message_id", "is", null),
    db.from("outbox").select("gmail_message_id").eq("lead_id", leadId).not("gmail_message_id", "is", null),
    db.from("ai_drafts").select("sent_message_id").eq("lead_id", leadId).not("sent_message_id", "is", null),
  ]);
  for (const r of p.data ?? []) ids.add(r.gmail_message_id);
  for (const r of o.data ?? []) ids.add(r.gmail_message_id);
  for (const r of a.data ?? []) ids.add(r.sent_message_id);
  return ids;
}

// A message the inbox check should have recorded by now but did not: record it, stop the lead, tell the owner.
async function recordMissed(lead: Row, accountId: string, m: ParsedMessage, type: "reply" | "team_message") {
  if (ago(m.internalDate) < MISSED_MS) return;
  const { data: seen } = await db.from("events").select("id").eq("gmail_message_id", m.id).limit(1);
  if (seen?.length) return;
  await db.from("events").insert({
    lead_id: lead.id, account_id: accountId, type, thread_id: m.threadId, gmail_message_id: m.id,
    rfc_message_id: m.headers["message-id"] ?? null, occurred_at: m.internalDate,
    detail: { from: m.from, subject: m.subject, text: m.body.slice(0, 4000), found_by: "send-due" },
  });
  const update: Row = { status: "replied", status_reason: `${type === "reply" ? "replied" : "team replied"} ${m.internalDate.slice(0, 10)} (found by the sender)` };
  if (type === "reply" && !lead.first_reply_at) Object.assign(update, { first_reply_at: m.internalDate, replied_after_step: lead.current_step });
  await db.from("leads").update(update).eq("id", lead.id).in("status", ["queued", "active", "ooo"]);
  if (type === "reply") {
    await tell(`Reply: ${lead.email}`,
      `${m.from} wrote in the conversation with ${lead.email}. The inbox check had not picked it up, so the sender stopped the sequence (the next email was not sent).\n\nTheir message:\n${m.body.slice(0, 1500)}`);
  }
}

// Gmail's own record of what went out: a message to `to` with this subject, sent after `since`.
async function findSent(token: string, to: string, subject: string, since: string) {
  const subj = subject.replace(/^re:\s*/i, "").replace(/["\\]/g, " ").slice(0, 80);
  const list = await gmail(token, `/messages?q=${encodeURIComponent(`in:sent to:${to} subject:"${subj}" newer_than:3d`)}&maxResults=10`);
  for (const { id } of list.messages ?? []) {
    const m = await gmail(token, `/messages/${id}?format=metadata&metadataHeaders=Message-ID`);
    const at = new Date(Number(m.internalDate)).toISOString();
    if (Date.parse(at) >= Date.parse(since) - 120e3) {
      const rfc = m.payload?.headers?.find((h: { name: string }) => h.name.toLowerCase() === "message-id")?.value ?? null;
      return { id: id as string, threadId: m.threadId as string, at, rfc };
    }
  }
  return null;
}

// ---------------------------------------------------------------- the outbox
async function holdOutbox(o: Row, why: string, accEmail?: string) {
  const { data } = await db.from("outbox").update({ status: "held", hold_reason: why })
    .eq("id", o.id).in("status", ["scheduled", "sending"]).select("id");
  if (data?.length) {
    await tell(`Held: your email to ${o.to_address}`,
      `I did not send your email "${o.subject}" to ${o.to_address}: ${why}.${o.thread_id && accEmail ? `\n\n${threadLink(accEmail, o.thread_id)}` : ""}`);
  }
  return `held: ${why}`;
}

async function moveOutbox(o: Row, why: string, accEmail: string) {
  if ((o.moves ?? 0) >= MAX_MOVES) return await holdOutbox(o, `it could not go out ${MAX_MOVES} days running (${why})`, accEmail);
  let tz = "UTC";
  if (o.lead_id) {
    const { data: l } = await db.from("leads").select("time_zone").eq("id", o.lead_id).maybeSingle();
    tz = l?.time_zone ?? "UTC";
  }
  // the same local time, on the first day it is still ahead
  let next = String(o.send_at);
  for (let i = 0; i < 7 && Date.parse(next) < Date.now(); i++) {
    const { data, error } = await db.rpc("shift_local_days", { p_ts: next, p_tz: tz, p_days: 1 });
    if (error) throw new Error(`shift_local_days: ${error.message}`);
    next = String(data);
  }
  await db.from("outbox").update({ send_at: next, moves: (o.moves ?? 0) + 1, note: `moved a day: ${why}` })
    .eq("id", o.id).eq("status", "scheduled");
  return `moved to ${next} (${why})`;
}

async function outboxStop(o: Row): Promise<string | null> {
  const to = String(o.to_address).toLowerCase();
  const { data: sup } = await db.from("suppression").select("reason, value").in("value", [to, to.split("@")[1] ?? ""])
    .in("reason", ["unsubscribe", "bounce", "manual"]).limit(1);
  if (sup?.length) return `${sup[0].value} is on the do-not-contact list (${sup[0].reason})`;
  if (!o.lead_id) return null;
  const { data: lead } = await db.from("leads").select("status").eq("id", o.lead_id).maybeSingle();
  if (lead && ["stopped", "bounced"].includes(lead.status)) return `the lead is ${lead.status}`;
  const { data: h } = await db.from("ai_handles").select("state").eq("lead_id", o.lead_id).maybeSingle();
  if (h?.state === "off") return "this lead is marked do not contact";
  const { data: ev } = await db.from("events").select("type, occurred_at").eq("lead_id", o.lead_id)
    .in("type", ["reply", "colleague_reply", "team_message", "team_reply", "unsubscribe", "bounce"])
    .gt("occurred_at", o.created_at).order("occurred_at", { ascending: false }).limit(1);
  if (ev?.length) return `${ev[0].type.replace(/_/g, " ")} on ${utc(ev[0].occurred_at)}, after this email was approved`;
  return null;
}

async function markOutboxSent(o: Row, messageId: string, inReplyTo: string | null, references: string | null, at = new Date().toISOString()) {
  await db.from("outbox").update({ status: "sent", sent_at: at, gmail_message_id: messageId, error: null,
    in_reply_to: inReplyTo, references_ids: references }).eq("id", o.id).eq("status", "sending");
  if (o.lead_id) await db.from("ai_handles").update({ last_out_at: at }).eq("lead_id", o.lead_id);
}

async function sendOne(o: Row, ours: Set<string>) {
  const { data: acc } = await db.from("accounts")
    .select("id, email, owner_name, status, role, provider, smtp_host, smtp_port, imap_host, imap_port, password_secret").eq("id", o.account_id).single();
  if (!acc) return await holdOutbox(o, "its account no longer exists");
  const late = ago(o.send_at);
  if (acc.status !== "active") return late > LATE_MS ? await moveOutbox(o, `${acc.email} was ${acc.status}`, acc.email) : `waiting: ${acc.email} is ${acc.status}`;
  if (late > LATE_MS) return await moveOutbox(o, "more than 3 hours late", acc.email);
  if (acc.role === "replies_only" && !o.thread_id) return await holdOutbox(o, "the main Gmail only sends replies in an existing thread", acc.email);
  const stop = await outboxStop(o);
  if (stop) return await holdOutbox(o, stop, acc.email);

  const { data: claimed } = await db.from("outbox").update({ status: "sending", attempts: (o.attempts ?? 0) + 1, claimed_at: new Date().toISOString() })
    .eq("id", o.id).eq("status", "scheduled").select("id");
  if (!claimed?.length) return "already being sent";

  let inReplyTo = o.in_reply_to as string | null, references = o.references_ids as string | null;
  let sentId: string;
  try {
    if (acc.provider === "gmail") {
      const token = await accessTokenFor(acc.id);
      if (o.thread_id) {
        const msgs = await getThread(token, o.thread_id);
        const isOurs = (m: ParsedMessage) => m.labelIds.includes("SENT") || ours.has(m.from) || m.from.endsWith("@yourcompany.com");
        const real = msgs.filter((m) => !isAutomatic(m));
        const theirs = real.filter((m) => !isOurs(m) && after(m, o.created_at));
        if (theirs.length) {
          return await holdOutbox(o, `${theirs.at(-1)!.from} wrote on ${utc(theirs.at(-1)!.internalDate)}, after this email was approved; read their message and answer it instead`, acc.email);
        }
        const known = o.lead_id ? await systemIds(o.lead_id, null) : new Set<string>();
        const team = real.filter((m) => isOurs(m) && after(m, o.created_at) && !known.has(m.id));
        if (team.length) return await holdOutbox(o, `someone on the team wrote in this conversation on ${utc(team.at(-1)!.internalDate)}, after this email was approved`, acc.email);
        if (acc.role === "replies_only") {
          const people = new Set(real.flatMap((m) => [m.from, ...addrs(m.headers["to"]), ...addrs(m.headers["cc"])]));
          if (!people.has(String(o.to_address).toLowerCase())) return await holdOutbox(o, `${o.to_address} is not in this conversation`, acc.email);
        }
        if (!inReplyTo) {
          const last = real.at(-1);
          if (last) {
            inReplyTo = last.headers["message-id"] ?? null;
            references = [last.headers["references"], last.headers["message-id"]].filter(Boolean).join(" ") || null;
          }
        }
        if (acc.role === "replies_only" && !inReplyTo) return await holdOutbox(o, "there is no message in the thread to reply to", acc.email);
      }
      const sent = await sendEmail(token, {
        from: acc.email, fromName: acc.owner_name, to: o.to_address, cc: o.cc_addresses ?? [], subject: o.subject, body: o.body,
        threadId: o.thread_id ?? undefined, inReplyTo: inReplyTo ?? undefined, references: references ?? undefined,
      });
      sentId = sent.id;
    } else {
      const { raw, messageId } = buildMessage({ from: acc.email, fromName: acc.owner_name, to: o.to_address, cc: o.cc_addresses ?? [],
        subject: o.subject, body: o.body, inReplyTo: inReplyTo ?? undefined, references: references ?? undefined });
      await smtpSend(acc, [o.to_address, ...(o.cc_addresses ?? [])], raw);
      sentId = messageId;
      try { await imapAppendSent(acc, raw); } catch (_) { /* the email went out; only the Sent copy failed */ }
    }
  } catch (e) {
    if (e instanceof SendError && e.sent === "unknown") {
      await db.from("outbox").update({ error: `unclear whether it went out: ${String(e).slice(0, 300)}` }).eq("id", o.id).eq("status", "sending");
      return "unclear whether it went out; checked against the Sent folder in 15 minutes";
    }
    const failed = (o.attempts ?? 0) + 1 >= 3;
    await db.from("outbox").update({ status: failed ? "failed" : "scheduled", error: String(e).slice(0, 500) }).eq("id", o.id).eq("status", "sending");
    if (failed) await tell(`Could not send your email to ${o.to_address}`, `Three tries failed for "${o.subject}", so it was not sent.\n\n${String(e)}`);
    throw e;
  }
  await markOutboxSent(o, sentId, inReplyTo, references);
  return `sent to ${o.to_address}`;
}

// ---------------------------------------------------------------- the daily plan
async function sendPlanItem(it: Row, ours: Set<string>, lastSent: Map<string, number>, gapMinMs: number) {
  const plan = it.send_plans, lead = it.leads;
  const skip = async (why: string) => {
    await db.from("plan_items").update({ status: "skipped", skip_reason: why }).eq("id", it.id).in("status", ["planned", "sending"]);
    return `skipped: ${why}`;
  };
  if (Date.now() > Date.parse(plan.window_end)) return await skip("its plan's 24 hours were over; the lead comes back in the next plan");
  if (ago(it.send_at) > PLAN_LATE_MS) return await skip("more than 45 minutes late; the lead comes back in the next plan");
  if (lead.current_step !== it.step - 1) return await skip(`out of step: the lead is at Email ${lead.current_step}`);
  if (!["queued", "active"].includes(lead.status)) return await skip(`the lead is ${lead.status}`);
  if (lead.account_id && lead.account_id !== it.account_id) return await skip("the lead belongs to another account now");

  const { data: acc } = await db.from("accounts").select("id, email, owner_name, status, role, provider").eq("id", it.account_id).single();
  if (!acc || acc.status !== "active") return `waiting: ${acc?.email ?? "account"} is ${acc?.status ?? "missing"}`;
  if (acc.role !== "sender" || acc.provider !== "gmail") return await skip(`${acc.email} does not send plan emails`);
  const last = lastSent.get(acc.id);
  if (last && Date.now() - last < gapMinMs) return `waiting: ${acc.email} sent ${Math.round((Date.now() - last) / 1000)} s ago`;

  const { data: stop } = await db.from("events").select("type, occurred_at").eq("lead_id", lead.id)
    .in("type", STOP_EVENTS).gt("occurred_at", plan.built_at).limit(1);
  if (stop?.length) return await skip(`stopped: ${stop[0].type.replace(/_/g, " ")} after the plan was made`);

  const { data: claimed } = await db.from("plan_items").update({ status: "sending", attempts: (it.attempts ?? 0) + 1, claimed_at: new Date().toISOString() })
    .eq("id", it.id).eq("status", "planned").select("id");
  if (!claimed?.length) return "already being sent";

  let sent;
  let sentAt = new Date().toISOString();
  try {
    const token = await accessTokenFor(acc.id);
    let inReplyTo: string | undefined;
    if (it.step >= 2) {
      if (!lead.thread_id) return await skip("no thread from Email 1");
      const msgs = await getThread(token, lead.thread_id);
      const isOurs = (m: ParsedMessage) => m.labelIds.includes("SENT") || ours.has(m.from) || m.from.endsWith("@yourcompany.com");
      const theirs = msgs.filter((m) => !isOurs(m) && !isAutomatic(m) && after(m, lead.last_sent_at));
      if (theirs.length) {
        await recordMissed(lead, acc.id, theirs.at(-1)!, "reply");
        return await skip(`stopped: ${theirs.at(-1)!.from} wrote in the thread`);
      }
      const known = await systemIds(lead.id, lead.gmail_message_id);
      const team = msgs.filter((m) => isOurs(m) && !known.has(m.id));
      if (team.length) {
        await recordMissed(lead, acc.id, team.at(-1)!, "team_message");
        return await skip("stopped: someone on the team wrote in the thread");
      }
      const notice = msgs.filter((m) => isAutomatic(m) && !TRACKER_FROM.test(m.from) && after(m, lead.last_sent_at));
      if (notice.length) return await skip(`an automatic reply came in ("${notice.at(-1)!.subject.slice(0, 60)}"); the inbox check decides what it means`);
      inReplyTo = lead.rfc_message_id ?? undefined;
      if (!inReplyTo && lead.gmail_message_id) {
        inReplyTo = await rfcMessageIdOf(token, lead.gmail_message_id).catch(() => undefined);
        if (inReplyTo) await db.from("leads").update({ rfc_message_id: inReplyTo }).eq("id", lead.id);
      }
    }
    sentAt = new Date().toISOString();
    sent = await sendEmail(token, {
      from: acc.email, fromName: acc.owner_name, to: lead.email, subject: it.subject, body: it.body,
      threadId: it.step >= 2 ? lead.thread_id : undefined, inReplyTo,
    });
  } catch (e) {
    if (e instanceof SendError && e.sent === "unknown") {
      await db.from("plan_items").update({ skip_reason: `unclear whether it went out: ${String(e).slice(0, 250)}` }).eq("id", it.id).eq("status", "sending");
      return `unclear whether Email ${it.step} to ${lead.email} went out; checked against the Sent folder in 15 minutes`;
    }
    const failed = (it.attempts ?? 0) + 1 >= 3;
    await db.from("plan_items").update({ status: failed ? "failed" : "planned", skip_reason: String(e).slice(0, 300) }).eq("id", it.id).eq("status", "sending");
    if (failed) {
      await db.from("events").insert({ lead_id: lead.id, account_id: it.account_id, type: "error",
        detail: { where: "send-due", plan_item: it.id, step: it.step, error: String(e) } });
      await tell(`Not sent: Email ${it.step} to ${lead.email}`, `Three tries failed, so it was not sent. The lead comes back in the next plan.\n\n${String(e)}`);
    }
    throw e;
  }
  lastSent.set(acc.id, Date.now());
  // It went out: record it at once. If recording fails, the check of half-finished sends finds it in Gmail and records
  // it then; it is never sent again.
  const { error } = await db.rpc("record_send", { p_item: it.id, p_thread: sent.threadId, p_gmail_id: sent.id,
    p_rfc: sent.rfcMessageId ?? null, p_sent_at: sentAt });
  if (error) return `sent Email ${it.step} to ${lead.email}, recording it failed (${error.message}); the next check records it`;
  return `sent Email ${it.step} to ${lead.email} from ${acc.email}`;
}

async function sendPlan(ours: Set<string>, report: string[]) {
  const nowIso = new Date().toISOString();
  const { data: items, error } = await db.from("plan_items")
    .select("id, plan_id, lead_id, account_id, step, send_at, subject, body, attempts, send_plans!inner(status, window_end, built_at), leads!inner(id, email, status, account_id, current_step, thread_id, gmail_message_id, rfc_message_id, last_sent_at, first_reply_at, sequence, time_zone)")
    .eq("status", "planned").eq("send_plans.status", "approved").lte("send_at", nowIso).order("send_at").limit(30);
  if (error) throw new Error(`plan_items: ${error.message}`);
  if (!items?.length) return;
  const { data: s } = await db.from("settings").select("value").eq("key", "gap_seconds").single();
  const gapMinMs = Number(s?.value?.[0] ?? 240) * 1000;
  // what each account last sent (plan emails and approved single emails), so two sends on one account keep their gap
  const since = new Date(Date.now() - gapMinMs).toISOString();
  const [{ data: recent }, { data: outs }] = await Promise.all([
    db.from("events").select("account_id, occurred_at").eq("type", "sent").gte("occurred_at", since),
    db.from("outbox").select("account_id, sent_at").eq("status", "sent").gte("sent_at", since),
  ]);
  const lastSent = new Map<string, number>();
  for (const e of recent ?? []) lastSent.set(e.account_id, Math.max(lastSent.get(e.account_id) ?? 0, Date.parse(e.occurred_at)));
  for (const o of outs ?? []) lastSent.set(o.account_id, Math.max(lastSent.get(o.account_id) ?? 0, Date.parse(o.sent_at)));
  for (const it of items) {
    try {
      report.push(`plan ${short(it.id)}: ${await sendPlanItem(it, ours, lastSent, gapMinMs)}`);
    } catch (e) {
      report.push(`plan ${short(it.id)}: error ${e}`);
    }
  }
}

// ---------------------------------------------------------------- sends a run left half way
async function reconcile(report: string[]) {
  const cutoff = new Date(Date.now() - STUCK_MS).toISOString();
  const { data: items } = await db.from("plan_items")
    .select("id, account_id, step, subject, send_at, claimed_at, attempts, send_plans!inner(window_end), leads!inner(email)")
    .eq("status", "sending").lt("claimed_at", cutoff).limit(10);
  for (const it of (items ?? []) as Row[]) {
    try {
      const found = await findSent(await accessTokenFor(it.account_id), it.leads.email, it.subject, it.claimed_at);
      if (found) {
        const { error } = await db.rpc("record_send", { p_item: it.id, p_thread: found.threadId, p_gmail_id: found.id, p_rfc: found.rfc, p_sent_at: found.at });
        report.push(`check ${short(it.id)}: Email ${it.step} to ${it.leads.email} had gone out; ${error ? `recording failed: ${error.message}` : "recorded"}`);
        continue;
      }
      const retry = (it.attempts ?? 0) < 3 && Date.now() < Date.parse(it.send_plans.window_end) && ago(it.send_at) < PLAN_LATE_MS;
      await db.from("plan_items").update({ status: retry ? "planned" : "failed", skip_reason: "a run stopped half way; nothing had gone out" })
        .eq("id", it.id).eq("status", "sending");
      if (!retry) await tell(`Not sent: Email ${it.step} to ${it.leads.email}`, "A send stopped half way and nothing went out. The lead comes back in the next plan.");
      report.push(`check ${short(it.id)}: nothing had gone out; ${retry ? "tried again" : "not sent"}`);
    } catch (e) {
      report.push(`check ${short(it.id)}: error ${e}`);
    }
  }

  const { data: outs } = await db.from("outbox").select("*, accounts!inner(email, provider)").eq("status", "sending").lt("claimed_at", cutoff).limit(10);
  for (const o of (outs ?? []) as Row[]) {
    try {
      if (o.accounts.provider !== "gmail") {
        await db.from("outbox").update({ status: "failed", error: "a send stopped half way; not tried again" }).eq("id", o.id).eq("status", "sending");
        await tell(`Check: your email to ${o.to_address}`,
          `A send from ${o.accounts.email} stopped half way, so I cannot tell whether "${o.subject}" went out. Please look in that mailbox's Sent folder; I will not send it again.`);
        continue;
      }
      const found = await findSent(await accessTokenFor(o.account_id), o.to_address, o.subject, o.claimed_at);
      if (found) {
        await markOutboxSent(o, found.id, o.in_reply_to, o.references_ids, found.at);
        report.push(`check ${short(o.id)}: had gone out to ${o.to_address}; recorded`);
      } else {
        const retry = (o.attempts ?? 0) < 3;
        await db.from("outbox").update({ status: retry ? "scheduled" : "failed", error: "a run stopped half way; nothing had gone out" })
          .eq("id", o.id).eq("status", "sending");
        if (!retry) await tell(`Could not send your email to ${o.to_address}`, `"${o.subject}" was not sent: the sends kept stopping half way.`);
        report.push(`check ${short(o.id)}: nothing had gone out; ${retry ? "tried again" : "not sent"}`);
      }
    } catch (e) {
      report.push(`check ${short(o.id)}: error ${e}`);
    }
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) {
    return new Response("forbidden", { status: 403 });
  }
  const opts = await req.json().catch(() => ({}));
  const only = Array.isArray(opts.only) ? (opts.only as string[]) : null;
  const report: string[] = [];
  const { data: accounts } = await db.from("accounts").select("email");
  const ours = new Set((accounts ?? []).map((a) => String(a.email).toLowerCase()));

  try {
    await reconcile(report);
  } catch (e) {
    report.push(`check: error ${e}`);
  }
  try {
    let q = db.from("outbox").select("*").eq("status", "scheduled").lte("send_at", new Date().toISOString()).order("send_at").limit(20);
    if (only) q = q.in("id", only.length ? only : ["00000000-0000-0000-0000-000000000000"]);
    const { data: due, error } = await q;
    if (error) throw new Error(`outbox: ${error.message}`);
    for (const o of due ?? []) {
      try {
        report.push(`${short(o.id)}: ${await sendOne(o, ours)}`);
      } catch (e) {
        report.push(`${short(o.id)}: error ${e}`);
      }
    }
  } catch (e) {
    report.push(`outbox: error ${e}`);
  }
  if (!only) {
    try {
      await sendPlan(ours, report);
    } catch (e) {
      report.push(`plan: error ${e}`);
    }
  }
  const ok = !report.some((r) => r.includes("error"));
  await db.from("heartbeats").upsert({ worker: "send-due", last_seen_at: new Date().toISOString(),
    detail: report.length ? { ok, report } : { ok, idle: true } });
  return Response.json({ ok, report });
});
