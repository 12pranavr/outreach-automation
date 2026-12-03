// The Muse API: how Muse (the research agent in the cloud) hands leads to the outreach system. It can check, test, add
// leads and read what happened to them. It can never send, approve or change anything else: sending stays with the
// daily plan that the owner approves. Auth: header "x-api-key" with the MUSE_API_KEY secret (rotate by changing it).
//   POST /muse-api/check   {"leads": [{"email", "company"}]}          -> [{email, company, ok, reason}]
//   POST /muse-api/leads   {"date"?: "YYYY-MM-DD", "dry_run"?: true, "leads": [...]}
//        leads use the file columns: first_name, email, company, brand, model, month, variant (standard, upcoming,
//        importer, distributor), country, time_zone (IANA), full_name, title, note. Each row is checked on its own and
//        listed as added or left out with the reason; sending the same lead twice is safe ("already a lead").
//        dry_run: everything is checked and each accepted lead's Email 1 is shown, then nothing is kept.
//   POST /muse-api/status  {"since": ISO time, "emails"?: [...]}       -> each lead's state and its events since then
// At most 300 leads per call.
import { db } from "../_shared/db.ts";

const MAX = 300;

function sameKey(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

// Every call leaves a line in heartbeats ('muse-api-calls'): the last 20 calls with time, path and outcome, so
// "is Muse connected?" has an answer (wrong keys included).
async function logCall(route: string, status: number, note = "") {
  try {
    const { data } = await db.from("heartbeats").select("detail").eq("worker", "muse-api-calls").maybeSingle();
    const calls = [{ at: new Date().toISOString(), route, status, note }, ...((data?.detail?.calls as unknown[]) ?? [])].slice(0, 20);
    await db.from("heartbeats").upsert({ worker: "muse-api-calls", last_seen_at: new Date().toISOString(), detail: { calls } });
  } catch (_) { /* logging never blocks a call */ }
}

Deno.serve(async (req) => {
  const path = new URL(req.url).pathname.split("/").filter(Boolean).pop() ?? "";
  if (!sameKey(req.headers.get("x-api-key") ?? "", Deno.env.get("MUSE_API_KEY") ?? "")) {
    await logCall(path, 401, req.headers.get("x-api-key") ? "wrong key" : "no key");
    return json({ error: "unauthorized" }, 401);
  }
  const res = await handle(req);
  await logCall(path, res.status, req.headers.get("content-length") ? `${req.headers.get("content-length")} bytes` : "");
  return res;
});

async function handle(req: Request): Promise<Response> {
  if (req.method !== "POST") return json({ error: "use POST" }, 405);
  const route = new URL(req.url).pathname.split("/").filter(Boolean).pop();
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return json({ error: "the body must be JSON" }, 400);

  try {
    if (route === "check") {
      const items = Array.isArray(body.leads) ? body.leads.slice(0, MAX) : [];
      const { data, error } = await db.rpc("muse_check", { p_items: items });
      if (error) throw error;
      return json({ results: data });
    }
    if (route === "leads") {
      const leads = Array.isArray(body.leads) ? body.leads : [];
      if (!leads.length) return json({ error: "no leads" }, 400);
      if (leads.length > MAX) return json({ error: `at most ${MAX} leads per call` }, 400);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date ?? ""))
        ? body.date : new Date(Date.now() + 330 * 60e3).toISOString().slice(0, 10);   // today in India
      if (body.dry_run) {
        const { data, error } = await db.rpc("muse_preview", { p_rows: leads, p_file_date: date });
        if (error) throw error;
        return json({ dry_run: true, ...data });
      }
      const { data, error } = await db.rpc("import_leads", { p_rows: leads, p_file_date: date, p_source: "muse" });
      if (error) throw error;
      await db.from("heartbeats").upsert({ worker: "muse-api", last_seen_at: new Date().toISOString(),
        detail: { date, sent: leads.length, added: data.added, left_out: data.skipped?.length ?? 0 } });
      return json({ date, added: data.added, added_leads: (data.added_leads ?? []).map((a: { email: string }) => a.email),
        left_out: data.skipped, next: "they go out in the daily plan the owner approves" });
    }
    if (route === "status") {
      const since = Date.parse(String(body.since ?? "")) ? new Date(body.since).toISOString() : new Date(Date.now() - 864e5).toISOString();
      const emails = Array.isArray(body.emails) ? body.emails.slice(0, MAX).map((e: string) => String(e).toLowerCase()) : null;
      const { data, error } = await db.rpc("muse_status", { p_since: since, p_emails: emails });
      if (error) throw error;
      return json({ since, leads: data });
    }
    return json({ error: "unknown path; use /check, /leads or /status" }, 404);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : (e as { message?: string }).message ?? String(e) }, 500);
  }
}
