// Mail for Hostinger mailboxes (accounts.provider = 'smtp'): send over SMTP with implicit TLS (port 465), keep a
// copy in the mailbox's Sent folder over IMAP (port 993), read new mail over IMAP for check-inbox (read only), and
// check that both logins work. Small clients that speak only the commands needed. The password comes from the
// function secret named in accounts.password_secret.
import { toHtml } from "./html.ts";
import { htmlToText, ownText, ParsedMessage, SendError } from "./gmail.ts";

export interface SmtpAccount {
  email: string; owner_name?: string | null;
  smtp_host: string; smtp_port: number; imap_host: string; imap_port: number; password_secret: string;
}
// What an IMAP login needs (check-inbox reads with this much of an account row).
export type ImapAccount = Pick<SmtpAccount, "email" | "imap_host" | "imap_port" | "password_secret">;

const enc = new TextEncoder();
const dec = new TextDecoder();
const NUL = String.fromCharCode(0);

function password(acc: { password_secret: string }): string {
  const p = Deno.env.get(acc.password_secret);
  if (!p) throw new Error(`the password secret ${acc.password_secret} is not set`);
  return p;
}

function b64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// Reads CRLF-terminated lines and exact byte counts (IMAP literals: message text in any charset), and writes whole
// buffers, over one TLS connection. Every read waits at most waitMs, so a silent server can't hang a worker.
class Wire {
  private buf = new Uint8Array(0);
  constructor(private conn: Deno.TlsConn, private waitMs = 60_000) {}
  private async read(into: Uint8Array): Promise<number> {
    let timer: number | undefined;
    const n = await Promise.race([
      this.conn.read(into),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`the mail server did not answer for ${this.waitMs / 1000} s`)), this.waitMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (n === null) throw new Error("the server closed the connection");
    return n;
  }
  async line(): Promise<string> {
    let from = 0;
    for (;;) {
      for (let i = from; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const l = dec.decode(this.buf.subarray(0, i));
          this.buf = this.buf.subarray(i + 2);
          return l;
        }
      }
      from = Math.max(0, this.buf.length - 1);
      const chunk = new Uint8Array(65536);
      const n = await this.read(chunk);
      const joined = new Uint8Array(this.buf.length + n);
      joined.set(this.buf);
      joined.set(chunk.subarray(0, n), this.buf.length);
      this.buf = joined;
    }
  }
  async bytes(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let got = Math.min(n, this.buf.length);
    out.set(this.buf.subarray(0, got));
    this.buf = this.buf.subarray(got);
    while (got < n) got += await this.read(out.subarray(got));
    return out;
  }
  async write(s: string) {
    const data = enc.encode(s);
    let off = 0;
    while (off < data.length) off += await this.conn.write(data.subarray(off));
  }
  close() { try { this.conn.close(); } catch { /* already closed */ } }
}

async function open(host: string, port: number, waitMs = 60_000): Promise<Wire> {
  let timer: number | undefined, late = false;
  const connecting = Deno.connectTls({ hostname: host, port });
  try {
    return new Wire(await Promise.race([
      connecting,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { late = true; reject(new Error(`could not reach ${host}:${port} in ${waitMs / 1000} s`)); }, waitMs);
      }),
    ]), waitMs);
  } finally {
    clearTimeout(timer);
    if (late) connecting.then((c) => c.close(), () => {});   // a connection that comes after the time limit is closed
  }
}

// ---------------------------------------------------------------- SMTP
async function reply(w: Wire): Promise<{ code: number; text: string }> {
  let line = await w.line();
  let text = line;
  while (line.length > 3 && line[3] === "-") { line = await w.line(); text += " | " + line; }
  return { code: Number(line.slice(0, 3)), text };
}
async function step(w: Wire, cmd: string | null, ok: number[], label?: string) {
  if (cmd !== null) await w.write(cmd + "\r\n");
  const r = await reply(w);
  if (!ok.includes(r.code)) throw new Error(`SMTP ${label ?? (cmd ?? "greeting").split(" ")[0]} failed: ${r.text}`);
  return r;
}
async function smtpLogin(acc: SmtpAccount): Promise<Wire> {
  const w = await open(acc.smtp_host, acc.smtp_port);
  await step(w, null, [220]);
  await step(w, `EHLO ${acc.email.split("@")[1]}`, [250]);
  await step(w, `AUTH PLAIN ${b64(enc.encode(NUL + acc.email + NUL + password(acc)))}`, [235], "login");
  return w;
}

// Failures before the message data was written mean nothing went out (SendError "no"); once the data is written and
// the server's answer is missing, it may have gone out ("unknown"). After the server's 250 it has gone out: a failed
// QUIT then changes nothing.
export async function smtpSend(acc: SmtpAccount, recipients: string[], raw: string) {
  let dataWritten = false;
  let w: Wire | null = null;
  try {
    w = await smtpLogin(acc);
    await step(w, `MAIL FROM:<${acc.email}>`, [250]);
    for (const r of recipients) await step(w, `RCPT TO:<${r}>`, [250, 251]);
    await step(w, "DATA", [354]);
    // CRLF lines; a line starting with "." gets a second "." (SMTP dot-stuffing)
    const body = raw.replace(/\r?\n/g, "\r\n").split("\r\n").map((l) => (l.startsWith(".") ? "." + l : l)).join("\r\n");
    dataWritten = true;
    await w.write(body + "\r\n.\r\n");
    await step(w, null, [250], "DATA end");
  } catch (e) {
    w?.close();
    throw new SendError(String(e), dataWritten ? "unknown" : "no");
  }
  try { await w.write("QUIT\r\n"); } catch (_) { /* already sent */ }
  w.close();
}

// ---------------------------------------------------------------- IMAP
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
async function imapCommand(w: Wire, tag: string, cmd: string, label: string): Promise<string[]> {
  await w.write(`${tag} ${cmd}\r\n`);
  const lines: string[] = [];
  for (;;) {
    const l = await w.line();
    lines.push(l);
    if (l.startsWith(`${tag} `)) {
      if (!l.startsWith(`${tag} OK`)) throw new Error(`IMAP ${label} failed: ${l}`);
      return lines;
    }
  }
}
async function imapLogin(acc: ImapAccount, waitMs = 60_000): Promise<Wire> {
  const w = await open(acc.imap_host, acc.imap_port, waitMs);
  try {
    const hello = await w.line();
    if (!hello.startsWith("* OK")) throw new Error(`IMAP greeting: ${hello}`);
    await imapCommand(w, "a1", `LOGIN ${quote(acc.email)} ${quote(password(acc))}`, "login");
    return w;
  } catch (e) {
    w.close();
    throw e;
  }
}
// The folders in a LIST answer, with their flags (\Sent, \Junk, ...).
function listed(listLines: string[]) {
  return listLines.map((l) => l.match(/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.+)$/i)).filter(Boolean)
    .map((m) => ({ flags: m![1], name: m![2].replace(/^"(.*)"$/, "$1") }));
}
function sentFolder(listLines: string[]): string {
  const folders = listed(listLines);
  return (folders.find((f) => /\\Sent\b/i.test(f.flags)) ?? folders.find((f) => /(^|[./])Sent$/i.test(f.name)))?.name ?? "INBOX.Sent";
}

// Keep a copy of a sent email in the mailbox's Sent folder, so it shows in webmail like a normal send.
export async function imapAppendSent(acc: SmtpAccount, raw: string): Promise<string> {
  const w = await imapLogin(acc);
  try {
    const folder = sentFolder(await imapCommand(w, "a2", 'LIST "" "*"', "list"));
    const data = raw.replace(/\r?\n/g, "\r\n");
    await w.write(`a3 APPEND ${quote(folder)} (\\Seen) {${enc.encode(data).length}}\r\n`);
    const go = await w.line();
    if (!go.startsWith("+")) throw new Error(`IMAP append refused: ${go}`);
    await w.write(data + "\r\n");
    for (;;) {
      const l = await w.line();
      if (l.startsWith("a3 ")) {
        if (!l.startsWith("a3 OK")) throw new Error(`IMAP append failed: ${l}`);
        break;
      }
    }
    await w.write("a4 LOGOUT\r\n");
    return folder;
  } finally {
    w.close();
  }
}

// Both logins work: SMTP to send, IMAP to read. Sends nothing.
export async function verifyLogins(acc: SmtpAccount) {
  const s = await smtpLogin(acc);
  await s.write("QUIT\r\n");
  s.close();
  const i = await imapLogin(acc);
  const folder = sentFolder(await imapCommand(i, "a2", 'LIST "" "*"', "list"));
  await i.write("a3 LOGOUT\r\n");
  i.close();
  return { smtp: "ok", imap: "ok", sent_folder: folder };
}

// ---------------------------------------------------------------- IMAP reading (check-inbox)
// Where reading got to in one folder. UIDs only count within one UIDVALIDITY.
export interface ImapCursor { validity: number; uid: number }
type FolderLabel = "INBOX" | "SENT" | "SPAM";
interface Untagged { text: string; literals: Uint8Array[] }

const READ_WAIT_MS = 30_000;   // as the Gmail calls: no read may hold up the inbox check
const MAX_TEXT = 2_000_000;    // bytes of a message's body fetched: the text comes first, attachments after it
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A Hostinger mailbox, read only: folders are opened with EXAMINE and messages fetched with BODY.PEEK, so nothing is
// marked read, flagged or moved. A message's key is "<folder>|<uidvalidity>|<uid>".
export class ImapReader {
  private tag = 0;
  private lost: string | null = null;
  private current: string | null = null;
  private folders = new Map<string, { label: FolderLabel; validity: number }>();
  private constructor(private w: Wire) {}

  static async open(acc: ImapAccount): Promise<ImapReader> {
    return new ImapReader(await imapLogin(acc, READ_WAIT_MS));
  }

  // One command. Each untagged answer comes back as one line of text, its literals (message bytes) cut out and
  // replaced by {#0}, {#1}, ... in order.
  private async ask(cmd: string, label: string): Promise<Untagged[]> {
    if (this.lost) throw new Error(`IMAP ${label}: ${this.lost}`);
    const tag = `r${++this.tag}`;
    const out: Untagged[] = [];
    let done = "";
    try {
      await this.w.write(`${tag} ${cmd}\r\n`);
      for (;;) {
        let text = await this.w.line();
        const literals: Uint8Array[] = [];
        for (let m = text.match(/\{(\d+)\}$/); m; m = text.match(/\{(\d+)\}$/)) {
          literals.push(await this.w.bytes(Number(m[1])));
          text = `${text.slice(0, -m[0].length)}{#${literals.length - 1}}${await this.w.line()}`;
        }
        if (text.startsWith(`${tag} `)) {
          done = text;
          break;
        }
        out.push({ text, literals });
      }
    } catch (e) {
      this.lost = `the connection broke earlier in this run (${e})`;   // a half-read answer would confuse what follows
      throw e;
    }
    if (!done.startsWith(`${tag} OK`)) throw new Error(`IMAP ${label} failed: ${done}`);
    return out;
  }

  private async search(criteria: string): Promise<number[]> {
    const res = await this.ask(`UID SEARCH ${criteria}`, "search");
    return res.flatMap((r) => (/^\* SEARCH\b/i.test(r.text) ? r.text.slice(8).trim().split(/\s+/) : []))
      .map(Number).filter((u) => Number.isInteger(u) && u > 0).sort((a, b) => a - b);
  }

  // Opens a folder read only: its UIDVALIDITY and newest UID.
  private async examine(folder: string): Promise<{ validity: number; newest: number }> {
    this.current = null;   // a failed EXAMINE leaves no folder open
    const res = (await this.ask(`EXAMINE ${quote(folder)}`, `examine ${folder}`)).map((r) => r.text);
    this.current = folder;
    const num = (re: RegExp) => Number(res.map((l) => l.match(re)?.[1]).find((v) => v !== undefined) ?? NaN);
    const validity = num(/\[UIDVALIDITY (\d+)\]/i);
    if (!Number.isFinite(validity)) throw new Error(`IMAP ${folder}: no UIDVALIDITY`);
    const next = num(/\[UIDNEXT (\d+)\]/i);
    const newest = Number.isFinite(next) ? next - 1 : (await this.search("1:*")).reduce((a, b) => Math.max(a, b), 0);
    return { validity, newest };
  }

  // What is new in INBOX, Sent and Junk (as Gmail reads INBOX, SENT and SPAM) since the cursor, oldest first in each
  // folder, and the cursor to save once it is handled. A folder without a cursor starts at its newest message, so old
  // mail is never read. A folder whose UIDs were reset (another UIDVALIDITY) is read again from `since`.
  async news(cursor: Record<string, ImapCursor>, since: Date) {
    const all = listed((await this.ask('LIST "" "*"', "list")).map((r) => r.text));
    const pick = (flag: RegExp, name: RegExp) => (all.find((f) => flag.test(f.flags)) ?? all.find((f) => name.test(f.name)))?.name;
    const wanted: [string | undefined, FolderLabel][] = [
      ["INBOX", "INBOX"], [pick(/\\Sent\b/i, /(^|[./])Sent$/i), "SENT"], [pick(/\\Junk\b/i, /(^|[./])(Junk|Spam)$/i), "SPAM"],
    ];
    const keys: string[] = [], notes: string[] = [];
    const next: Record<string, ImapCursor> = {};
    for (const [name, label] of wanted) {
      if (!name || this.folders.has(name)) continue;
      const { validity, newest } = await this.examine(name);
      this.folders.set(name, { label, validity });
      const c = cursor[name];
      let uids: number[] = [];
      if (!c) {
        notes.push(`${name}: first read, starting after the newest message (UID ${newest})`);
      } else if (c.validity === validity) {
        uids = (await this.search(`UID ${c.uid + 1}:*`)).filter((u) => u > c.uid);   // "n:*" always includes the last one
      } else {
        const day = `${since.getUTCDate()}-${MONTHS[since.getUTCMonth()]}-${since.getUTCFullYear()}`;
        uids = await this.search(`SINCE ${day}`);
        notes.push(`${name}: the server renumbered its messages, so read again from ${day}`);
      }
      next[name] = { validity, uid: uids.reduce((a, b) => Math.max(a, b), c?.validity === validity ? c.uid : newest) };
      keys.push(...uids.map((u) => `${name}|${validity}|${u}`));
    }
    return { keys, next, notes };
  }

  folderOf(key: string): string {
    return key.slice(0, key.lastIndexOf("|", key.lastIndexOf("|") - 1));
  }

  // One message by its key, in the shape gmail.ts gives (see parseRaw); null when it is gone (deleted, or its
  // folder renumbered since). Call news() first: it opens the folders.
  async read(key: string): Promise<ParsedMessage | null> {
    const b = key.lastIndexOf("|"), a = key.lastIndexOf("|", b - 1);
    const folder = key.slice(0, a), validity = Number(key.slice(a + 1, b)), uid = Number(key.slice(b + 1));
    const f = this.folders.get(folder);
    if (!f || f.validity !== validity || !Number.isInteger(uid)) return null;
    if (this.current !== folder && (await this.examine(folder)).validity !== validity) return null;
    const res = await this.ask(`UID FETCH ${uid} (UID INTERNALDATE BODY.PEEK[HEADER] BODY.PEEK[TEXT]<0.${MAX_TEXT}>)`, "fetch");
    const r = res.find((x) => /^\* \d+ FETCH /i.test(x.text) && Number(x.text.match(/[( ]UID (\d+)[ )]/i)?.[1]) === uid);
    if (!r) return null;
    const literal = (re: RegExp) => r.literals[Number(r.text.match(re)?.[1])] ?? new Uint8Array(0);
    const head = literal(/BODY\[HEADER\] \{#(\d+)\}/i), body = literal(/BODY\[TEXT\](?:<\d+>)? \{#(\d+)\}/i);
    const raw = new Uint8Array(head.length + body.length);
    raw.set(head);
    raw.set(body, head.length);
    return parseRaw(raw, key, f.label, r.text.match(/INTERNALDATE "([^"]+)"/i)?.[1]);
  }

  async close() {
    try { await this.w.write(`r${++this.tag} LOGOUT\r\n`); } catch { /* closing anyway */ }
    this.w.close();
  }
}

// ---------------------------------------------------------------- a fetched message, parsed as gmail.ts does
// Bytes as a string of char codes 0 to 255 and back: exact for every byte (a "latin1" TextDecoder is windows-1252).
function binary(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}
function octets(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
  return out;
}
function decodeText(bytes: Uint8Array, charset?: string): string {
  try {
    return new TextDecoder(charset?.trim() || "utf-8").decode(bytes);
  } catch {
    return dec.decode(bytes);   // a charset the runtime does not know: read it as UTF-8
  }
}
function unBase64(s: string): Uint8Array {
  let t = s.replace(/[^A-Za-z0-9+/]/g, "");
  if (t.length % 4 === 1) t = t.slice(0, -1);
  return octets(atob(t + "=".repeat((4 - (t.length % 4)) % 4)));
}
function unQuotedPrintable(s: string): Uint8Array {
  const t = s.replace(/=\r?\n/g, "");
  const out = new Uint8Array(t.length);
  let n = 0;
  for (let i = 0; i < t.length; i++) {
    const hex = t[i] === "=" ? t.slice(i + 1, i + 3) : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      out[n++] = parseInt(hex, 16);
      i += 2;
    } else {
      out[n++] = t.charCodeAt(i) & 255;
    }
  }
  return out.subarray(0, n);
}
// Encoded words in a header (=?UTF-8?B?...?=, =?ISO-8859-1?Q?...?=) as text, as the Gmail API gives headers; the space
// between two encoded words goes.
function decodeWords(v: string): string {
  return v.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g, (all, cs: string, kind: string, data: string) => {
    try {
      const bytes = kind.toUpperCase() === "B" ? unBase64(data) : unQuotedPrintable(data.replace(/_/g, " "));
      return decodeText(bytes, cs.replace(/\*.*$/, ""));
    } catch {
      return all;
    }
  });
}
// Header lines with folded lines joined, names in lower case, the first copy of each kept (as gmail.ts does: the
// receiving server puts its own Authentication-Results on top).
function headerMap(head: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    const k = line.slice(0, i).trim().toLowerCase();
    if (i > 0 && !Object.hasOwn(out, k)) out[k] = decodeWords(line.slice(i + 1).trim());
  }
  return out;
}
// "text/plain; charset=utf-8" as its type and parameters (names in lower case, quotes taken off).
function contentType(v?: string): { type: string; params: Record<string, string> } {
  const [type, ...rest] = (v || "text/plain").split(";");
  const params: Record<string, string> = {};
  for (const p of rest) {
    const i = p.indexOf("=");
    if (i > 0) params[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return { type: type.trim().toLowerCase(), params };
}
// A message or a part as its header text and its body (both still raw bytes as char codes).
function splitPart(s: string): { head: string; body: string } {
  const lead = s.match(/^\r?\n/);
  if (lead) return { head: "", body: s.slice(lead[0].length) };
  const gap = /\r?\n\r?\n/.exec(s);
  return gap ? { head: s.slice(0, gap.index), body: s.slice(gap.index + gap[0].length) } : { head: s, body: "" };
}
// The parts of a multipart body. A message cut off at MAX_TEXT keeps the parts that arrived.
function subParts(body: string, boundary: string): string[] {
  const parts: string[] = [];
  let cur: string[] | null = null;
  for (const line of body.split(/\r?\n/)) {
    const t = line.trimEnd();
    if (t === `--${boundary}--`) {
      if (cur) parts.push(cur.join("\r\n"));
      return parts;
    }
    if (t === `--${boundary}`) {
      if (cur) parts.push(cur.join("\r\n"));
      cur = [];
      continue;
    }
    cur?.push(line);
  }
  if (cur) parts.push(cur.join("\r\n"));
  return parts;
}

interface Texts { plain?: string; html?: string; report?: string }

// The first plain-text part, the first HTML part and a bounce's delivery report; attachments are left out.
function collect(headers: Record<string, string>, body: string, out: Texts, depth = 0) {
  const { type, params } = contentType(headers["content-type"]);
  if (type.startsWith("multipart/")) {
    if (!params.boundary || depth > 8) return;
    for (const p of subParts(body, params.boundary)) {
      const part = splitPart(p);
      collect(headerMap(decodeText(octets(part.head))), part.body, out, depth + 1);
    }
    return;
  }
  const slot: keyof Texts | null = type === "text/plain" ? "plain" : type === "text/html" ? "html"
    : type === "message/delivery-status" ? "report" : null;
  if (!slot || out[slot] !== undefined || /^\s*attachment/i.test(headers["content-disposition"] ?? "")) return;
  const cte = (headers["content-transfer-encoding"] ?? "").trim().toLowerCase();
  out[slot] = decodeText(cte === "base64" ? unBase64(body) : cte === "quoted-printable" ? unQuotedPrintable(body) : octets(body), params.charset);
}

// IMAP INTERNALDATE ("17-Oct-2026 02:44:25 +0530") as ISO; undefined when it can't be read.
function arrivedAt(s?: string): string | undefined {
  const m = s?.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/);
  const month = MONTHS.findIndex((x) => x.toLowerCase() === m?.[2].toLowerCase());
  if (!m || month < 0) return undefined;
  const offset = (Number(m[8]) * 60 + Number(m[9])) * 60e3 * (m[7] === "-" ? -1 : 1);
  return new Date(Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - offset).toISOString();
}

// A fetched message in the ParsedMessage shape gmail.ts produces, so check-inbox treats both alike. id is the
// Message-ID (the same email in two of our mailboxes is one email); threadId the first Message-ID of its References
// chain (IMAP has no thread ids); labelIds the folder (INBOX, SENT or SPAM); internalDate when the server got it.
function parseRaw(raw: Uint8Array, key: string, label: FolderLabel, arrived?: string): ParsedMessage {
  const { head, body } = splitPart(binary(raw));
  const headers = headerMap(decodeText(octets(head)));
  const texts: Texts = {};
  collect(headers, body, texts);
  const text = texts.plain ?? (texts.html ? htmlToText(texts.html) : "");
  const fromRaw = headers["from"] ?? "";
  const firstId = (v?: string) => v?.match(/<[^<>\s]+>/)?.[0];
  const own = firstId(headers["message-id"]);
  const dated = Date.parse(headers["date"] ?? "");
  return {
    id: own ?? `imap:${key}`,
    threadId: firstId(headers["references"]) ?? firstId(headers["in-reply-to"]) ?? own ?? `imap:${key}`,
    labelIds: [label],
    from: (fromRaw.match(/<([^>]+)>/)?.[1] ?? fromRaw).trim().toLowerCase(),
    subject: headers["subject"] ?? "",
    body: ownText(text),
    rawBody: texts.report ? `${text}\n${texts.report}` : text,   // the report names the address a bounce failed for
    headers,
    internalDate: arrivedAt(arrived) ?? new Date(Number.isNaN(dated) ? Date.now() : dated).toISOString(),
  };
}

// ---------------------------------------------------------------- the message
// RFC 2047 encoded words of at most 75 characters that never split a character.
function encodeHeader(v: string): string {
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const words: string[] = [];
  let chunk = "";
  for (const ch of v) {
    if (enc.encode(chunk + ch).length > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((x) => `=?UTF-8?B?${b64(enc.encode(x))}?=`).join("\r\n ");
}
function base64Lines(s: string): string {
  return (b64(enc.encode(s)).match(/.{1,76}/g) ?? []).join("\r\n");
}

export interface SmtpOutgoing {
  from: string; fromName?: string | null; to: string; cc?: string[]; subject: string; body: string;
  html?: string; inReplyTo?: string; references?: string;
}
// Same layout as the Gmail sends: plain text first, then the HTML copy (signature in Gmail's signature block).
// Returns the raw message and the Message-ID it carries (follow-ups point at it to stay in the thread).
export function buildMessage(m: SmtpOutgoing): { raw: string; messageId: string } {
  const domain = m.from.split("@")[1];
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const boundary = `outreach_${crypto.randomUUID().replace(/-/g, "")}`;
  const headers = [
    `From: ${m.fromName ? `${encodeHeader(m.fromName)} <${m.from}>` : m.from}`,
    `To: ${m.to}`,
    ...(m.cc?.length ? [`Cc: ${m.cc.join(", ")}`] : []),
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  if (m.inReplyTo) headers.push(`In-Reply-To: ${m.inReplyTo}`, `References: ${m.references ?? m.inReplyTo}`);
  const part = (type: string, content: string) =>
    `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(content.replace(/\r?\n/g, "\r\n"))}\r\n`;
  const raw = `${headers.join("\r\n")}\r\n\r\n` + part("text/plain", m.body) + part("text/html", m.html ?? toHtml(m.body)) + `--${boundary}--\r\n`;
  return { raw, messageId };
}
