// The daily plan email to the owner: what will go out, from which account, when, and every email in full,
// with one link to the approval page. Internal only, so it may use HTML layout (rule 7 is for outreach).

export interface PlanItem {
  id: string; account: string; account_name: string | null; lead_email: string; lead_name: string | null;
  company: string; time_zone: string; step: number; ist_time: string; local_time: string;
  subject: string; body: string; status: string;
}
export interface Skipped { email: string; step: number; kind: "skip" | "wait" | "closed"; reason: string }
export interface Plan {
  plan_label: string; first_send_ist: string | null; status: string;
  summary: { items?: number; follow_ups?: number; new_leads?: number };
  items: PlanItem[]; skipped: Skipped[];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const city = (tz: string) => tz.split("/").pop()!.replace(/_/g, " ");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function byAccount(items: PlanItem[]) {
  const groups = new Map<string, PlanItem[]>();
  for (const it of items) groups.set(it.account, [...(groups.get(it.account) ?? []), it]);
  return groups;
}

// The plan reads account by account, then region by region (20 Oct).
const REGIONS: [RegExp, string][] = [
  [/^Europe\/|^Atlantic\/(Reykjavik|Canary|Madeira|Azores)/, "Europe"],
  [/^America\/(Sao_Paulo|Argentina|Santiago|Bogota|Lima|Caracas|Asuncion|Montevideo|La_Paz|Guayaquil)/, "South America"],
  [/^America\//, "North and Central America"],
  [/^Asia\/(Kolkata|Calcutta)$/, "India"],
  [/^Asia\/(Dubai|Riyadh|Qatar|Bahrain|Kuwait|Muscat|Jerusalem|Tel_Aviv|Amman|Beirut|Baghdad|Tehran)$/, "Middle East"],
  [/^Asia\//, "Asia"],
  [/^Australia\/|^Pacific\/Auckland$/, "Australia and New Zealand"],
  [/^Africa\//, "Africa"],
];
const region = (tz: string) => (REGIONS.find(([re]) => re.test(tz)) ?? [null, "Other"])[1];
// Items arrive in send order (plan_for_approval sorts by send_at); times read "Wed 13:30", so never sort them as text.
function byRegion(items: PlanItem[]) {
  const groups = new Map<string, PlanItem[]>();
  for (const it of items) {
    const r = region(it.time_zone);
    groups.set(r, [...(groups.get(r) ?? []), it]);
  }
  return groups;
}
const mix = (items: PlanItem[]) => {
  const nNew = items.filter((i) => i.step === 1).length, nFu = items.length - nNew;
  return [nNew ? `${nNew} new` : "", nFu ? plural(nFu, "follow-up") : ""].filter(Boolean).join(" + ");
};
const span = (items: PlanItem[]) =>
  items.length > 1 ? `${items[0].ist_time} to ${items[items.length - 1].ist_time} IST` : `${items[0].ist_time} IST`;

// What did not make it into the plan. Removed (never sent) and closed leads one by one; leads waiting for room as a count.
function leftOut(skipped: Skipped[]) {
  const removed = skipped.filter((k) => k.kind === "skip");
  const closed = skipped.filter((k) => k.kind === "closed");
  const waits = skipped.filter((k) => k.kind === "wait");
  const why = (r: string) => r.replace(/^daily cap of \d+ reached$/, "the day is full").replace(/^follow-up limit of \d+ reached$/, "no follow-up room")
    .replace(/^new lead limit of \d+ reached$/, "no new-lead room").replace(/^no free slot in the send window$/, "no free time slot")
    .replace(/^its account is /, "account ");
  const count = (keys: string[]) => {
    const m = new Map<string, number>();
    for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m].map(([k, n]) => `${k}: ${n}`).join(", ");
  };
  const waitLine = waits.length
    ? `${plural(waits.length, "lead")} wait for room and come back in the next plan (${count(waits.map((k) => `Email ${k.step}`))}; ${count(waits.map((k) => why(k.reason)))}).`
    : "";
  return { removed, closed, waitLine };
}

// health.problems need the owner (a red box on top); health.notes are what today brought (the leads file).
export interface Health { problems: string[]; notes: string[] }

export function composePlanEmail(plan: Plan, link: string, health: Health = { problems: [], notes: [] }) {
  const n = plan.items.length;
  const s = plan.summary;
  const counts = `${plural(n, "email")} (${plural(s.follow_ups ?? 0, "follow-up")}, ${plural(s.new_leads ?? 0, "new lead")})`;
  const subject = n
    ? `Send plan for ${plan.plan_label}: ${plural(n, "email")}, approve before ${plan.first_send_ist} IST`
    : `Send plan for ${plan.plan_label}: nothing to send${health.problems.length ? ", please check" : ""}`;
  const groups = byAccount(plan.items);
  const { removed, closed, waitLine } = leftOut(plan.skipped);

  // ---------------------------------------------------------------- plain text
  const t: string[] = ["Hi,", ""];
  if (health.problems.length) t.push("PLEASE CHECK", ...health.problems.map((h) => `  ${h}`), "");
  if (health.notes.length) t.push(...health.notes, "");
  if (n) {
    t.push(`The send plan for ${plan.plan_label} is ready: ${counts}.`,
           `The first one goes at ${plan.first_send_ist} IST. Nothing is sent until you approve:`, link, "",
           "On that page you can remove any email first.", "");
    for (const [account, items] of groups) {
      t.push(`${items[0].account_name ?? account} (${account}): ${plural(items.length, "email")}, ${mix(items)}`);
      for (const [reg, list] of byRegion(items)) {
        t.push(`  ${reg}: ${mix(list)}, ${span(list)}`);
        for (const it of list) {
          t.push(`    ${it.ist_time} IST (${it.local_time} ${city(it.time_zone)})  ${it.lead_name ?? it.lead_email}, ${it.company}  ${it.step === 1 ? "new, Email 1" : `follow-up, Email ${it.step}`}  ${it.subject}`);
        }
      }
      t.push("");
    }
  } else {
    t.push(`Nothing to send in the plan for ${plan.plan_label}.`, "");
  }
  if (removed.length) {
    t.push(`Removed, never sent (${removed.length})`);
    for (const k of removed) t.push(`  ${k.email} (Email ${k.step}): ${k.reason}`);
    t.push("");
  }
  if (closed.length) {
    t.push(`Sequence ended (${closed.length})`);
    for (const k of closed) t.push(`  ${k.email} (Email ${k.step}): ${k.reason}`);
    t.push("");
  }
  if (waitLine) t.push(waitLine, "");
  if (n) {
    t.push("Every email in full", "");
    for (const it of plan.items) {
      t.push(`[Email ${it.step} · ${it.ist_time} IST · from ${it.account_name ?? it.account} to ${it.lead_name ?? ""} <${it.lead_email}>]`,
             `Subject: ${it.subject}`, "", it.body, "", "");
    }
  }

  // ---------------------------------------------------------------- HTML
  const muted = "color:#6b6b66";
  const h: string[] = [`<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45;color:#1d1d1b">`,
                       `<p>Hi,</p>`];
  if (health.problems.length) {
    h.push(`<div style="border:1px solid #e0b4a8;background:#fbf1ee;border-radius:8px;padding:10px 12px;margin:10px 0">`,
           `<b>Please check</b><ul style="margin:6px 0 0;padding-left:18px">${health.problems.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`);
  }
  for (const note of health.notes) h.push(`<p style="${muted}">${esc(note)}</p>`);
  if (n) {
    h.push(`<p>The send plan for <b>${esc(plan.plan_label)}</b> is ready: <b>${esc(counts)}</b>.`,
           ` The first one goes at <b>${esc(plan.first_send_ist ?? "")} IST</b>. Nothing is sent until you approve.</p>`,
           `<p><a href="${esc(link)}" style="display:inline-block;background:#1f6f43;color:#ffffff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold">Review and approve</a></p>`,
           `<p style="${muted}">On that page you can remove any email first.</p>`);
    for (const [account, items] of groups) {
      h.push(`<h3 style="margin:22px 0 6px">${esc(items[0].account_name ?? account)} · ${plural(items.length, "email")} · ${esc(mix(items))}</h3>`,
             `<div style="${muted};font-size:12px">${esc(account)}</div>`,
             `<table cellpadding="6" style="border-collapse:collapse;font-size:13px;margin-top:6px">`,
             `<tr style="text-align:left;${muted}"><th>IST</th><th>Their time</th><th>Lead</th><th>Email</th><th>Subject</th></tr>`);
      for (const [reg, list] of byRegion(items)) {
        h.push(`<tr style="background:#f4f4f1"><td colspan="5"><b>${esc(reg)}</b> · ${esc(mix(list))} · ${esc(span(list))}</td></tr>`);
        for (const it of list) {
          h.push(`<tr style="border-top:1px solid #e4e3df;vertical-align:top"><td>${esc(it.ist_time)}</td>`,
                 `<td>${esc(it.local_time)} ${esc(city(it.time_zone))}</td>`,
                 `<td>${esc(it.lead_name ?? it.lead_email)}<br><span style="${muted}">${esc(it.company)}</span></td>`,
                 `<td>${it.step === 1 ? "New · 1" : `Follow-up · ${it.step}`}</td><td>${esc(it.subject)}</td></tr>`);
        }
      }
      h.push(`</table>`);
    }
  } else {
    h.push(`<p>Nothing to send in the plan for <b>${esc(plan.plan_label)}</b>.</p>`);
  }
  if (removed.length) {
    h.push(`<h3 style="margin:22px 0 6px">Removed, never sent · ${removed.length}</h3><ul style="padding-left:18px">`);
    for (const k of removed) h.push(`<li>${esc(k.email)} (Email ${k.step}): ${esc(k.reason)}</li>`);
    h.push(`</ul>`);
  }
  if (closed.length) {
    h.push(`<h3 style="margin:22px 0 6px">Sequence ended · ${closed.length}</h3><ul style="padding-left:18px">`);
    for (const k of closed) h.push(`<li>${esc(k.email)} (Email ${k.step}): ${esc(k.reason)}</li>`);
    h.push(`</ul>`);
  }
  if (waitLine) h.push(`<p style="${muted}">${esc(waitLine)}</p>`);
  if (n) {
    h.push(`<h3 style="margin:22px 0 6px">Every email in full</h3>`);
    for (const it of plan.items) {
      h.push(`<div style="border:1px solid #e4e3df;border-radius:8px;padding:10px 12px;margin:10px 0">`,
             `<div style="${muted};font-size:12px">Email ${it.step} · ${esc(it.ist_time)} IST · from ${esc(it.account_name ?? it.account)} to ${esc(it.lead_name ?? "")} &lt;${esc(it.lead_email)}&gt;</div>`,
             `<div style="font-weight:bold;margin:4px 0">${esc(it.subject)}</div>`,
             `<div style="white-space:pre-wrap">${esc(it.body)}</div></div>`);
    }
  }
  h.push(`</div>`);
  return { subject, text: t.join("\n"), html: h.join("\n") };
}
