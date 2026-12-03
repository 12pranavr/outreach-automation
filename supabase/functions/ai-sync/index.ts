// AI Handles: brings each conversation up to date from Gmail. For every handle in a connected Gmail inbox it finds
// the thread (by the lead's address and the subject), reads it, and records when the lead's side last wrote and when
// we last wrote. Tracker reminders (Mailsuite) and automatic replies never count as the lead writing.
// Admin only (x-admin-key). Reads Gmail and sends nothing. Handles without a connected inbox (no account_id) are
// skipped. POST {"detail": true} also returns every message of every thread (who, when, first lines).
import { db } from "../_shared/db.ts";
import { accessTokenFor, getThread, gmail, ParsedMessage } from "../_shared/gmail.ts";
import { isAutomatic } from "../_shared/classify.ts";

const MAIN_GMAIL = "main@example.com";
const LOOM = /loom\.com\/(share|embed)\/\S+/i;
// A meeting link or a calendar invitation means a call is set; a booking page (Calendly) only offers one.
const CALL = /(meet\.google\.com\/|zoom\.us\/j\/|teams\.microsoft\.com\/l\/meetup|Invitation from Google Calendar)/i;
const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|me|mac|aol|proton|protonmail|pm|zoho|yandex|gmx|mail|rediffmail|qq)\./i;

interface Handle {
  id: string; lead_id: string; inbox: string; account_id: string; thread_id: string | null; subject: string | null;
  leads: { email: string; domain: string; first_reply_at: string | null; thread_id: string | null };
}

function lineWith(body: string, re: RegExp): string {
  return body.split("\n").find((l) => re.test(l))?.trim().slice(0, 300) ?? "";
}

// The thread with the most messages among those that match: the real conversation, not a lone auto-reply.
async function findThread(token: string, h: Handle): Promise<string | null> {
  const subject = h.subject ? ` subject:"${h.subject.replace(/"/g, "")}"` : "";
  // The company domain only when it is a company's own (never gmail.com: that would find someone else's thread).
  for (const who of FREE_MAIL.test(h.leads.domain) ? [h.leads.email] : [h.leads.email, h.leads.domain]) {
    const list = await gmail(token, `/threads?maxResults=10&q=${encodeURIComponent(`(from:${who} OR to:${who})${subject}`)}`);
    const ids: string[] = (list.threads ?? []).map((t: { id: string }) => t.id);
    if (!ids.length) continue;
    const sized = await Promise.all(ids.map(async (id) => {
      const t = await gmail(token, `/threads/${id}?format=minimal`);
      return { id, n: (t.messages ?? []).length };
    }));
    return sized.sort((a, b) => b.n - a.n)[0].id;
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) {
    return new Response("forbidden", { status: 403 });
  }
  const opts = await req.json().catch(() => ({}));
  const { data: accounts } = await db.from("accounts").select("id, email, provider, status");
  const ours = new Set((accounts ?? []).map((a) => String(a.email).toLowerCase()));
  ours.add(MAIN_GMAIL);
  const isOurs = (m: ParsedMessage) => m.labelIds.includes("SENT") || ours.has(m.from) || m.from.endsWith("@yourcompany.com");

  const { data: handles, error } = await db.from("ai_handles")
    .select("id, lead_id, inbox, account_id, thread_id, subject, leads!inner(email, domain, first_reply_at, thread_id)")
    .not("account_id", "is", null);
  if (error) return Response.json({ error: error.message }, { status: 500 });

  const tokens = new Map<string, string>();
  const report: unknown[] = [];
  for (const h of (handles ?? []) as unknown as Handle[]) {
    const acc = (accounts ?? []).find((a) => a.id === h.account_id);
    if (!acc || acc.provider !== "gmail" || !["active", "paused"].includes(acc.status)) {
      report.push({ lead: h.leads.email, skipped: "inbox not readable" });
      continue;
    }
    try {
      if (!tokens.has(acc.id)) tokens.set(acc.id, await accessTokenFor(acc.id));
      const token = tokens.get(acc.id)!;
      const threadId = h.thread_id ?? await findThread(token, h);
      if (!threadId) {
        report.push({ lead: h.leads.email, inbox: acc.email, found: false });
        continue;
      }
      const msgs = await getThread(token, threadId);
      const theirs = msgs.filter((m) => !isOurs(m) && !isAutomatic(m));
      const mine = msgs.filter(isOurs);
      const lastIn = theirs.at(-1), lastOut = mine.at(-1);

      await db.from("ai_handles").update({
        thread_id: threadId,
        last_in_at: lastIn?.internalDate ?? null,
        last_in_text: lastIn ? lastIn.body.slice(0, 1500) : null,
        last_out_at: lastOut?.internalDate ?? null,
        synced_at: new Date().toISOString(),
      }).eq("id", h.id);
      const leadUpdate: Record<string, unknown> = {};
      if (!h.leads.thread_id) leadUpdate.thread_id = threadId;
      if (!h.leads.first_reply_at && theirs[0]) leadUpdate.first_reply_at = theirs[0].internalDate;
      if (Object.keys(leadUpdate).length) await db.from("leads").update(leadUpdate).eq("id", h.lead_id);

      // What our side already sent moves the stage forward (never back): a call link, else a Loom.
      const call = mine.findLast((m) => CALL.test(m.body));
      const loom = mine.findLast((m) => LOOM.test(m.body));
      const move = call ? { stage: "call_booked", m: call, re: CALL } : loom ? { stage: "loom_sent", m: loom, re: LOOM } : null;
      if (move) {
        await db.rpc("advance_stage", { p_lead: h.lead_id, p_stage: move.stage, p_evidence: lineWith(move.m.body, move.re), p_at: move.m.internalDate });
      }

      report.push({
        lead: h.leads.email, inbox: acc.email, thread: threadId, messages: msgs.length,
        last_in: lastIn?.internalDate ?? null, last_out: lastOut?.internalDate ?? null,
        move: lastIn && (!lastOut || lastIn.internalDate > lastOut.internalDate) ? "us" : "them",
        stage_signal: move?.stage ?? null,
        ...(opts.detail ? {
          thread_messages: msgs.map((m) => ({
            at: m.internalDate, who: isOurs(m) ? "us" : isAutomatic(m) ? "automatic" : "them", from: m.from,
            text: m.body.replace(/\s+/g, " ").slice(0, 700),
          })),
        } : {}),
      });
    } catch (e) {
      report.push({ lead: h.leads.email, inbox: acc.email, error: String(e) });
    }
  }
  await db.from("heartbeats").upsert({ worker: "ai-sync", last_seen_at: new Date().toISOString(), detail: { handles: report.length } });
  return Response.json(report);
});
