// Manual test send through the real sending path. Admin only.
// POST { "from": "<account email>", "to": "...", "subject": "...", "body": "...", "reply_to": { "thread_id", "rfc_message_id" }? }
// POST { "from": "<Hostinger account>", "verify": true } checks the SMTP and IMAP logins, sends nothing, and marks the
// account active when both work.
// The main Gmail (replies_only) only sends here with "reply_to", like everywhere else: never a fresh email.
import { db } from "../_shared/db.ts";
import { accessTokenFor, sendEmail } from "../_shared/gmail.ts";
import { buildMessage, imapAppendSent, smtpSend, verifyLogins } from "../_shared/smtp.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) {
    return new Response("forbidden", { status: 403 });
  }
  const m = await req.json();
  const { data: acc, error } = await db.from("accounts")
    .select("id, email, owner_name, status, role, provider, smtp_host, smtp_port, imap_host, imap_port, password_secret")
    .eq("email", m.from).single();
  if (error || !acc) return Response.json({ error: `unknown account ${m.from}` }, { status: 404 });

  if (m.verify) {
    if (acc.provider !== "smtp") return Response.json({ error: "verify is for Hostinger (smtp) accounts" }, { status: 400 });
    try {
      const result = await verifyLogins(acc);
      await db.from("accounts").update({ status: "active" }).eq("id", acc.id).eq("status", "pending_oauth");
      return Response.json({ account: acc.email, ...result });
    } catch (e) {
      return Response.json({ account: acc.email, error: String(e) }, { status: 502 });
    }
  }

  if (acc.status !== "active") return Response.json({ error: `account is ${acc.status}` }, { status: 409 });
  if (acc.role === "replies_only" && !m.reply_to?.thread_id) {
    return Response.json({ error: "the main Gmail only sends replies in an existing thread" }, { status: 400 });
  }
  try {
    if (acc.provider === "smtp") {
      const to = String(m.to).split(",").map((s: string) => s.trim()).filter(Boolean);
      const { raw, messageId } = buildMessage({
        from: acc.email, fromName: acc.owner_name, to: to[0], cc: to.slice(1), body: m.body,
        subject: m.reply_to ? `Re: ${m.subject}` : m.subject, inReplyTo: m.reply_to?.rfc_message_id,
      });
      await smtpSend(acc, to, raw);
      let savedTo: string | null = null;
      try { savedTo = await imapAppendSent(acc, raw); } catch (e) { savedTo = `not saved: ${e}`; }
      // No Gmail thread id here: the thread is Email 1's Message-ID, which every follow-up points at.
      return Response.json({ id: messageId, threadId: m.reply_to?.thread_id ?? messageId, rfcMessageId: messageId, sentFolder: savedTo });
    }
    const token = await accessTokenFor(acc.id);
    const sent = await sendEmail(token, {
      from: acc.email, fromName: acc.owner_name, to: m.to,
      subject: m.reply_to ? `Re: ${m.subject}` : m.subject, body: m.body,
      threadId: m.reply_to?.thread_id, inReplyTo: m.reply_to?.rfc_message_id,
    });
    return Response.json(sent);
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 502 });
  }
});
