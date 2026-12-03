// AI replies (CLAUDE.md rule 13). For conversations in AI Handles the AI writes the next email, emails it to the owner
// for approval from the handle's own inbox, and sends it to the lead only after he answers "send" in that thread.
// A change request gets a new version in the same thread. Prices and anything new are asked of the expert first.
// Safety (test pass, 20 Oct):
//   - A version is stored as the one to send only once its approval email went out, and "send" counts only as an
//     answer to the latest approval email, read by rule (never by the model). An auto-reply from his inbox is ignored.
//   - A send is claimed first, so two runs can never both send it; an unclear send is never repeated.
//   - Nothing is drafted or sent for a stopped, bounced, unsubscribed or do-not-contact lead, while an approved outbox
//     email is waiting for them, or once anything new happened (their reply, a team message, a bounce) since the draft.
//   - Every failure is told to the owner in the draft's own approval thread. Open drafts expire after 7 days.
//   - Conversations in the main Gmail wait until the setting ai_main_gmail is true (The owner's decision, CLAUDE.md §10).
//   - At most 5 new drafts per run.
// Admin only (x-admin-key).
//   POST {"preview": true, "handles": [<handle id>, ...], "kind"?: "reply" | "nudge"}
//        writes drafts and returns them here; nothing is emailed or stored.
//   POST {"run": true}: one full cycle. Does nothing unless the setting ai_replies_enabled is true.
//   POST {"run": true, "only_handles": [...], "nudge"?: true}: a cycle for these handles only (for tests), even while
//        disabled; "nudge" lets it draft a nudge for them.
import { db } from "../_shared/db.ts";
import { accessTokenFor, getThread, ParsedMessage, sendEmail, SendError } from "../_shared/gmail.ts";
import { isAutomatic } from "../_shared/classify.ts";
import { checkDraft, draftEmail, DraftInput, DraftOutput, Knowledge, loadKnowledge, readApproval, renderThread } from "../_shared/ai.ts";

const MAIN_GMAIL = "main@example.com";
const OPEN = ["asked_expert", "awaiting_approval", "sending"];
const BUSY = [...OPEN, "drafting"];
const EXPIRE_DAYS = 7;
const NEW_DRAFTS_PER_RUN = 5;

interface Account { id: string; email: string; owner_name: string; signature_name: string | null; provider: string; status: string; role: string }
interface Lead { id: string; email: string; first_name: string | null; full_name: string | null; company: string; brand: string | null;
  model_token: string | null; country: string | null; stage: string; status: string; domain: string }
interface Handle { id: string; lead_id: string; account_id: string | null; inbox: string; thread_id: string | null; state: string;
  note: string | null; leads: Lead }
// deno-lint-ignore no-explicit-any
type Draft = Record<string, any>;

const LEAD_FIELDS = "id, email, domain, first_name, full_name, company, brand, model_token, country, stage, status";
const today = () => new Date().toISOString().slice(0, 10);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const plainHtml = (text: string) => `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;white-space:pre-wrap">${esc(text)}</div>`;
const quote = (text: string, max = 1200) => (text.length > max ? text.slice(0, max) + " …" : text).split("\n").map((l) => `> ${l}`).join("\n");
const addrs = (v?: string) => (v ?? "").split(",").map((x) => (x.match(/<([^>]+)>/)?.[1] ?? x).trim().toLowerCase()).filter((x) => x.includes("@"));

async function settings() {
  const { data } = await db.from("settings").select("key, value").in("key",
    ["ai_replies_enabled", "approval_email_to", "ai_info_email", "ai_nudges_per_day", "ai_nudge_after_days", "ai_nudge_gap_days", "ai_main_gmail"]);
  const s = Object.fromEntries((data ?? []).map((r) => [r.key, r.value]));
  return {
    enabled: s.ai_replies_enabled === true, mainGmail: s.ai_main_gmail === true,
    approver: String(s.approval_email_to).toLowerCase(), expert: String(s.ai_info_email).toLowerCase(),
    nudgesPerDay: Number(s.ai_nudges_per_day ?? 0), nudgeAfterDays: Number(s.ai_nudge_after_days ?? 7), nudgeGapDays: Number(s.ai_nudge_gap_days ?? 14),
  };
}
type Settings = Awaited<ReturnType<typeof settings>>;

// Mail from the owner or the expert counts only from that exact address and when Google itself confirms it (its own
// Authentication-Results header, the first one: parseMessage keeps the first copy of a header).
function verifiedFrom(m: ParsedMessage, addr: string): boolean {
  if (m.from !== addr) return false;
  const ar = m.headers["authentication-results"] ?? "";
  if (!/^\s*mx\.google\.com\s*;/i.test(ar)) return false;
  const domain = addr.split("@")[1].replace(/\./g, "\\.");
  return new RegExp(`dkim=pass[^;]*header\\.(i|d)=@?${domain}(?![\\w.-])`, "i").test(ar)
    || new RegExp(`dmarc=pass[^;]*header\\.from=${domain}(?![\\w.-])`, "i").test(ar);
}

class Ctx {
  tokens = new Map<string, string>();
  knowledge: Knowledge | null = null;
  ours = new Set<string>([MAIN_GMAIL]);
  accounts = new Map<string, Account>();
  constructor(public s: Settings, public report: unknown[]) {}
  async init() {
    const { data } = await db.from("accounts").select("id, email, owner_name, signature_name, provider, status, role");
    for (const a of (data ?? []) as Account[]) {
      this.accounts.set(a.id, a);
      this.ours.add(String(a.email).toLowerCase());
    }
    // The owner and the expert are our side too (never the lead, never copied in), except in a test lead's own thread.
    this.ours.add(this.s.approver);
    this.ours.add(this.s.expert);
  }
  oursFor = (h: Handle) => (m: ParsedMessage) =>
    m.from !== String(h.leads.email).toLowerCase() &&
    (m.labelIds.includes("SENT") || this.ours.has(m.from) || m.from.endsWith("@yourcompany.com"));
  isOurAddr = (a: string) => this.ours.has(a) || a.endsWith("@yourcompany.com");
  async token(accountId: string) {
    if (!this.tokens.has(accountId)) this.tokens.set(accountId, await accessTokenFor(accountId));
    return this.tokens.get(accountId)!;
  }
  async kb() {
    this.knowledge ??= await loadKnowledge();
    return this.knowledge;
  }
}

async function loadHandle(id: string): Promise<Handle | null> {
  const { data } = await db.from("ai_handles")
    .select(`id, lead_id, account_id, inbox, thread_id, state, note, leads!inner(${LEAD_FIELDS})`)
    .eq("id", id).maybeSingle();
  return data as unknown as Handle | null;
}

// The lead thread, split into their side and ours.
async function readLeadThread(c: Ctx, h: Handle) {
  const msgs = await getThread(await c.token(h.account_id!), h.thread_id!);
  const ours = c.oursFor(h);
  const real = msgs.filter((m) => !isAutomatic(m));
  const theirs = real.filter((m) => !ours(m));
  const mine = real.filter((m) => ours(m));
  return { msgs, theirs, mine, lastIn: theirs.at(-1) ?? null, lastOut: mine.at(-1) ?? null, last: real.at(-1) ?? null };
}

function leadName(h: Handle) {
  return h.leads.full_name ?? h.leads.first_name ?? h.leads.email;
}

// Why nothing may go to this lead now, or null. Checked before drafting and again right before sending.
async function leadStop(h: Handle): Promise<string | null> {
  if (h.state === "off") return "this lead is marked do not contact";
  if (["stopped", "bounced"].includes(h.leads.status)) return `the lead is ${h.leads.status}`;
  const { data: sup } = await db.from("suppression").select("value, reason")
    .in("value", [String(h.leads.email).toLowerCase(), String(h.leads.domain).toLowerCase()])
    .in("reason", ["unsubscribe", "bounce", "manual"]).limit(1);
  if (sup?.length) return `${sup[0].value} is on the do-not-contact list (${sup[0].reason})`;
  const { data: out } = await db.from("outbox").select("id").eq("lead_id", h.lead_id).in("status", ["scheduled", "sending"]).limit(1);
  if (out?.length) return "an email the owner approved is already waiting to go to them";
  return null;
}

// Who the reply goes to: whoever wrote their side's latest message, plus everyone else on it, minus us.
function recipients(c: Ctx, lastIn: ParsedMessage) {
  const to = addrs(lastIn.headers["reply-to"] ?? lastIn.headers["from"])[0] ?? lastIn.from;
  const cc = [...new Set([...addrs(lastIn.headers["to"]), ...addrs(lastIn.headers["cc"])])]
    .filter((a) => a !== to && !c.isOurAddr(a)).slice(0, 5);
  return { to, cc };
}

async function compose(c: Ctx, h: Handle, kind: "reply" | "nudge", thread: { msgs: ParsedMessage[] }, extra: Partial<DraftInput> = {}) {
  const acc = c.accounts.get(h.account_id!)!;
  const k = await c.kb();
  const input: DraftInput = {
    kind, today: today(), senderName: acc.owner_name, signOff: acc.signature_name ?? acc.owner_name, inbox: acc.email,
    lead: { name: leadName(h), company: h.leads.company, brand: h.leads.brand, model: h.leads.model_token, country: h.leads.country, stage: h.leads.stage },
    note: h.note, thread: renderThread(thread.msgs, c.oursFor(h), (m) => isAutomatic(m)), ...extra,
  };
  const out = await draftEmail(k, input);
  const known = `${k.corpus}\n${thread.msgs.map((m) => m.rawBody).join("\n")}\n${extra.answer ?? ""}`;
  const checked = out.action === "reply" ? checkDraft(out.reply_body, known, input.signOff) : { body: out.reply_body, flags: [] };
  return { out, body: checked.body, flags: checked.flags };
}

// ---------------------------------------------------------------- emails to the owner and the expert
const code = (d: Draft) => String(d.id).slice(0, 6);
const approvalSubject = (d: Draft, h: Handle) =>
  `Approve ${d.kind === "nudge" ? "follow up" : "reply"} to ${leadName(h)}, ${h.leads.company} [${code(d)}]`;

// The draft goes to the owner first; only once that email went out is this version stored as the one "send" sends.
async function sendToApprover(c: Ctx, d: Draft, h: Handle, lastIn: ParsedMessage | null, threadUrl: string | null, persist: Draft) {
  const acc = c.accounts.get(d.account_id)!;
  const what = d.kind === "nudge" ? "follow up" : "reply";
  const elsewhere = String(d.to_address).toLowerCase() !== String(h.leads.email).toLowerCase();
  const lines = [
    d.kind === "reply" && lastIn
      ? `${leadName(h)} (${h.leads.company}) wrote to ${acc.owner_name} on ${lastIn.internalDate.slice(0, 10)}:\n\n${quote(lastIn.body)}`
      : `${leadName(h)} (${h.leads.company}) has not answered ${acc.owner_name}'s last email.`,
    `Here is the ${what} I would send from ${acc.email}, in the same conversation.\nTo: ${d.to_address}${d.cc_addresses?.length ? `\nCopy: ${d.cc_addresses.join(", ")}` : ""}` +
      (elsewhere ? `\nNote: this goes to ${d.to_address}, not to ${h.leads.email}, because that is where their last email asked replies to go.` : ""),
    `==================== ${what.toUpperCase()} ====================\n${d.body}\n${"=".repeat(46)}`,
    `Why: ${d.reason}`,
    d.answer ? `The expert said: ${d.answer}` : "",
    d.flags?.length ? `Please check: ${d.flags.join("; ")}.` : "",
    `To send it exactly as written, reply "send" to this email.\nTo change it, reply with what to change, for example "shorter" or "add the Loom".\nTo drop it, reply "don't send".`,
    threadUrl ? `The conversation: ${threadUrl}` : "",
    `Version ${d.version}. Reference ${code(d)}.`,
  ].filter(Boolean);
  const first = !d.approval_thread_id;
  const sent = await sendEmail(await c.token(d.account_id), {
    from: acc.email, fromName: "Outreach AI", to: c.s.approver, subject: first ? approvalSubject(d, h) : `Re: ${approvalSubject(d, h)}`,
    body: lines.join("\n\n"), html: plainHtml(lines.join("\n\n")),
    threadId: d.approval_thread_id ?? undefined, inReplyTo: d.approval_last_rfc ?? undefined,
  });
  await db.from("ai_drafts").update({
    ...persist, status: "awaiting_approval", approval_thread_id: sent.threadId, approval_last_rfc: sent.rfcMessageId ?? null,
    approval_sent_at: new Date().toISOString(),
  }).eq("id", d.id);
}

async function askExpert(c: Ctx, d: Draft, h: Handle, lastIn: ParsedMessage | null, summary: string, persist: Draft) {
  const acc = c.accounts.get(d.account_id)!;
  const text = [
    lastIn ? `${leadName(h)} (${h.leads.company}) wrote to ${acc.owner_name}:\n\n${quote(lastIn.body)}` : `About ${leadName(h)} (${h.leads.company}).`,
    summary ? `Where it stands: ${summary}` : "",
    `To answer, I need: ${d.question}`,
    `Reply to this email with the answer. I will write the reply and send it to the owner to approve before anything goes out.`,
    `Reference ${code(d)}.`,
  ].filter(Boolean).join("\n\n");
  const subject = `Question for a reply to ${leadName(h)}, ${h.leads.company} [${code(d)}]`;
  const sent = await sendEmail(await c.token(d.account_id), {
    from: acc.email, fromName: "Outreach AI", to: c.s.expert, subject: d.info_thread_id ? `Re: ${subject}` : subject, body: text, html: plainHtml(text),
    threadId: d.info_thread_id ?? undefined, inReplyTo: d.info_last_rfc ?? undefined,
  });
  await db.from("ai_drafts").update({ ...persist, status: "asked_expert", info_thread_id: sent.threadId, info_last_rfc: sent.rfcMessageId ?? null }).eq("id", d.id);
}

// A note to the owner, in the draft's approval thread when there is one (same subject, so Gmail keeps it together).
async function tellApprover(c: Ctx, d: Draft, h: Handle, headline: string, text: string) {
  try {
    const acc = c.accounts.get(d.account_id)!;
    const subject = d.approval_thread_id ? `Re: ${approvalSubject(d, h)}` : `${headline} ${leadName(h)}, ${h.leads.company} [${code(d)}]`;
    const body = `${headline}\n\n${text}`;
    const sent = await sendEmail(await c.token(d.account_id), {
      from: acc.email, fromName: "Outreach AI", to: c.s.approver, subject, body, html: plainHtml(body),
      threadId: d.approval_thread_id ?? undefined, inReplyTo: d.approval_last_rfc ?? undefined,
    });
    if (!d.approval_thread_id) await db.from("ai_drafts").update({ approval_thread_id: sent.threadId, approval_last_rfc: sent.rfcMessageId ?? null }).eq("id", d.id);
  } catch (e) {
    console.error("could not tell the owner", e);
  }
}

const threadUrl = (h: Handle) => (h.thread_id ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(h.inbox)}#all/${h.thread_id}` : null);

// ---------------------------------------------------------------- new work
async function newDraft(c: Ctx, h: Handle, kind: "reply" | "nudge") {
  const stop = await leadStop(h);
  if (stop) return { handle: h.id, skipped: stop };
  const t = await readLeadThread(c, h);
  if (!t.lastIn) return { handle: h.id, skipped: "nobody from their side has written in this thread" };
  const basedOn = kind === "reply" ? t.lastIn.id : `nudge:${today()}`;
  const replyTo = kind === "reply" ? t.lastIn : (t.last ?? t.lastIn);
  const { to, cc } = recipients(c, t.lastIn);
  const subj = t.msgs[0]?.subject ?? "";
  const { data: row, error } = await db.from("ai_drafts").insert({
    handle_id: h.id, lead_id: h.lead_id, account_id: h.account_id, kind, based_on: basedOn, status: "drafting",
    subject: /^re:/i.test(subj) ? subj : `Re: ${subj}`, to_address: to, cc_addresses: cc,
    in_reply_to: replyTo.headers["message-id"] ?? null,
    references_ids: [replyTo.headers["references"], replyTo.headers["message-id"]].filter(Boolean).join(" ") || null,
  }).select().single();
  if (error?.code === "23505") return { handle: h.id, skipped: "already drafted" };
  if (error) throw new Error(`ai_drafts: ${error.message}`);
  try {
    const { out, body, flags } = await compose(c, h, kind, t);
    return await applyOutcome(c, row, h, out, body, flags, t.lastIn);
  } catch (e) {
    await db.from("ai_drafts").update({ status: "failed", error: String(e) }).eq("id", row.id);
    await tellApprover(c, row, h, "Could not draft a reply for",
      `I could not write a draft (${String(e).slice(0, 300)}), so I will not try this message again. Please answer ${leadName(h)} yourself.\n\n${threadUrl(h) ?? ""}`);
    throw e;
  }
}

// keep: fields of a new version (version, instructions, history, handled answers, the expert's answer) that are stored
// together with the email that shows it, never before.
async function applyOutcome(c: Ctx, d: Draft, h: Handle, out: DraftOutput, body: string, flags: string[], lastIn: ParsedMessage | null, keep: Draft = {}) {
  const base: Draft = { reason: out.reason, summary: out.summary, error: null, ...keep };
  if (out.action === "reply") {
    await sendToApprover(c, { ...d, ...base, body, flags }, h, lastIn, threadUrl(h), { ...base, body, flags });
    return { handle: h.id, company: h.leads.company, action: "sent to the owner for approval", version: base.version ?? d.version, flags };
  }
  if (out.action === "ask_expert") {
    await askExpert(c, { ...d, ...base, question: out.question_for_expert }, h, lastIn, out.summary, { ...base, question: out.question_for_expert });
    return { handle: h.id, company: h.leads.company, action: "asked the expert", question: out.question_for_expert };
  }
  if (out.action === "human") {
    await db.from("ai_drafts").update({ ...base, status: "needs_human" }).eq("id", d.id);
    await tellApprover(c, d, h, "A person should handle",
      `${leadName(h)} (${h.leads.company}) needs a person, not the AI.\n\nWhy: ${out.reason}\n\n${lastIn ? quote(lastIn.body) : ""}\n\n${threadUrl(h) ?? ""}`);
    return { handle: h.id, company: h.leads.company, action: "told the owner a person should handle it", reason: out.reason };
  }
  await db.from("ai_drafts").update({ ...base, status: "no_reply" }).eq("id", d.id);
  if (keep.version) await tellApprover(c, d, h, "No email after your change:", `After your change I think no email should go now: ${out.reason}`);
  return { handle: h.id, company: h.leads.company, action: "no email needed now", reason: out.reason };
}

// ---------------------------------------------------------------- answers from the owner and the expert
async function newMessagesIn(c: Ctx, d: Draft, threadId: string, from: string, since: string | null) {
  const msgs = await getThread(await c.token(d.account_id), threadId);
  return msgs.filter((m) => m.from === from && !m.labelIds.includes("SENT") && !(d.handled_ids ?? []).includes(m.id)
    && (!since || Date.parse(m.internalDate) > Date.parse(since)));
}

async function checkApproval(c: Ctx, d: Draft) {
  const h = await loadHandle(d.handle_id);
  if (!h) return { draft: d.id, error: "handle missing" };
  const all = await newMessagesIn(c, d, d.approval_thread_id, c.s.approver, d.approval_sent_at);
  if (!all.length) return null;
  const handled = [...(d.handled_ids ?? []), ...all.map((m) => m.id)];
  const fresh = all.filter((m) => !isAutomatic(m));   // an out-of-office from his inbox is not an answer
  if (!fresh.length) {
    await db.from("ai_drafts").update({ handled_ids: handled }).eq("id", d.id);
    return null;
  }
  if (fresh.some((m) => !verifiedFrom(m, c.s.approver))) {
    await db.from("ai_drafts").update({ handled_ids: handled, error: "an answer could not be confirmed as the owner's own" }).eq("id", d.id);
    await tellApprover(c, d, h, "Could not confirm your answer:",
      `I got an answer about this draft but could not confirm it came from ${c.s.approver}, so I did nothing. Please answer again from that address.`);
    return { draft: d.id, action: "answer not confirmed, nothing sent" };
  }
  // Only an answer to the latest version counts: "send" written under version 1 never sends version 2.
  const toLatest = fresh.filter((m) => !d.approval_last_rfc ||
    `${m.headers["in-reply-to"] ?? ""} ${m.headers["references"] ?? ""}`.includes(d.approval_last_rfc));
  if (!toLatest.length) {
    await db.from("ai_drafts").update({ handled_ids: handled }).eq("id", d.id);
    await tellApprover(c, d, h, "That answer was to an older version:",
      `Your answer was to an earlier version of this draft, so I did nothing. The current one is version ${d.version}: please answer that email.`);
    return { draft: d.id, action: "answer to an older version, nothing done" };
  }
  const text = toLatest.map((m) => m.body.trim()).filter(Boolean).join("\n\n");
  const decision = await readApproval(text);
  if (decision.decision === "unclear") {
    await db.from("ai_drafts").update({ handled_ids: handled }).eq("id", d.id);
    await tellApprover(c, d, h, "Not sure what you meant:",
      `I could not tell whether to send it. Reply "send" to send version ${d.version} exactly as written, "don't send" to drop it, or tell me what to change.`);
    return { draft: d.id, action: "answer unclear, asked again" };
  }
  if (decision.decision === "cancel") {
    await db.from("ai_drafts").update({ status: "cancelled", handled_ids: handled }).eq("id", d.id);
    return { draft: d.id, company: h.leads.company, action: "cancelled by the owner" };
  }
  if (decision.decision === "send") {
    const { data: claimed } = await db.from("ai_drafts").update({ status: "sending", handled_ids: handled })
      .eq("id", d.id).eq("status", "awaiting_approval").select("id");
    if (!claimed?.length) return null;   // another run took it
    return await sendApproved(c, { ...d, status: "sending", handled_ids: handled }, h);
  }
  // A change: write the next version and show it again. If that fails, a person takes over (his request is not lost).
  try {
    const t = await readLeadThread(c, h);
    const instructions = [...(d.instructions ?? []), decision.instructions || text];
    const { out, body, flags } = await compose(c, h, d.kind, t, { previous: d.body, instructions, question: d.question, answer: d.answer });
    const history = [...(d.history ?? []), { version: d.version, body: d.body, at: new Date().toISOString() }];
    const version = d.version + 1;
    return await applyOutcome(c, { ...d, version }, h, out, body, flags, t.lastIn, { version, instructions, history, handled_ids: handled });
  } catch (e) {
    await db.from("ai_drafts").update({ status: "needs_human", handled_ids: handled, error: String(e) }).eq("id", d.id);
    await tellApprover(c, d, h, "Could not apply your change:",
      `I could not write the new version (${String(e).slice(0, 300)}). Please answer ${leadName(h)} yourself.\n\n${threadUrl(h) ?? ""}`);
    return { draft: d.id, error: String(e) };
  }
}

async function checkExpert(c: Ctx, d: Draft) {
  const h = await loadHandle(d.handle_id);
  if (!h) return { draft: d.id, error: "handle missing" };
  const all = await newMessagesIn(c, d, d.info_thread_id, c.s.expert, null);
  const fresh = all.filter((m) => !isAutomatic(m));
  if (!fresh.length) return null;
  const handled = [...(d.handled_ids ?? []), ...all.map((m) => m.id)];
  if (fresh.some((m) => !verifiedFrom(m, c.s.expert))) {
    await db.from("ai_drafts").update({ handled_ids: handled, error: "an answer could not be confirmed as the expert's own" }).eq("id", d.id);
    return { draft: d.id, action: "The expert's answer not confirmed, nothing done" };
  }
  const answer = [d.answer, ...fresh.map((m) => m.body.trim())].filter(Boolean).join("\n\n");
  try {
    const t = await readLeadThread(c, h);
    const { out, body, flags } = await compose(c, h, d.kind, t, { question: d.question, answer });
    return await applyOutcome(c, { ...d, answer }, h, out, body, flags, t.lastIn, { answer, handled_ids: handled });
  } catch (e) {
    await db.from("ai_drafts").update({ status: "needs_human", answer, handled_ids: handled, error: String(e) }).eq("id", d.id);
    await tellApprover(c, d, h, "Could not use the expert's answer:",
      `The expert answered, but I could not write the reply (${String(e).slice(0, 300)}). Please answer ${leadName(h)} yourself.\n\nThe expert said: ${answer}`);
    return { draft: d.id, error: String(e) };
  }
}

// Send exactly the approved text, in the lead's thread, unless something changed since it was written.
async function sendApproved(c: Ctx, d: Draft, h: Handle) {
  const t = await readLeadThread(c, h);
  const after = (iso: string) => Date.parse(iso) > Date.parse(d.created_at);
  // A retry after a run stopped half way: if our email is already in the thread, it went out.
  const already = t.mine.find((m) => after(m.internalDate) && m.body.trim().startsWith(String(d.body).trim().slice(0, 80)));
  if (already) {
    await db.from("ai_drafts").update({ status: "sent", sent_message_id: already.id, sent_at: already.internalDate, error: null }).eq("id", d.id);
    return { draft: d.id, company: h.leads.company, action: "had already gone out" };
  }
  const theyWroteAgain = d.kind === "reply" ? !!t.lastIn && t.lastIn.id !== d.based_on : !!t.lastIn && after(t.lastIn.internalDate);
  const weWroteSince = !!t.lastOut && after(t.lastOut.internalDate);
  const { data: ev } = await db.from("events").select("type").eq("lead_id", h.lead_id)
    .in("type", ["reply", "colleague_reply", "team_message", "team_reply", "unsubscribe", "bounce"]).gt("occurred_at", d.created_at).limit(1);
  const stop = await leadStop(h);
  const why = stop ?? (theyWroteAgain ? "they wrote again, so I will draft a new reply"
    : weWroteSince ? "someone on the team already replied in the thread"
    : ev?.length ? `there was a ${ev[0].type.replace(/_/g, " ")} since this was written` : null);
  if (why) {
    await db.from("ai_drafts").update({ status: "superseded", error: why }).eq("id", d.id);
    await tellApprover(c, d, h, "Not sent:", `I did not send this one: ${why}.`);
    return { draft: d.id, company: h.leads.company, action: "not sent", why };
  }
  const acc = c.accounts.get(d.account_id)!;
  try {
    const sent = await sendEmail(await c.token(d.account_id), {
      from: acc.email, fromName: acc.owner_name, to: d.to_address, cc: d.cc_addresses ?? [], subject: d.subject, body: d.body,
      threadId: h.thread_id!, inReplyTo: d.in_reply_to ?? undefined, references: d.references_ids ?? undefined,
    });
    const now = new Date().toISOString();
    await db.from("ai_drafts").update({ status: "sent", sent_message_id: sent.id, sent_at: now, error: null }).eq("id", d.id);
    await db.from("ai_handles").update({ last_out_at: now }).eq("id", h.id);
    await tellApprover(c, d, h, "Sent:", `Sent to ${d.to_address}${d.cc_addresses?.length ? ` (copying ${d.cc_addresses.join(", ")})` : ""} from ${acc.email}.\n\n${threadUrl(h) ?? ""}`);
    return { draft: d.id, company: h.leads.company, action: "sent to the lead" };
  } catch (e) {
    if (e instanceof SendError && e.sent === "unknown") {
      // It may have gone out: never sent again by itself. The next run looks for it in the thread.
      await db.from("ai_drafts").update({ error: `unclear whether it went out: ${String(e).slice(0, 300)}` }).eq("id", d.id);
      return { draft: d.id, company: h.leads.company, error: "unclear whether it went out; checked on the next run" };
    }
    await db.from("ai_drafts").update({ status: "failed", error: String(e) }).eq("id", d.id);
    await tellApprover(c, d, h, "Could not send:", `Sending failed, so nothing went to ${d.to_address}: ${String(e).slice(0, 300)}. Please send it yourself.`);
    return { draft: d.id, company: h.leads.company, error: String(e) };
  }
}

// ---------------------------------------------------------------- the cycle
async function cycle(c: Ctx, only: string[] | null, allowNudge: boolean) {
  // 0. Old business: drafts stuck half way count as failed; drafts nobody answered for 7 days expire, so an answer
  //    weeks later never sends an old reply.
  await db.from("ai_drafts").update({ status: "failed", error: "stopped while drafting" })
    .eq("status", "drafting").lt("updated_at", new Date(Date.now() - 30 * 60e3).toISOString());
  await db.from("ai_drafts").update({ status: "superseded", error: `no answer for ${EXPIRE_DAYS} days` })
    .in("status", ["asked_expert", "awaiting_approval"]).lt("updated_at", new Date(Date.now() - EXPIRE_DAYS * 864e5).toISOString());

  // 1. Answers to work already in progress. A send left half way is looked at again only after 10 minutes.
  const { data: open } = await db.from("ai_drafts").select("*").in("status", OPEN);
  for (const d of (open ?? []) as Draft[]) {
    if (only && !only.includes(d.handle_id)) continue;
    if (d.status === "sending" && Date.parse(d.updated_at) > Date.now() - 10 * 60e3) continue;
    try {
      const r = d.status === "awaiting_approval" ? await checkApproval(c, d)
        : d.status === "asked_expert" ? await checkExpert(c, d)
        : await sendApproved(c, d, (await loadHandle(d.handle_id))!);
      if (r) c.report.push(r);
    } catch (e) {
      c.report.push({ draft: d.id, error: String(e) });
    }
  }

  // 2. New messages from leads, in the inboxes the system reads.
  const { data: handles } = await db.from("ai_handles")
    .select(`id, lead_id, account_id, inbox, thread_id, state, note, leads!inner(${LEAD_FIELDS}, added_by)`)
    .not("account_id", "is", null).not("thread_id", "is", null).neq("state", "off");
  const busy = new Set(((await db.from("ai_drafts").select("handle_id").in("status", BUSY)).data ?? []).map((r) => r.handle_id));
  const quiet: { h: Handle; lastOut: string }[] = [];
  let room = NEW_DRAFTS_PER_RUN;
  for (const h of (handles ?? []) as unknown as (Handle & { leads: { added_by: string } })[]) {
    if (only ? !only.includes(h.id) : h.leads.added_by === "test") continue;
    const acc = c.accounts.get(h.account_id!);
    if (!acc || acc.provider !== "gmail" || !["active", "paused"].includes(acc.status) || busy.has(h.id)) continue;
    if (acc.role === "replies_only" && !c.s.mainGmail) continue;   // the main Gmail waits for the owner's decision
    if (room <= 0) break;
    try {
      const t = await readLeadThread(c, h);
      if (t.lastIn && (!t.lastOut || t.lastIn.internalDate > t.lastOut.internalDate)) {
        const { data: done } = await db.from("ai_drafts").select("id").eq("handle_id", h.id).eq("based_on", t.lastIn.id).limit(1);
        if (!done?.length) {
          c.report.push(await newDraft(c, h, "reply"));
          room--;
        }
      } else if (t.lastIn && t.lastOut && h.state === "open" && !["lost", "not_interested", "won"].includes(h.leads.stage)) {
        quiet.push({ h, lastOut: t.lastOut.internalDate });
      }
    } catch (e) {
      c.report.push({ handle: h.id, error: String(e) });
    }
  }

  // 3. Nudges for conversations where we wrote last, a few a day, oldest silence first.
  if (only && !allowNudge) return;
  const startOfDay = `${today()}T00:00:00Z`;
  const { count } = await db.from("ai_drafts").select("id", { count: "exact", head: true })
    .eq("kind", "nudge").gte("created_at", startOfDay).neq("status", "failed");
  let nudges = Math.min(room, (only ? 1 : c.s.nudgesPerDay) - (count ?? 0));
  const cutoff = new Date(Date.now() - c.s.nudgeAfterDays * 864e5).toISOString();
  const gapStart = new Date(Date.now() - c.s.nudgeGapDays * 864e5).toISOString();
  for (const { h } of quiet.filter((q) => only || q.lastOut < cutoff).sort((a, b) => a.lastOut.localeCompare(b.lastOut))) {
    if (nudges <= 0) break;
    const { data: recent } = await db.from("ai_drafts").select("id").eq("handle_id", h.id).eq("kind", "nudge").gte("created_at", gapStart).limit(1);
    if (recent?.length) continue;
    try {
      c.report.push(await newDraft(c, h, "nudge"));
      nudges--;
    } catch (e) {
      c.report.push({ handle: h.id, error: String(e) });
    }
  }
}

// Drafts only, returned to the caller. Nothing is emailed or stored.
async function preview(c: Ctx, ids: string[], kind?: "reply" | "nudge") {
  const out: unknown[] = [];
  for (const id of ids) {
    const h = await loadHandle(id);
    if (!h?.account_id || !h.thread_id) { out.push({ handle: id, skipped: "not in an inbox the system reads" }); continue; }
    try {
      const t = await readLeadThread(c, h);
      const k = kind ?? (t.lastIn && (!t.lastOut || t.lastIn.internalDate > t.lastOut.internalDate) ? "reply" : "nudge");
      const { out: o, body, flags } = await compose(c, h, k, t);
      const r = t.lastIn ? recipients(c, t.lastIn) : null;
      out.push({ company: h.leads.company, lead: leadName(h), kind: k, action: o.action, to: r?.to, cc: r?.cc, body, flags,
        question_for_expert: o.question_for_expert, reason: o.reason, summary: o.summary, would_stop: await leadStop(h) });
    } catch (e) {
      out.push({ handle: id, company: h.leads.company, error: String(e) });
    }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) {
    return new Response("forbidden", { status: 403 });
  }
  const opts = await req.json().catch(() => ({}));
  const report: unknown[] = [];
  const c = new Ctx(await settings(), report);
  await c.init();
  try {
    if (opts.preview) return Response.json(await preview(c, opts.handles ?? [], opts.kind));
    const only: string[] | null = Array.isArray(opts.only_handles) && opts.only_handles.length ? opts.only_handles : null;
    if (!c.s.enabled && !only) return Response.json({ enabled: false, note: "ai_replies_enabled is false; nothing done" });
    await cycle(c, only, !!opts.nudge);
    await db.from("heartbeats").upsert({ worker: "ai-reply", last_seen_at: new Date().toISOString(), detail: { report } });
    return Response.json({ report });
  } catch (e) {
    return Response.json({ error: String(e), report }, { status: 500 });
  }
});
