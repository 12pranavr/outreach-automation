import { db } from "./db.ts";
import { toHtml } from "./html.ts";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const TIMEOUT_MS = 30_000;   // no call may hang a worker; a stuck call would leave rows half done

export function redirectUri(): string {
  return `${Deno.env.get("SUPABASE_URL")}/functions/v1/gmail-oauth`;
}

export async function exchangeCode(code: string) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: Deno.env.get("GOOGLE_CLIENT_ID")!,
      client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET")!,
      redirect_uri: redirectUri(),
      grant_type: "authorization_code",
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`token exchange failed: ${JSON.stringify(body)}`);
  return body as { access_token: string; refresh_token?: string };
}

let alertingPause = false;

// Fresh access token for an account, from its refresh token in Vault. A login Google no longer accepts
// (revoked, password changed) pauses the account and tells the owner once, instead of failing every minute unseen.
export async function accessTokenFor(accountId: string): Promise<string> {
  const { data: refresh, error } = await db.rpc("get_account_token", { p_account_id: accountId });
  if (error || !refresh) throw new Error(`no refresh token for account ${accountId}`);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refresh,
      client_id: Deno.env.get("GOOGLE_CLIENT_ID")!,
      client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET")!,
      grant_type: "refresh_token",
    }),
  });
  const body = await res.json();
  if (!res.ok) {
    if (body?.error === "invalid_grant") {
      const { data: changed } = await db.from("accounts")
        .update({ status: "paused", paused_reason: "the Google login expired or was revoked: connect the account again" })
        .eq("id", accountId).eq("status", "active").select("email");
      if (changed?.length) {
        await db.from("events").insert({ account_id: accountId, type: "account_paused", detail: { reason: "invalid_grant" } });
        if (!alertingPause) {
          alertingPause = true;
          try {
            const link = `${Deno.env.get("SUPABASE_URL")}/functions/v1/gmail-oauth?account=${encodeURIComponent(changed[0].email)}`;
            await sendToOwner(`Account paused: ${changed[0].email} needs to be connected again`,
              `Google no longer accepts the login for ${changed[0].email}, so it is paused: it sends nothing and its inbox is not read.\n\n` +
              `Open this link, sign in as ${changed[0].email} and click Allow:\n${link}\n\nIt starts again by itself once connected.`);
          } catch (_) { /* the plan email lists paused accounts too */ } finally {
            alertingPause = false;
          }
        }
      }
    }
    throw new Error(`refresh failed: ${JSON.stringify(body)}`);
  }
  return body.access_token;
}

export async function gmail(token: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const body = res.status === 204 ? {} : await res.json();
  if (!res.ok) throw new Error(`gmail ${path} ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

function bytesToBinary(s: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return bin;
}

function b64url(s: string): string {
  return btoa(bytesToBinary(s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// RFC 2047, so names and subjects like "Škoda" or "Citroën" show correctly in every mail client: standard base64
// with padding, in encoded words of at most 75 characters that never split a character.
function encodeHeader(v: string): string {
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const words: string[] = [];
  let chunk = "";
  for (const ch of v) {
    if (new TextEncoder().encode(chunk + ch).length > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${btoa(bytesToBinary(w))}?=`).join("\r\n ");
}

export interface Outgoing {
  from: string;
  fromName?: string;
  to: string;
  subject: string;
  body: string;             // plain text, exactly as approved; an HTML copy with the same words goes alongside
  html?: string;            // own HTML instead of the copy (internal emails only, e.g. the plan email)
  threadId?: string;        // set for Emails 2..11
  inReplyTo?: string;       // Message-ID header of Email 1
  references?: string;      // full References chain when answering a later message (AI replies)
  cc?: string[];
}

// Thrown when the send itself failed. sent "no": Gmail refused it (4xx), nothing went out, trying again is safe.
// sent "unknown": a timeout, network error or 5xx; it may have gone out, so never send it again blindly.
export class SendError extends Error {
  constructor(message: string, public sent: "no" | "unknown") {
    super(message);
  }
}

export async function sendEmail(token: string, m: Outgoing) {
  const from = m.fromName ? `${encodeHeader(m.fromName)} <${m.from}>` : m.from;
  const boundary = `outreach_${crypto.randomUUID().replace(/-/g, "")}`;
  const headers = [
    `From: ${from}`,
    `To: ${m.to}`,
    `Subject: ${encodeHeader(m.subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  if (m.cc?.length) headers.splice(2, 0, `Cc: ${m.cc.join(", ")}`);
  if (m.inReplyTo) headers.push(`In-Reply-To: ${m.inReplyTo}`, `References: ${m.references ?? m.inReplyTo}`);
  // Plain text first, then the HTML copy (same words, signature in Gmail's signature block).
  const part = (type: string, content: string) =>
    `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${content.replace(/\r?\n/g, "\r\n")}\r\n`;
  const mime = part("text/plain", m.body) + part("text/html", m.html ?? toHtml(m.body)) + `--${boundary}--\r\n`;
  const raw = b64url(`${headers.join("\r\n")}\r\n\r\n${mime}`);
  let sent;
  try {
    sent = await gmail(token, "/messages/send", {
      method: "POST",
      body: JSON.stringify(m.threadId ? { raw, threadId: m.threadId } : { raw }),
    });
  } catch (e) {
    const status = Number(String(e).match(/ (\d{3}): /)?.[1] ?? 0);
    throw new SendError(String(e), status >= 400 && status < 500 ? "no" : "unknown");
  }
  // Read back the Message-ID header Gmail assigned, needed to thread the follow-ups. The email is already out, so a
  // failure here must never look like a failed send (that would send it twice); the id can be read again later.
  let rfcId: string | undefined;
  try {
    const meta = await gmail(token, `/messages/${sent.id}?format=metadata&metadataHeaders=Message-ID`);
    rfcId = meta.payload?.headers?.find((h: { name: string }) => h.name.toLowerCase() === "message-id")?.value;
  } catch (_) { /* see above */ }
  return { id: sent.id as string, threadId: sent.threadId as string, rfcMessageId: rfcId };
}

// The Message-ID of a message we already sent (when it could not be read right after sending).
export async function rfcMessageIdOf(token: string, gmailMessageId: string): Promise<string | undefined> {
  const meta = await gmail(token, `/messages/${gmailMessageId}?format=metadata&metadataHeaders=Message-ID`);
  return meta.payload?.headers?.find((h: { name: string }) => h.name.toLowerCase() === "message-id")?.value;
}

// An email to the owner (plan, alerts, notices), from the first sending account that works, so one expired login
// does not silence them all. Internal only: never used for leads.
export async function sendToOwner(subject: string, text: string, html?: string) {
  const { data: s } = await db.from("settings").select("value").eq("key", "approval_email_to").single();
  const { data: accs } = await db.from("accounts").select("id, email, status")
    .in("status", ["active", "paused"]).eq("provider", "gmail").eq("role", "sender").order("created_at");
  const ordered = [...(accs ?? [])].sort((a, b) => Number(a.status !== "active") - Number(b.status !== "active"));
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let last: unknown = "no Gmail sending account";
  for (const a of ordered) {
    try {
      const sent = await sendEmail(await accessTokenFor(a.id), {
        from: a.email, fromName: "Outreach", to: String(s?.value), subject, body: text,
        html: html ?? `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;white-space:pre-wrap">${esc(text)}</div>`,
      });
      return { account: a.email, ...sent };
    } catch (e) {
      last = e;
      if (e instanceof SendError && e.sent === "unknown") break;   // it may have gone out; don't send it twice
    }
  }
  throw new Error(`could not email the owner: ${last}`);
}

// ---------------------------------------------------------------- reading

function b64urlDecode(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

interface Part { mimeType?: string; body?: { data?: string }; parts?: Part[]; headers?: { name: string; value: string }[] }

function findBody(p: Part, type: string): string | null {
  if (p.mimeType === type && p.body?.data) return b64urlDecode(p.body.data);
  for (const c of p.parts ?? []) {
    const hit = findBody(c, type);
    if (hit) return hit;
  }
  return null;
}

// Text of an HTML-only email: line breaks kept (so quotes can be cut), tags dropped, entities decoded.
export function htmlToText(html: string): string {
  return html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h\d|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Drops the quoted history under "On ... wrote:", Outlook's "From: / Sent:" block and "> " lines, so only the new
// text is classified.
function stripQuoted(text: string): string {
  const lines = text.replace(/\r/g, "").split("\n");
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^-{2,}\s*Original Message/i.test(lines[i].trim()) || /^_{10,}$/.test(lines[i].trim())) { end = i; break; }
    if (/^\*?From:\*?\s/i.test(lines[i].trim()) && lines.slice(i + 1, i + 4).some((l) => /^\*?(Sent|Date):\*?\s/i.test(l.trim()))) { end = i; break; }
    if (/wrote:\s*$/.test(lines[i])) {
      // "On <date> <name> wrote:" can wrap over up to three lines; cut at the nearest "On " above.
      const start = [i, i - 1, i - 2].find((j) => j >= 0 && /^On /.test(lines[j].trim()));
      if (start !== undefined) { end = start; break; }
    }
  }
  return lines.slice(0, end).filter((line) => !line.startsWith(">")).join("\n").trim();
}

// The text someone wrote in this message, quoted history dropped. Someone who writes under the quote leaves nothing
// above it: then keep their lines, minus the quoted ones.
export function ownText(rawBody: string): string {
  return stripQuoted(rawBody) ||
    rawBody.replace(/\r/g, "").split("\n").filter((l) => !l.startsWith(">") && !/wrote:\s*$/.test(l)).join("\n").trim().slice(0, 4000);
}

export interface ParsedMessage {
  id: string;
  threadId: string;
  labelIds: string[];
  from: string;            // bare address, lower case
  subject: string;
  body: string;
  rawBody: string;         // full text incl. quotes, needed to find who a bounce was for
  headers: Record<string, string>;
  internalDate: string;
}

export async function getMessage(token: string, id: string): Promise<ParsedMessage> {
  return parseMessage(await gmail(token, `/messages/${id}?format=full`));
}

// Every message in a thread, oldest first. Drafts are left out: nobody has received them yet.
export async function getThread(token: string, threadId: string): Promise<ParsedMessage[]> {
  const t = await gmail(token, `/threads/${threadId}?format=full`);
  return (t.messages ?? []).map(parseMessage).filter((m: ParsedMessage) => !m.labelIds.includes("DRAFT"));
}

// deno-lint-ignore no-explicit-any
function parseMessage(m: any): ParsedMessage {
  // The first copy of a header wins: Google adds its own Authentication-Results on top, so a copy a sender wrote
  // further down can never pass as Google's.
  const headers: Record<string, string> = {};
  for (const h of m.payload?.headers ?? []) {
    const k = h.name.toLowerCase();
    if (!(k in headers)) headers[k] = h.value;
  }
  const fromRaw = headers["from"] ?? "";
  const from = (fromRaw.match(/<([^>]+)>/)?.[1] ?? fromRaw).trim().toLowerCase();
  const html = findBody(m.payload, "text/html");
  const rawBody: string = findBody(m.payload, "text/plain") ?? (html ? htmlToText(html) : m.snippet ?? "");
  return {
    id: m.id, threadId: m.threadId, labelIds: m.labelIds ?? [], from,
    subject: headers["subject"] ?? "", body: ownText(rawBody), rawBody, headers,
    internalDate: new Date(Number(m.internalDate)).toISOString(),
  };
}

// New received (INBOX, and SPAM so a lead's reply filed there is not lost), sent (SENT) and moved-into-inbox message
// ids since a history cursor. Null when the cursor is too old.
export async function newMessageIds(token: string, startHistoryId: string) {
  const ids = new Set<string>();
  let pageToken: string | undefined;
  let historyId = startHistoryId;
  do {
    const q = new URLSearchParams({ startHistoryId });
    q.append("historyTypes", "messageAdded");
    q.append("historyTypes", "labelAdded");
    if (pageToken) q.set("pageToken", pageToken);
    let res;
    try {
      res = await gmail(token, `/history?${q}`);
    } catch (e) {
      if (String(e).includes(" 404:")) return null;
      throw e;
    }
    for (const h of res.history ?? []) {
      for (const a of h.messagesAdded ?? []) {
        const labels: string[] = a.message.labelIds ?? [];
        if (!labels.includes("DRAFT") && ["INBOX", "SENT", "SPAM"].some((l) => labels.includes(l))) ids.add(a.message.id);
      }
      for (const a of h.labelsAdded ?? []) {
        if ((a.labelIds ?? []).includes("INBOX") && !(a.message.labelIds ?? []).includes("DRAFT")) ids.add(a.message.id);
      }
    }
    historyId = res.historyId ?? historyId;
    pageToken = res.nextPageToken;
  } while (pageToken);
  return { ids: [...ids], historyId };
}

const labelCache = new Map<string, string>();

export async function ensureLabel(token: string, account: string, name: string): Promise<string> {
  const key = `${account}|${name}`;
  if (labelCache.has(key)) return labelCache.get(key)!;
  const { labels } = await gmail(token, "/labels");
  // Gmail label names are unique regardless of case, so "outreach/replied" already counts as ours.
  let label = labels.find((l: { name: string }) => l.name.toLowerCase() === name.toLowerCase());
  if (!label) {
    label = await gmail(token, "/labels", {
      method: "POST",
      body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }),
    });
  }
  labelCache.set(key, label.id);
  return label.id;
}

export async function addLabel(token: string, messageId: string, labelId: string) {
  await gmail(token, `/messages/${messageId}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [labelId] }) });
}
