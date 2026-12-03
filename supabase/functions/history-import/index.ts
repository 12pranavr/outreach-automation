// The "already emailed" list, built from a Gmail account's Sent folder: every address the team ever wrote to goes into
// suppression (reason emailed_history), so research never adds someone who was emailed before. That reason blocks new
// leads only; follow-ups and replies in existing conversations go on (see plan_block_reason).
// Admin only (x-admin-key). Reads message headers (To, Cc, Bcc) only; writes only the suppression table.
// POST {"account": "<gmail address>", "pageToken"?: "..."}: one page of up to 250 sent messages per call; call again
// with the returned nextPageToken until it is null.
import { db } from "../_shared/db.ts";
import { accessTokenFor, gmail } from "../_shared/gmail.ts";

const EMAIL = /[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
// Our own addresses: the company domain, the main Gmail and the owner's inbox (with +tags), the expert, mail robots.
const INTERNAL = /@yourcompany\.com$|^(main|owner)(\+[^@]*)?@example\.com$|^expert@example\.com$|^(mailer-daemon|postmaster|no-?reply)@/i;

// deno-lint-ignore no-explicit-any
async function headers(token: string, id: string): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await gmail(token, `/messages/${id}?format=metadata&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Bcc`);
    } catch (e) {
      // Gmail allows about 50 reads a second per mailbox: wait and retry when it says slow down.
      if (attempt >= 4 || !/ (429|5\d\d): |Quota exceeded|rateLimitExceeded/.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
    }
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST" || req.headers.get("x-admin-key") !== Deno.env.get("ADMIN_KEY")) {
    return new Response("forbidden", { status: 403 });
  }
  const { account, pageToken } = await req.json().catch(() => ({}));
  const { data: accounts } = await db.from("accounts").select("id, email, provider");
  const acc = (accounts ?? []).find((a) => a.email === account && a.provider === "gmail");
  if (!acc) return Response.json({ error: `no Gmail account ${account}` }, { status: 400 });
  const ours = new Set((accounts ?? []).map((a) => String(a.email).toLowerCase()));

  try {
    const token = await accessTokenFor(acc.id);
    const list = await gmail(token, `/messages?q=${encodeURIComponent("in:sent")}&maxResults=250` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""));
    const ids: string[] = (list.messages ?? []).map((m: { id: string }) => m.id);

    const first = new Map<string, string>();   // address -> earliest date seen
    for (let i = 0; i < ids.length; i += 4) {
      if (i) await new Promise((r) => setTimeout(r, 150));   // stay well under Gmail's per-second limit
      await Promise.all(ids.slice(i, i + 4).map(async (id) => {
        const m = await headers(token, id);
        const day = new Date(Number(m.internalDate)).toISOString().slice(0, 10);
        for (const h of m.payload?.headers ?? []) {
          if (!/^(to|cc|bcc)$/i.test(h.name)) continue;
          for (const raw of String(h.value).match(EMAIL) ?? []) {
            const a = raw.toLowerCase();
            if (ours.has(a) || INTERNAL.test(a)) continue;
            if (!first.has(a) || first.get(a)! > day) first.set(a, day);
          }
        }
      }));
    }

    const rows = [...first].map(([value, day]) => ({
      value, value_type: "email", reason: "emailed_history", note: `emailed from ${acc.email} (seen ${day})`,
    }));
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from("suppression")
        .upsert(rows.slice(i, i + 500), { onConflict: "value,reason", ignoreDuplicates: true });
      if (error) throw new Error(`suppression: ${error.message}`);
    }
    return Response.json({ account: acc.email, messages: ids.length, addresses: rows.length, nextPageToken: list.nextPageToken ?? null });
  } catch (e) {
    return Response.json({ account: acc.email, error: String(e) }, { status: 500 });
  }
});
