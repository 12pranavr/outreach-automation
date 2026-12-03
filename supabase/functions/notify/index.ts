// Every morning at 09:07 IST (cron 'notify'): an email to the owner with the conversations that need him: replies
// waiting for an answer and prospects who have not replied for 3 days (setting no_reply_days), plus a count of AI
// drafts waiting for his OK. Every reply still waiting is listed; of the quiet prospects, new ones are listed and older
// ones counted. It writes only to the owner, from the first sending account that works, never to leads. Test leads never
// count. Admin only (x-admin-key). POST {"force": true} sends even when nothing is new.
import { db } from "../_shared/db.ts";
import { sendToOwner } from "../_shared/gmail.ts";

const DASHBOARD = "https://your-app.vercel.app/dashboard#/notifications";

interface Item {
  id: string; kind: "reply_needed" | "no_reply"; days: number; emailed: boolean; name: string; company: string;
  inbox_name: string; watched: boolean; thread_url: string | null;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ago = (d: number) => (d <= 0 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`);
const where = (n: Item) => (n.watched ? `${n.inbox_name}'s inbox` : "main Gmail");

async function heartbeat(detail: Record<string, unknown>) {
  await db.from("heartbeats").upsert({ worker: "notify", last_seen_at: new Date().toISOString(), detail });
}

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) {
    return new Response("forbidden", { status: 403 });
  }
  const opts = await req.json().catch(() => ({}));
  try {
    const { data: refreshed } = await db.rpc("refresh_notifications");
    const { data: rows } = await db.from("settings").select("key, value").in("key", ["notify_email_enabled", "approval_email_to", "no_reply_days"]);
    const s = Object.fromEntries((rows ?? []).map((r) => [r.key, r.value]));
    const { data: open } = await db.rpc("notifications_open");
    const items = (open ?? []) as Item[];
    const fresh = items.filter((n) => !n.emailed);
    const { count: drafts } = await db.from("ai_drafts").select("id, leads!inner(added_by)", { count: "exact", head: true })
      .eq("status", "awaiting_approval").neq("leads.added_by", "test");
    if (s.notify_email_enabled !== true || (!fresh.length && !opts.force)) {
      await heartbeat({ refreshed, open: items.length, new: fresh.length, emailed: false });
      return Response.json({ refreshed, open: items.length, new: fresh.length, emailed: false });
    }

    const days = Number(s.no_reply_days ?? 3);
    const replies = items.filter((n) => n.kind === "reply_needed");
    const quietNew = fresh.filter((n) => n.kind === "no_reply").sort((a, b) => b.days - a.days);
    const quietOld = items.filter((n) => n.kind === "no_reply" && n.emailed).length;
    const line = (n: Item, what: string) => ({ text: `• ${n.name}, ${n.company} (${where(n)}): ${what}`, url: n.thread_url });
    const sections: { title: string; lines: { text: string; url: string | null }[] }[] = [];
    if (replies.length) sections.push({ title: "Waiting for your reply", lines: replies.map((n) => line(n, `wrote ${ago(n.days)}`)) });
    if (quietNew.length) {
      sections.push({ title: `No reply for ${days} days or more`, lines: quietNew.map((n) =>
        line(n, `our last email was ${ago(n.days)}${n.watched ? "" : "; replies in the main Gmail are not seen by the system yet, so check the thread"}`)) });
    }
    const extra = [
      quietOld ? `${quietOld} more ${quietOld === 1 ? "prospect has" : "prospects have"} not replied since earlier emails (on the dashboard).` : "",
      drafts ? `${drafts} AI ${drafts === 1 ? "draft is" : "drafts are"} waiting for your OK (the "Approve reply" emails).` : "",
    ].filter(Boolean);

    const subject = [replies.length ? `${replies.length} to answer` : "", quietNew.length ? `${quietNew.length} quiet for ${days}+ days` : ""]
      .filter(Boolean).join(", ") || "Your outreach today";
    const text = [
      "Good morning,",
      ...sections.map((sec) => `${sec.title.toUpperCase()}\n${sec.lines.map((l) => (l.url ? `${l.text}\n  ${l.url}` : l.text)).join("\n")}`),
      ...extra,
      `Everything, with Dismiss buttons: ${DASHBOARD}`,
    ].join("\n\n");
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">
<p>Good morning,</p>
${sections.map((sec) => `<p style="margin:18px 0 6px"><b>${esc(sec.title)}</b></p>${sec.lines.map((l) =>
  `<div style="margin:4px 0">${esc(l.text)}${l.url ? ` <a href="${esc(l.url)}">Open</a>` : ""}</div>`).join("")}`).join("")}
${extra.map((e) => `<p>${esc(e)}</p>`).join("")}
<p><a href="${DASHBOARD}">Open the notifications on the dashboard</a></p></div>`;

    await sendToOwner(`Outreach: ${subject}`, text, html);
    if (fresh.length) await db.from("notifications").update({ emailed_at: new Date().toISOString() }).in("id", fresh.map((n) => n.id));
    await heartbeat({ refreshed, open: items.length, new: fresh.length, emailed: true });
    return Response.json({ refreshed, open: items.length, new: fresh.length, emailed: true, subject });
  } catch (e) {
    await heartbeat({ error: String(e) });
    return Response.json({ error: String(e) }, { status: 500 });
  }
});
