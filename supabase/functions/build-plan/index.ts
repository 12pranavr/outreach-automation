// Daily at 10:45 IST (pg_cron): build the send plan, then email it to the owner with the approval link and a short
// health check (today's leads file, accounts, the inbox check and the sender, recent errors). The email goes out even
// when there is nothing to send: a day with nothing usually means something upstream stopped. It is sent from the
// first sending account that works. Sends no outreach: the sender (send-due) only sends plans the owner approved.
// Admin only (x-admin-key).
import { db } from "../_shared/db.ts";
import { sendToOwner } from "../_shared/gmail.ts";
import { composePlanEmail, type Health, type Plan } from "./email.ts";

async function setting(key: string) {
  const { data, error } = await db.from("settings").select("value").eq("key", key).single();
  if (error) throw new Error(`setting ${key}: ${error.message}`);
  return data.value;
}

async function heartbeat(detail: Record<string, unknown>) {
  await db.from("heartbeats").upsert({ worker: "build-plan", last_seen_at: new Date().toISOString(), detail });
}

const istDate = (iso: string) => new Date(Date.parse(iso) + 330 * 60e3).toISOString().slice(0, 10);
const mins = (iso?: string) => (iso ? (Date.now() - Date.parse(iso)) / 60e3 : Infinity);
const howLong = (m: number) => (m === Infinity ? "ever" : m < 120 ? `${Math.round(m)} minutes` : `${Math.round(m / 60)} hours`);

// What needs the owner's attention (problems), and what today's leads file brought (notes).
async function health(): Promise<Health> {
  const lines: string[] = [];
  const notes: string[] = [];
  const { data: hb } = await db.from("heartbeats").select("worker, last_seen_at, detail");
  const by = Object.fromEntries((hb ?? []).map((h) => [h.worker, h]));
  const today = istDate(new Date().toISOString());

  const load = by["load-outreach"];
  if (!load || istDate(load.last_seen_at) !== today) {
    lines.push("No leads were loaded today: the 10:40 loader on the PC did not run (is the PC on and awake?).");
  } else if (load.detail?.error) {
    lines.push(`The leads loader failed: ${String(load.detail.error).slice(0, 300)}`);
  } else {
    if (!load.detail?.today_file) lines.push(`There is no leads file for today in "outreach by date" (did Cowork run?).`);
    for (const f of load.detail?.files ?? []) {
      const reasons = Object.entries(f.reasons ?? {}).map(([r, n]) => `${r}: ${n}`).join(", ");
      const line = `Leads file ${f.file}: ${f.rows} rows, ${f.added} added, ${f.left_out} left out${reasons ? ` (${reasons})` : ""}.`;
      if (f.rows === 0) lines.push(`${line} No rows could be read: check that the file has the table from _TEMPLATE.md.`);
      else notes.push(line);
    }
  }

  const inbox = by["check-inbox"];
  if (mins(inbox?.last_seen_at) > 40) lines.push(`The inbox check has not run for ${howLong(mins(inbox?.last_seen_at))}: replies may be missed.`);
  else if (inbox?.detail?.ok === false) lines.push("The last inbox check had errors; replies may wait until it works again.");
  const sender = by["send-due"];
  if (mins(sender?.last_seen_at) > 15) lines.push(`The sender has not run for ${howLong(mins(sender?.last_seen_at))}: nothing goes out until it does.`);

  const { data: accs } = await db.from("accounts").select("email, status, paused_reason").neq("status", "active").neq("status", "disabled");
  for (const a of accs ?? []) lines.push(`${a.email} is ${a.status.replace("_", " ")}${a.paused_reason ? `: ${a.paused_reason}` : ""}.`);

  const since = new Date(Date.now() - 864e5).toISOString();
  const { count: errors } = await db.from("events").select("id", { count: "exact", head: true }).eq("type", "error").gte("created_at", since);
  if (errors) lines.push(`${errors} ${errors === 1 ? "error was" : "errors were"} logged in the last 24 hours.`);
  const { count: stuck } = await db.from("outbox").select("id", { count: "exact", head: true }).in("status", ["held", "failed"]).gte("updated_at", since);
  if (stuck) lines.push(`${stuck} approved single ${stuck === 1 ? "email was" : "emails were"} held or not sent in the last 24 hours (you were emailed about each).`);
  return { problems: lines, notes };
}

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) {
    return new Response("forbidden", { status: 403 });
  }
  try {
    const { data: built, error } = await db.rpc("build_send_plan", {});
    if (error) throw new Error(`build_send_plan: ${error.message}`);
    if (built.status !== "awaiting_approval") {
      await heartbeat({ built, emailed: false });
      return Response.json({ built, emailed: false });
    }
    const { data: row, error: rowErr } = await db.from("send_plans").select("id, approval_token").eq("id", built.plan_id).single();
    if (rowErr) throw new Error(`send_plans: ${rowErr.message}`);
    const { data: plan, error: viewErr } = await db.rpc("plan_for_approval", { p_token: row.approval_token });
    if (viewErr) throw new Error(`plan_for_approval: ${viewErr.message}`);

    const link = `${await setting("approval_page_url")}?token=${row.approval_token}`;
    const { subject, text, html } = composePlanEmail(plan as Plan, link, await health());
    const sent = await sendToOwner(subject, text, html);
    await db.from("send_plans").update({ sent_for_approval_at: new Date().toISOString() }).eq("id", row.id);
    await heartbeat({ built, emailed: true, from: sent.account, gmail_message_id: sent.id });
    return Response.json({ built, emailed: true, from: sent.account });
  } catch (e) {
    await heartbeat({ error: String(e) });
    // If even the plan email failed, try a short note so the day is not lost unnoticed.
    try {
      await sendToOwner("The send plan could not be made today", `Building or emailing today's send plan failed, so nothing will go out until it is fixed.\n\n${String(e)}`);
    } catch (_) { /* nothing else to try */ }
    return Response.json({ error: String(e) }, { status: 500 });
  }
});
