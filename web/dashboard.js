// Outreach dashboard: overview, leads, one CRM per account (with the follow-up sheet), pipeline,
// today's sends, replies and AI Conversion (the leads who replied, handed to the AI, plus its knowledge base).
// Everything comes from dashboard(key) and ai_conversion(key) (and dashboard_lead for one lead's history) through the
// publishable key; it refreshes every minute. The only thing it writes is the knowledge base (kb_add, kb_remove).
// ?demo shows made-up sample data.
(() => {
  "use strict";

  const CFG = window.OUTREACH;
  const KEY_STORE = "outreach_dashboard_key";
  const PERIOD_STORE = "outreach_dashboard_period";
  const IST = "Asia/Kolkata";
  const REFRESH_MS = 60000;
  const PAGE_SIZE = 20;
  const SERIES = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181"];   // dataviz dark steps, validated
  const ACCOUNT_TINTS = ["#8ea8ff", "#f2a46a", "#f3dd78", "#8fe0a6", "#c4bdff", "#f2a3c4", "#9fd8f2", "#e8c79a", "#b8e08f"];
  const DEAL_COLUMNS = { "Replied": 30, "Interested": 31, "Loom sent": 32, "Call booked": 33, "Proposal sent": 34, "Won": 40 };

  const S = {
    key: null, demo: false, data: null, route: { name: "overview", param: null },
    period: 30, loading: false, error: null, updatedAt: null,
    leadsUI: { q: "", group: null, account: "", stage: "", sort: "activity", page: 1 },
    crmUI: { tab: "sheet", q: "", filter: "all" },
    pipeUI: { account: "" }, repliesUI: { filter: "all" },
    ai: null, aiUI: { tab: "handles", filter: "all", q: "" }, notes: null,
    kbDraft: { kind: "video", title: "", url: "", brand: "", body: "" }, kbBusy: false, kbMsg: null,
    kbOpen: new Set(), kbBodies: new Map(),
    redraws: [], drawerId: null,
  };
  try { S.period = Number(localStorage.getItem(PERIOD_STORE)) === 7 ? 7 : 30; } catch (e) { /* storage blocked */ }

  // ---------------------------------------------------------------- DOM helpers
  const SVGNS = "http://www.w3.org/2000/svg";
  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    setAttrs(n, attrs);
    add(n, kids);
    return n;
  }
  function s(tag, attrs, ...kids) {
    const n = document.createElementNS(SVGNS, tag);
    setAttrs(n, attrs);
    add(n, kids);
    return n;
  }
  function setAttrs(n, attrs) {
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") n.setAttribute("class", v);
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : String(v));
    }
  }
  function add(n, kids) {
    for (const k of kids.flat(Infinity)) {
      if (k == null || k === false || k === "") continue;
      n.append(k instanceof Node ? k : document.createTextNode(String(k)));
    }
  }
  const PATHS = {
    overview: "M20 13.5A8.5 8.5 0 1 1 10.5 4v9.5z|M13.5 2.5A8 8 0 0 1 21.5 10.5h-8z",
    leads: "M9 3h6v3H9z|M7 4.5H5V21h14V4.5h-2|M8.5 11h7|M8.5 15h5",
    accounts: "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z|M2 21v-1a6 6 0 0 1 12 0v1|M16 3.5a4 4 0 0 1 0 7.5|M22 21v-1a6 6 0 0 0-4-5.6",
    pipeline: "M4 4h4v16H4z|M10 4h4v11h-4z|M16 4h4v7h-4z",
    today: "M22 2 11 13|M22 2l-7 20-4-9-9-4z",
    replies: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    lock: "M5 11h14v10H5z|M8 11V7a4 4 0 0 1 8 0v4",
    search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z|M21 21l-4.3-4.3",
    refresh: "M21 12a9 9 0 1 1-2.6-6.4|M21 3v6h-6",
    arrow: "M7 17 17 7|M8 7h9v9",
    check: "M5 12.5l4.5 4.5L19 7.5",
    clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z|M12 7v5l3 2",
    circle: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10z",
    reply: "M9 14 4 9l5-5|M4 9h10a6 6 0 0 1 6 6v5",
    x: "M6 6l12 12|M18 6 6 18",
    left: "M15 18l-6-6 6-6",
    right: "M9 18l6-6-6-6",
    download: "M12 3v12|M7 10l5 5 5-5|M5 21h14",
    external: "M14 4h6v6|M20 4l-9 9|M18 14v6H4V6h6",
    alert: "M12 3 2 21h20z|M12 10v4|M12 17.5v.5",
    table: "M3 5h18v14H3z|M3 10h18|M9 5v14",
    waves: "M3 8c3-2.4 6 2.4 9 0s6-2.4 9 0|M3 12.5c3-2.4 6 2.4 9 0s6-2.4 9 0|M3 17c3-2.4 6 2.4 9 0s6-2.4 9 0",
    ai: "M11 3l1.9 5.1L18 10l-5.1 1.9L11 17l-1.9-5.1L4 10l5.1-1.9z|M19 14l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z",
    bell: "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9|M10.3 21a1.94 1.94 0 0 0 3.4 0",
  };
  function icon(name, size = 18, extra = {}) {
    const svg = s("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
      "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", ...extra });
    for (const d of PATHS[name].split("|")) svg.append(s("path", { d }));
    return svg;
  }

  // ---------------------------------------------------------------- formatting
  const fmtCache = new Map();
  function fmt(opts, tz = IST, locale = "en-GB") {
    const k = locale + tz + JSON.stringify(opts);
    if (!fmtCache.has(k)) fmtCache.set(k, new Intl.DateTimeFormat(locale, { timeZone: tz, ...opts }));
    return fmtCache.get(k);
  }
  const num = (n) => Number(n || 0).toLocaleString("en-IN");
  const istDate = (iso) => fmt({ year: "numeric", month: "2-digit", day: "2-digit" }, IST, "en-CA").format(new Date(iso));
  const dayLabel = (ymd) => fmt({ day: "numeric", month: "short" }, "UTC").format(new Date(ymd + "T00:00:00Z"));
  const weekdayLabel = (ymd) => fmt({ weekday: "short", day: "numeric", month: "short" }, "UTC").format(new Date(ymd + "T00:00:00Z"));
  const timeIn = (iso, tz = IST) => fmt({ hour: "2-digit", minute: "2-digit", hour12: false }, tz).format(new Date(iso));
  const fullIST = (iso) => fmt({ weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso)) + " IST";
  const city = (tz) => (tz || "").split("/").pop().replace(/_/g, " ");
  function addDays(ymd, n) {
    const d = new Date(ymd + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function whenShort(iso) {
    const d = istDate(iso), t = S.data ? S.data.meta.today : "";
    const prefix = d === t ? "Today" : d === addDays(t, 1) ? "Tomorrow" : fmt({ weekday: "short" }).format(new Date(iso));
    return `${prefix} ${timeIn(iso)}`;
  }
  function ago(iso) {
    if (!iso) return "";
    const sec = (Date.now() - new Date(iso).getTime()) / 1000;
    if (sec < 60) return "just now";
    if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
    if (sec < 7 * 86400) return `${Math.floor(sec / 86400)} d ago`;
    return dayLabel(istDate(iso));
  }
  function compact(n) {
    if (n < 1000) return String(n);
    const k = n / 1000;
    return (k >= 10 || Number.isInteger(k) ? Math.round(k) : k.toFixed(1)) + "K";
  }
  function niceTicks(max, count = 4) {
    const raw = Math.max(1, max) / count;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 5, 10].map((m) => m * p).find((m) => m >= raw) || 10 * p;
    const top = Math.max(step, Math.ceil(max / step) * step);
    const ticks = [];
    for (let v = 0; v <= top + 1e-9; v += step) ticks.push(Math.round(v));
    return ticks;
  }
  function inkFor(hex) {
    const c = hex.replace("#", "");
    const lin = (i) => { const v = parseInt(c.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const L = 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4);
    return L > 0.3 ? "#0b0b0b" : "#ffffff";
  }

  // ---------------------------------------------------------------- data
  async function rpc(fn, body) {
    const res = await fetch(`${CFG.supabaseUrl}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: CFG.publishableKey, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`server said ${res.status}`);
    return res.json();
  }

  // AI Conversion and the notifications have their own calls; a failure keeps the last numbers.
  async function loadAI() {
    if (S.demo) return;
    const [ai, notes] = await Promise.all([
      rpc("ai_conversion", { p_key: S.key }).catch(() => undefined),
      rpc("ai_conversion_notifications", { p_key: S.key }).catch(() => undefined),
    ]);
    if (ai !== undefined) S.ai = ai;
    if (notes !== undefined) S.notes = notes;
  }

  async function load() {
    if (S.loading) return;
    S.loading = true;
    paintUpdated();
    try {
      const [data] = S.demo
        ? [await (await fetch("/demo.json", { cache: "no-store" })).json()]
        : await Promise.all([rpc("dashboard", { p_key: S.key }), loadAI()]);
      if (!data) {
        forgetKey();
        renderLock("This dashboard link no longer works. Open the newest link you were sent.");
        return;
      }
      if (S.demo) { S.ai = data.ai || null; S.notes = data.notifications || []; }
      S.data = prepare(data);
      S.updatedAt = new Date();
      S.error = null;
    } catch (e) {
      S.error = "Could not refresh. Check the connection; showing the last numbers.";
    } finally {
      S.loading = false;
    }
    renderView();
    paintUpdated();
  }

  function prepare(d) {
    d.leads = d.leads || [];
    d.accounts = d.accounts || [];
    d.daily = d.daily || [];
    d.schedule = d.schedule || [];
    d.replies = d.replies || [];
    d.byId = new Map(d.leads.map((l) => [l.id, l]));
    d.accountIndex = new Map(d.accounts.map((a, i) => [a.email, i]));
    for (const l of d.leads) {
      l.sent = l.sent || {};
      l._next = nextInfo(l);
      l._search = [l.name, l.email, l.company, l.country, l.brand, l.model, l.account_name, l.col].join(" ").toLowerCase();
    }
    return d;
  }

  function nextInfo(l) {
    if (l.planned) return { kind: "planned", at: l.planned.send_at, step: l.planned.step, approved: l.planned.plan_status === "approved" };
    if ((l.status === "active" || l.status === "ooo") && l.next_due && l.step < (l.seq_len || 11)) return { kind: "due", date: l.next_due, step: l.step + 1 };
    if (l.status === "queued" || l.status === "waiting_approval") return { kind: "new", step: 1 };
    return null;
  }

  const isNew = (l) => l.status === "queued" || l.status === "waiting_approval";
  const isInSequence = (l) => l.status === "active" || l.status === "ooo";
  const isReplied = (l) => !!l.first_reply_at && l.stage !== "won";
  const isWon = (l) => l.stage === "won";

  function colColor(col) {
    if (col === "Won") return "var(--good)";
    if (col === "Bounced" || col === "Unsubscribed") return "var(--critical)";
    if (col === "Lost" || col === "Not interested") return "var(--serious)";
    if (["Interested", "Loom sent", "Call booked", "Proposal sent"].includes(col)) return "var(--s3)";
    if (col === "Replied") return "var(--s7)";
    if (col === "Out of office") return "var(--warning)";
    if (col && (col.startsWith("Email") || col === "Approved, not sent")) return "var(--s1)";
    return "var(--muted)";
  }
  const pill = (label, color) => h("span", { class: "pill" }, h("span", { class: "dot", style: `background:${color}` }), label);
  const stagePill = (l) => pill(l.col || l.stage, colColor(l.col));

  function nextText(l) {
    const n = l._next;
    if (!n) return h("span", { class: "muted" }, "None");
    if (n.kind === "planned") {
      return h("span", {}, `Email ${n.step}, ${whenShort(n.at)}`, n.approved ? null : h("div", { class: "cell-sub" }, "waiting for your approval"));
    }
    if (n.kind === "due") return h("span", {}, `Email ${n.step}, due ${dayLabel(n.date)}`);
    return h("span", { class: "ink2" }, "Email 1, next plan");
  }

  function periodStats(n) {
    const days = S.data.daily;
    const cur = days.slice(-n), prev = days.slice(-2 * n, -n);
    const sum = (arr, k) => arr.reduce((a, x) => a + (Number(x[k]) || 0), 0);
    return { days: cur, cur: (k) => sum(cur, k), prev: (k) => sum(prev, k) };
  }
  function delta(cur, prev, n, upIsGood = true) {
    const title = `Last ${n} days compared with the ${n} days before`;
    if (!prev) return h("span", { class: `delta ${cur ? "up" : "flat"}`, title }, cur ? "new" : "0%");
    const pct = ((cur - prev) / prev) * 100;
    const cls = Math.abs(pct) < 0.5 ? "flat" : (pct > 0) === upIsGood ? "up" : "down";
    return h("span", { class: `delta ${cls}`, title }, `${pct >= 0 ? "↑" : "↓"} ${Math.abs(pct).toFixed(1)}%`);
  }

  // ---------------------------------------------------------------- tooltip
  const tipEl = () => document.getElementById("tooltip");
  function showTip(evt, rows, title) {
    const t = tipEl();
    t.replaceChildren(...[title ? h("div", { class: "t-title", text: title }) : null,
      ...rows.map((r) => h("div", { class: "t-row" }, r.color ? h("span", { class: "key", style: `background:${r.color}` }) : null,
        h("b", { text: String(r.value) }), h("span", { class: "muted", text: r.label })))].filter(Boolean));
    t.classList.remove("hidden");
    const x = evt.clientX ?? 0, y = evt.clientY ?? 0;
    const w = t.offsetWidth, hgt = t.offsetHeight;
    t.style.left = Math.min(window.innerWidth - w - 8, Math.max(8, x + 14)) + "px";
    t.style.top = Math.max(8, y - hgt - 12) + "px";
  }
  function showTipAt(node, rows, title) {
    const r = node.getBoundingClientRect();
    showTip({ clientX: r.left + r.width / 2, clientY: r.top }, rows, title);
  }
  const hideTip = () => tipEl().classList.add("hidden");

  // ---------------------------------------------------------------- charts
  function roundedTop(x, y, w, hgt, r) {
    r = Math.min(r, w / 2, hgt);
    return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
  }

  // One series (emails sent per day), one axis. Tooltip per bar also shows replies and new leads.
  function barChart(days, key, label) {
    const box = h("div", { class: "chart" });
    const draw = () => {
      if (!box.isConnected) return;
      box.replaceChildren();
      const W = Math.max(260, box.clientWidth), H = 250, padL = 34, padR = 6, padT = 26, padB = 26;
      const pw = W - padL - padR, ph = H - padT - padB;
      const max = Math.max(0, ...days.map((x) => Number(x[key]) || 0));
      const ticks = niceTicks(max, 4), top = ticks[ticks.length - 1];
      const y = (v) => padT + ph - (v / top) * ph;
      const band = pw / Math.max(1, days.length);
      const bw = Math.min(24, Math.max(3, band * 0.62));
      const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", "aria-label": `${label} per day, last ${days.length} days` });
      const grid = s("g", { class: "grid" });
      for (const t of ticks) {
        grid.append(s("line", { x1: padL, x2: W - padR, y1: y(t), y2: y(t) }));
        svg.append(s("text", { x: padL - 8, y: y(t) + 4, "text-anchor": "end", class: "num" }, compact(t)));
      }
      svg.prepend(grid);
      svg.append(s("line", { class: "baseline", x1: padL, x2: W - padR, y1: y(0), y2: y(0) }));
      const every = Math.max(1, Math.ceil(days.length / Math.max(2, Math.floor(pw / 62))));
      let maxI = 0;
      days.forEach((x, i) => { if ((Number(x[key]) || 0) > (Number(days[maxI][key]) || 0)) maxI = i; });
      days.forEach((x, i) => {
        const v = Number(x[key]) || 0, cx = padL + band * i + band / 2;
        const bar = v > 0 ? s("path", { class: "bar", d: roundedTop(cx - bw / 2, y(v), bw, y(0) - y(v), 4) }) : null;
        if (bar) svg.append(bar);
        const rows = [{ value: num(v), label, color: SERIES[0] }, { value: num(x.replies), label: "replies" }, { value: num(x.new_leads), label: "new leads" }];
        const hit = s("rect", { class: "hit", x: padL + band * i, y: padT, width: band, height: ph, tabindex: 0, "aria-label": `${weekdayLabel(x.day)}: ${v} ${label.toLowerCase()}` });
        hit.addEventListener("pointermove", (e) => { showTip(e, rows, weekdayLabel(x.day)); if (bar) bar.style.filter = "brightness(1.25)"; });
        hit.addEventListener("pointerleave", () => { hideTip(); if (bar) bar.style.filter = ""; });
        hit.addEventListener("focus", () => showTipAt(hit, rows, weekdayLabel(x.day)));
        hit.addEventListener("blur", hideTip);
        svg.append(hit);
        if ((days.length - 1 - i) % every === 0) svg.append(s("text", { x: cx, y: H - 6, "text-anchor": "middle" }, dayLabel(x.day)));
      });
      const peak = Number(days[maxI] && days[maxI][key]) || 0;
      if (peak > 0) {
        const cx = padL + band * maxI + band / 2, txt = num(peak), tw = txt.length * 7 + 12;
        const lx = Math.min(W - padR - tw / 2, Math.max(padL + tw / 2, cx));
        svg.append(s("rect", { class: "val-bg", x: lx - tw / 2, y: y(peak) - 22, width: tw, height: 18, rx: 6 }),
          s("text", { class: "val-label num", x: lx, y: y(peak) - 9, "text-anchor": "middle" }, txt));
      }
      box.append(svg);
    };
    S.redraws.push(draw);
    requestAnimationFrame(draw);
    return box;
  }

  function arcPath(c, R, r, a0, a1) {
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (rad, a) => `${(c + rad * Math.cos(a)).toFixed(2)},${(c + rad * Math.sin(a)).toFixed(2)}`;
    return `M${p(R, a0)}A${R},${R} 0 ${large} 1 ${p(R, a1)}L${p(r, a1)}A${r},${r} 0 ${large} 0 ${p(r, a0)}Z`;
  }
  // Part to whole at a glance, five fixed slots at most; legend with counts, % on the larger segments.
  function donut(segs, centerLabel) {
    const total = segs.reduce((a, x) => a + x.value, 0);
    const C = 84, R = 80, r = 52, mid = (R + r) / 2;
    const svg = s("svg", { viewBox: "0 0 168 168", role: "img", "aria-label": `${centerLabel}: ` + segs.map((x) => `${x.label} ${x.value}`).join(", ") });
    const live = segs.filter((x) => x.value > 0);
    if (!total) {
      svg.append(s("circle", { cx: C, cy: C, r: mid, fill: "none", stroke: "var(--card-3)", "stroke-width": R - r }));
    } else if (live.length === 1) {
      svg.append(s("circle", { cx: C, cy: C, r: mid, fill: "none", stroke: live[0].color, "stroke-width": R - r }));
    } else {
      const gap = 2 / mid;
      let a0 = -Math.PI / 2;
      for (const x of segs) {
        if (!x.value) continue;
        const a = (x.value / total) * 2 * Math.PI;
        const path = s("path", { d: arcPath(C, R, r, a0 + gap / 2, a0 + a - gap / 2), fill: x.color, tabindex: 0 });
        const rows = [{ value: `${x.value} (${Math.round((100 * x.value) / total)}%)`, label: x.label, color: x.color }];
        path.addEventListener("pointermove", (e) => { showTip(e, rows); path.style.filter = "brightness(1.2)"; });
        path.addEventListener("pointerleave", () => { hideTip(); path.style.filter = ""; });
        path.addEventListener("focus", () => showTipAt(path, rows));
        path.addEventListener("blur", hideTip);
        svg.append(path);
        if (x.value / total >= 0.08) {
          const m = a0 + a / 2;
          svg.append(s("text", { x: (C + mid * Math.cos(m)).toFixed(1), y: (C + mid * Math.sin(m) + 3.5).toFixed(1), "text-anchor": "middle",
            fill: inkFor(x.color), "font-size": 10, "font-weight": 600, "pointer-events": "none", style: "fill:" + inkFor(x.color) },
            Math.round((100 * x.value) / total) + "%"));
        }
        a0 += a;
      }
    }
    svg.append(s("text", { x: C, y: C + 2, "text-anchor": "middle", style: "fill:var(--ink);font-size:24px;font-weight:700" }, num(total)),
      s("text", { x: C, y: C + 20, "text-anchor": "middle", style: "fill:var(--muted);font-size:11px" }, centerLabel));
    const legend = h("ul", { class: "legend" }, segs.map((x) => h("li", {},
      h("span", { class: "sw", style: `background:${x.color}` }), x.label,
      h("span", { class: "cnt" }, num(x.value)), h("span", { class: "pct" }, total ? Math.round((100 * x.value) / total) + "%" : "0%"))));
    return h("div", { class: "donut-wrap" }, svg, legend);
  }

  function tableToggle(rowsFn, columns) {
    const wrap = h("div");
    let open = false;
    const btn = h("button", { class: "chip-btn", "aria-expanded": "false", onclick: () => {
      open = !open;
      btn.setAttribute("aria-expanded", String(open));
      btn.textContent = open ? "Hide table" : "Table";
      wrap.replaceChildren(open ? h("table", { class: "table-view" },
        h("thead", {}, h("tr", {}, columns.map((c, i) => h("th", { class: i ? "n" : null }, c)))),
        h("tbody", {}, rowsFn().map((r) => h("tr", {}, r.map((v, i) => h("td", { class: i ? "n" : null }, v)))))) : "");
    } }, "Table");
    return { btn, wrap };
  }

  function meter(value, cap, label) {
    const pct = cap ? Math.min(100, (value / cap) * 100) : 0;
    return h("div", { class: "meter" },
      h("div", { class: "row" }, h("span", {}, label), h("span", { class: "num" }, `${value} of ${cap}`)),
      h("div", { class: "track", role: "meter", "aria-valuemin": 0, "aria-valuemax": cap, "aria-valuenow": value, "aria-label": label },
        h("div", { class: "fill", style: `width:${pct}%` })));
  }

  function accountStatus(a) {
    if (a.status === "active") return h("span", { class: "status-line" }, h("span", { class: "dot", style: "width:8px;height:8px;border-radius:50%;background:var(--good)" }), "Active");
    if (a.status === "paused") return h("span", { class: "status-line", title: a.paused_reason || "" }, icon("alert", 14, { style: "color:var(--critical)" }), "Paused");
    if (a.status === "pending_oauth") return h("span", { class: "status-line" }, icon("alert", 14, { style: "color:var(--warning)" }), "Not connected");
    return h("span", { class: "status-line muted" }, "Disabled");
  }
  const tint = (email) => ACCOUNT_TINTS[(S.data.accountIndex.get(email) ?? 0) % ACCOUNT_TINTS.length];
  const go = (path) => { location.hash = "#/" + path; };
  const onEnter = (fn) => (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fn(); } };

  // ---------------------------------------------------------------- shell
  const NAV = [
    { id: "overview", label: "Overview", icon: "overview" },
    { id: "leads", label: "Leads", icon: "leads" },
    { id: "accounts", label: "Accounts", icon: "accounts" },
    { id: "pipeline", label: "Pipeline", icon: "pipeline" },
    { id: "today", label: "Today", icon: "today" },
    { id: "replies", label: "Replies", icon: "replies" },
    { id: "ai", label: "AI Conversion", icon: "ai" },
  ];

  function renderShell() {
    const root = document.getElementById("root");
    const searchInput = h("input", { id: "global-search", type: "search", placeholder: "Search leads", "aria-label": "Search leads", autocomplete: "off" });
    searchInput.addEventListener("input", () => {
      S.leadsUI.q = searchInput.value;
      S.leadsUI.page = 1;
      if (S.route.name !== "leads") go("leads"); else renderView();
    });
    root.replaceChildren(h("div", { class: "shell" },
      h("aside", { class: "side" },
        h("div", { class: "logo", title: "Outreach" }, icon("waves", 30, { "stroke-width": 2.2, style: "color:var(--ink)" })),
        h("nav", { class: "nav", id: "nav", "aria-label": "Main" }, NAV.map((n) => h("button", { "data-id": n.id, "aria-label": n.label, onclick: () => go(n.id) },
          icon(n.icon, 20), h("span", { class: "tip", text: n.label })))),
        h("button", { class: "lock", "aria-label": "Sign out on this device", title: "Sign out on this device", onclick: signOut }, icon("lock", 18))),
      h("div", { class: "main" },
        h("header", { class: "top" },
          h("label", { class: "search" }, icon("search", 16, { style: "color:var(--muted)" }), searchInput),
          h("span", { class: "date", id: "today-label" }),
          h("span", { class: "spacer" }),
          h("span", { class: "updated", id: "updated" }),
          h("button", { class: "icon-btn bell", id: "bell", "aria-label": "Notifications", title: "Notifications", onclick: () => go("notifications") },
            icon("bell", 17), h("span", { class: "badge hidden", id: "bell-count" })),
          h("button", { class: "icon-btn", "aria-label": "Refresh now", title: "Refresh now", onclick: () => load() }, h("span", { id: "refresh-icon" }, icon("refresh", 16))),
          h("div", { class: "avatar", "aria-hidden": "true" }, "A")),
        h("div", { id: "notices" }),
        h("main", { id: "view" }, h("p", { class: "muted" }, "Loading the dashboard…")))));
  }

  function paintUpdated() {
    const u = document.getElementById("updated");
    const ri = document.getElementById("refresh-icon");
    if (ri) ri.className = S.loading ? "spin" : "";
    if (!u) return;
    u.replaceChildren(h("span", { class: "txt" }, S.updatedAt ? `Updated ${timeIn(S.updatedAt.toISOString())} IST, refreshes every minute` : "Loading"));
    const tl = document.getElementById("today-label");
    if (tl && S.data) tl.textContent = `Today, ${S.data.meta.today_label}`;
  }

  function renderView() {
    const view = document.getElementById("view");
    if (!view || !S.data) return;
    hideTip();
    // keep scroll positions and the focused field across refreshes
    const scrolls = [...view.querySelectorAll("[data-scroll-id]")].map((n) => [n.dataset.scrollId, n.scrollLeft, n.scrollTop]);
    const active = document.activeElement && view.contains(document.activeElement) ? document.activeElement : null;
    const focusId = active && active.dataset ? active.dataset.focusId : null;
    const caret = focusId && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
    const winY = window.scrollY;

    S.redraws = [];
    const r = S.route;
    let node;
    if (!S.data.meta.admin && r.name === "accounts") node = viewAccount(S.data.accounts[0] && S.data.accounts[0].email);
    else if (r.name === "leads") node = viewLeads();
    else if (r.name === "accounts") node = viewAccounts();
    else if (r.name === "account") node = viewAccount(r.param);
    else if (r.name === "pipeline") node = viewPipeline();
    else if (r.name === "today") node = viewToday();
    else if (r.name === "replies") node = viewReplies();
    else if (r.name === "ai") node = viewAI();
    else if (r.name === "notifications") node = viewNotifications();
    else node = viewOverview();
    view.replaceChildren(node);

    const notices = document.getElementById("notices");
    notices.replaceChildren(...[
      S.demo ? h("div", { class: "banner demo" }, "Sample data: made-up leads that show how the dashboard looks. Your real numbers appear when you open your private link.") : null,
      S.error ? h("div", { class: "banner bad" }, S.error) : null].filter(Boolean));

    for (const n of document.querySelectorAll("#nav button")) {
      const id = n.dataset.id, on = id === r.name || (id === "accounts" && r.name === "account")
        || (id === "overview" && !NAV.some((x) => x.id === r.name) && r.name !== "account" && r.name !== "notifications");
      n.classList.toggle("on", on);
      if (on) n.setAttribute("aria-current", "page"); else n.removeAttribute("aria-current");
    }
    for (const [id, x, y] of scrolls) {
      const n = view.querySelector(`[data-scroll-id="${id}"]`);
      if (n) { n.scrollLeft = x; n.scrollTop = y; }
    }
    if (focusId) {
      const n = view.querySelector(`[data-focus-id="${focusId}"]`);
      if (n) { n.focus(); if (caret && "setSelectionRange" in n) n.setSelectionRange(caret[0], caret[1]); }
    }
    window.scrollTo(0, winY);
    paintUpdated();
    paintBell();
  }

  // The bell in the top bar: how many things need the owner (open notifications plus AI drafts waiting for his OK).
  function needsYou() {
    const drafts = S.ai ? (S.ai.handles || []).filter((x) => x.draft && x.draft.status === "awaiting_approval") : [];
    return { notes: S.notes || [], drafts };
  }
  function paintBell() {
    const b = document.getElementById("bell-count"), bell = document.getElementById("bell");
    if (!b || !bell) return;
    const { notes, drafts } = needsYou();
    const n = notes.length + drafts.length;
    b.textContent = n > 99 ? "99+" : String(n);
    b.classList.toggle("hidden", !n);
    b.classList.toggle("urgent", notes.some((x) => x.kind === "reply_needed") || drafts.length > 0);
    bell.classList.toggle("on", S.route.name === "notifications");
    bell.setAttribute("aria-label", n ? `Notifications, ${n} need you` : "Notifications");
  }

  // ---------------------------------------------------------------- overview
  function card(title, sub, end, ...body) {
    return h("section", { class: "card" }, h("div", { class: "head" }, h("h3", {}, title), sub ? h("span", { class: "sub" }, sub) : null,
      end ? h("div", { class: "end" }, end) : null), ...body);
  }
  function kpi({ label, value, deltaEl, foot, white, to }) {
    const open = () => go(to);
    return h("section", { class: `card kpi${white ? " white" : ""}`, role: "link", tabindex: 0, onclick: open, onkeydown: onEnter(open), "aria-label": `${label}: ${value}` },
      h("div", { class: "label" }, label),
      h("span", { class: `go ${white ? "blue" : ""}`, "aria-hidden": "true" }, icon("arrow", 16)),
      h("div", { class: "value-row" }, h("span", { class: "value" }, value), deltaEl),
      h("div", { class: "foot" }, foot));
  }
  function periodSeg() {
    const set = (n) => { S.period = n; try { localStorage.setItem(PERIOD_STORE, String(n)); } catch (e) { /* ignore */ } renderView(); };
    return h("div", { class: "seg", role: "group", "aria-label": "Period" },
      [7, 30].map((n) => h("button", { class: S.period === n ? "on" : null, "aria-pressed": String(S.period === n), onclick: () => set(n) }, `Last ${n} days`)));
  }

  function viewOverview() {
    const d = S.data, n = S.period, P = periodStats(n);
    // Reply rate of the system's own outreach: leads who replied before the system existed don't count.
    const emailedLeads = d.leads.filter((l) => Object.keys(l.sent).length > 0);
    const emailed = emailedLeads.length;
    const repliedAll = emailedLeads.filter((l) => l.first_reply_at).length;
    const rate = emailed ? ((100 * repliedAll) / emailed).toFixed(1) : "0.0";
    const wonAll = d.leads.filter(isWon).length;
    const waiting = d.leads.filter((l) => l.needs_reply).length;
    const todayItems = d.schedule.filter((x) => x.ist_day === d.meta.today && x.status !== "removed" && x.status !== "skipped");
    const awaiting = todayItems.filter((x) => x.plan_status === "awaiting_approval").length;
    const sentToday = todayItems.filter((x) => x.status === "sent").length;
    const who = d.meta.admin ? "The owner" : (d.accounts[0] ? d.accounts[0].name : "there");

    const hello = h("div", { class: "hello" },
      h("div", { class: "grow" }, h("h1", {}, `Hello, ${who}!`), h("p", {}, `This is what's happening in your outreach over the last ${n} days.`)),
      periodSeg());

    const kpis = h("div", { class: "kpis" },
      kpi({ label: "Emails sent", value: num(P.cur("sent")), deltaEl: delta(P.cur("sent"), P.prev("sent"), n), foot: `Last ${n} days vs the ${n} before`, white: true, to: "today" }),
      kpi({ label: "Replies", value: num(P.cur("replies")), deltaEl: delta(P.cur("replies"), P.prev("replies"), n), foot: `${rate}% of emailed leads have replied`, to: "replies" }),
      kpi({ label: "New leads emailed", value: num(P.cur("new_leads")), deltaEl: delta(P.cur("new_leads"), P.prev("new_leads"), n), foot: "First emails sent", to: "leads" }),
      kpi({ label: "Interested", value: num(P.cur("interested")), deltaEl: delta(P.cur("interested"), P.prev("interested"), n), foot: `${wonAll} won so far`, to: "pipeline" }));

    const days = P.days;
    const t1 = tableToggle(() => days.map((x) => [weekdayLabel(x.day), num(x.sent), num(x.replies), num(x.new_leads)]), ["Day", "Sent", "Replies", "New leads"]);
    const chartCard = card("Emails sent", `Last ${n} days, per day`, t1.btn, barChart(days, "sent", "Emails sent"), t1.wrap);

    const types = [
      { label: "Interested", value: P.cur("interested"), color: SERIES[0] },
      { label: "Not interested", value: P.cur("not_interested"), color: SERIES[1] },
      { label: "Other replies", value: P.cur("other_replies"), color: SERIES[2] },
      { label: "Out of office", value: P.cur("ooo"), color: SERIES[3] },
      { label: "Bounced or unsubscribed", value: P.cur("bounced_unsubscribed"), color: SERIES[4] },
    ];
    const t2 = tableToggle(() => types.map((x) => [x.label, num(x.value)]), ["Type", "Count"]);
    const donutCard = card("Replies by type", `Last ${n} days`, t2.btn, donut(types, "answers"), t2.wrap);

    const openReplies = () => { S.repliesUI.filter = "waiting"; go("replies"); };
    const waitCard = h("section", { class: "card big", role: "link", tabindex: 0, onclick: openReplies, onkeydown: onEnter(openReplies) },
      h("div", { class: "badge" }, icon("reply", 20)),
      h("div", { class: "big-num" }, num(waiting), h("small", {}, waiting === 1 ? "reply" : "replies")),
      h("p", {}, waiting ? h("span", {}, num(waiting), " ", waiting === 1 ? "lead is" : "leads are", " ", h("span", { class: "hl" }, "waiting for your answer"), ".")
        : "Nobody is waiting for an answer."));
    const openToday = () => go("today");
    const todayCard = h("section", { class: "card big", role: "link", tabindex: 0, onclick: openToday, onkeydown: onEnter(openToday) },
      waveArt(),
      h("div", { class: "badge" }, icon("today", 20)),
      h("div", { class: "big-num" }, num(todayItems.length), h("small", {}, "today")),
      h("p", {}, awaiting ? h("span", {}, `${awaiting} ${awaiting === 1 ? "email is" : "emails are"} `, h("span", { class: "hl" }, "waiting for your approval"), ".")
        : todayItems.length ? h("span", {}, h("span", { class: "ok" }, "Approved"), `, ${sentToday} sent so far.`) : "Nothing planned for today yet."));

    const accs = h("div", { class: "acc-grid" }, d.accounts.map(accountCard));
    const latest = d.replies.slice(0, 4);
    return h("div", {}, hello,
      h("div", { class: "grid-over" }, kpis, chartCard),
      h("div", { class: "grid-row2" }, waitCard, todayCard, donutCard),
      h("div", { class: "hello", style: "margin:26px 0 14px" }, h("div", { class: "grow" }, h("h1", { style: "font-size:20px" }, "Your accounts"),
        h("p", {}, "Open an account for its own CRM: the follow-up sheet, today's emails, new leads and its pipeline."))),
      accs,
      h("div", { class: "hello", style: "margin:26px 0 14px" }, h("div", { class: "grow" }, h("h1", { style: "font-size:20px" }, "Latest replies")),
        h("button", { class: "btn", onclick: () => go("replies") }, "See all")),
      latest.length ? h("div", { class: "list-card" }, latest.map(replyItem)) : h("div", { class: "card empty" }, "No replies yet."));
  }

  function waveArt() {
    const svg = s("svg", { class: "wave", viewBox: "0 0 200 200", fill: "none", "aria-hidden": "true" });
    for (let i = 0; i < 14; i++) svg.append(s("path", { d: `M${10 + i * 6},0 C${60 + i * 4},${60 + i * 3} ${140 - i * 5},${90 - i * 2} ${200},${150 + i * 3}`, stroke: "#c3c2b7", "stroke-width": 0.6 }));
    return svg;
  }

  function accountCard(a) {
    const open = () => go("account/" + encodeURIComponent(a.email));
    return h("section", { class: "card acc", role: "link", tabindex: 0, onclick: open, onkeydown: onEnter(open), "aria-label": `Open the CRM for ${a.name}` },
      h("div", { class: "who" },
        h("div", { class: "initial", style: `background:${tint(a.email)}` }, (a.name || "?").slice(0, 1).toUpperCase()),
        h("div", { style: "min-width:0" }, h("div", { class: "name" }, a.name), h("div", { class: "mail" }, a.email)),
        h("span", { style: "margin-left:auto" }, accountStatus(a))),
      meter(a.sent_today, a.daily_cap, "Sent today"),
      h("div", { class: "stats" },
        h("div", {}, h("b", {}, num(a.planned_today)), h("span", {}, "to send")),
        h("div", {}, h("b", {}, num(a.in_sequence)), h("span", {}, "in sequence")),
        h("div", {}, h("b", {}, num(a.replied)), h("span", {}, "replied")),
        h("div", {}, h("b", {}, num(a.won)), h("span", {}, "won"))));
  }

  // ---------------------------------------------------------------- leads list
  function sortLeads(list, sort) {
    const nextKey = (l) => (l._next ? (l._next.at || (l._next.date ? l._next.date + "T12:00:00Z" : "9999")) : "99999");
    const by = {
      activity: (a, b) => String(b.last_activity).localeCompare(String(a.last_activity)),
      next: (a, b) => nextKey(a).localeCompare(nextKey(b)),
      company: (a, b) => String(a.company).localeCompare(String(b.company)),
      newest: (a, b) => String(b.created_at).localeCompare(String(a.created_at)),
    }[sort] || (() => 0);
    return [...list].sort(by);
  }
  function filteredLeads(base, ui) {
    const q = ui.q.trim().toLowerCase();
    const group = { new: isNew, seq: isInSequence, replied: isReplied, won: isWon }[ui.group];
    return base.filter((l) => (!q || l._search.includes(q)) && (!group || group(l))
      && (!ui.account || l.account === ui.account) && (!ui.stage || l.col === ui.stage));
  }
  function downloadCsv(name, rows) {
    const esc = (v) => {
      let t = String(v ?? "");
      if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;   // a spreadsheet must never run a name or note as a formula
      return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const blob = new Blob([rows.map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv;charset=utf-8" });
    const a = h("a", { href: URL.createObjectURL(blob), download: name });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function exportLeads(list, name) {
    downloadCsv(name, [["Name", "Email", "Company", "Country", "Account", "Stage", "Emails sent", "Next email", "Last activity"],
      ...list.map((l) => [l.name, l.email, l.company, l.country, l.account || "", l.col, Object.keys(l.sent).length,
        l._next ? (l._next.at ? fullIST(l._next.at) : l._next.date ? `due ${l._next.date}` : "next plan") : "",
        l.last_activity ? fullIST(l.last_activity) : ""])]);
  }

  function last7(fnDate) {
    const t = S.data.meta.today, from = addDays(t, -6), pfrom = addDays(t, -13), pto = addDays(t, -7);
    let cur = 0, prev = 0;
    for (const l of S.data.leads) {
      const iso = fnDate(l);
      if (!iso) continue;
      const d = istDate(iso);
      if (d >= from && d <= t) cur++; else if (d >= pfrom && d <= pto) prev++;
    }
    return [cur, prev];
  }

  function viewLeads() {
    const d = S.data, ui = S.leadsUI;
    const P = periodStats(7);
    const [newCur, newPrev] = last7((l) => isNew(l) ? l.created_at : null);
    const [repCur, repPrev] = last7((l) => l.first_reply_at);
    const groups = [
      { key: "new", label: "New leads", color: "var(--h-blue)", count: d.leads.filter(isNew).length, cur: newCur, prev: newPrev },
      { key: "seq", label: "In sequence", color: "var(--h-orange)", count: d.leads.filter(isInSequence).length, cur: P.cur("new_leads"), prev: P.prev("new_leads") },
      { key: "replied", label: "Replied", color: "var(--h-yellow)", count: d.leads.filter(isReplied).length, cur: repCur, prev: repPrev },
      { key: "won", label: "Won", color: "var(--h-green)", count: d.leads.filter(isWon).length, cur: P.cur("won"), prev: P.prev("won") },
    ];
    const statusCards = h("div", { class: "status-cards" }, groups.map((g) => h("button", {
      class: `scard${ui.group === g.key ? " on" : ""}`, "aria-pressed": String(ui.group === g.key),
      onclick: () => { ui.group = ui.group === g.key ? null : g.key; ui.page = 1; renderView(); } },
      h("div", { class: "sh", style: `background:${g.color}` }, g.label),
      h("div", { class: "sb" }, h("b", {}, num(g.count)), h("div", {}, delta(g.cur, g.prev, 7), h("div", { class: "muted" }, "vs last week"))))));

    const list = sortLeads(filteredLeads(d.leads, ui), ui.sort);
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    ui.page = Math.min(ui.page, pages);
    const pageRows = list.slice((ui.page - 1) * PAGE_SIZE, ui.page * PAGE_SIZE);

    const q = h("input", { type: "search", placeholder: "Search name, company, country", value: ui.q, "data-focus-id": "leads-q", "aria-label": "Search leads" });
    q.addEventListener("input", () => { ui.q = q.value; ui.page = 1; const g = document.getElementById("global-search"); if (g) g.value = q.value; renderView(); });
    const stages = [...new Set(d.leads.map((l) => l.col))].sort((a, b) => colOrder(a) - colOrder(b));
    const sel = (value, options, onchange, label) => {
      const n = h("select", { class: "sel", "aria-label": label }, options.map(([v, t]) => h("option", { value: v, selected: v === value ? true : null }, t)));
      n.addEventListener("change", () => onchange(n.value));
      return n;
    };
    const toolbar = h("div", { class: "toolbar" },
      h("label", { class: "search" }, icon("search", 16, { style: "color:var(--muted)" }), q),
      h("span", { class: "count" }, h("b", {}, num(list.length)), " ", h("span", { class: "muted" }, "leads")),
      h("div", { class: "end" },
        d.meta.admin ? sel(ui.account, [["", "All accounts"], ...d.accounts.map((a) => [a.email, a.name])], (v) => { ui.account = v; ui.page = 1; renderView(); }, "Account") : null,
        sel(ui.stage, [["", "All stages"], ...stages.map((x) => [x, x])], (v) => { ui.stage = v; ui.page = 1; renderView(); }, "Stage"),
        sel(ui.sort, [["activity", "Sort: last activity"], ["next", "Sort: next email"], ["company", "Sort: company"], ["newest", "Sort: newest"]], (v) => { ui.sort = v; renderView(); }, "Sort"),
        h("button", { class: "btn", onclick: () => exportLeads(list, "leads.csv") }, icon("download", 16), "Export")));

    const chipsList = [];
    const groupName = (groups.find((g) => g.key === ui.group) || {}).label;
    if (groupName) chipsList.push([groupName, () => { ui.group = null; }]);
    if (ui.account) chipsList.push([(d.accounts.find((a) => a.email === ui.account) || {}).name || ui.account, () => { ui.account = ""; }]);
    if (ui.stage) chipsList.push([ui.stage, () => { ui.stage = ""; }]);
    if (ui.q) chipsList.push([`"${ui.q}"`, () => { ui.q = ""; const g = document.getElementById("global-search"); if (g) g.value = ""; }]);
    const chips = h("div", { class: "chips" }, chipsList.length ? [
      icon("table", 16, { style: "color:var(--muted)" }),
      chipsList.map(([t, clear]) => h("span", { class: "chip" }, t, h("button", { "aria-label": `Remove filter ${t}`, onclick: () => { clear(); ui.page = 1; renderView(); } }, icon("x", 10)))),
      h("button", { class: "link-btn", onclick: () => { chipsList.forEach(([, clear]) => clear()); ui.page = 1; renderView(); } }, `Clear all (${chipsList.length})`),
    ] : null);

    const table = h("section", { class: "card table-card" },
      h("div", { class: "table-scroll", "data-scroll-id": "leads-table" }, h("table", { class: "list" },
        h("thead", {}, h("tr", {}, ["Lead", "Company", d.meta.admin ? "Account" : null, "Progress", "Next email", "Last activity", "Stage"].filter(Boolean).map((t) => h("th", {}, t)))),
        h("tbody", {}, pageRows.length ? pageRows.map((l) => {
          const open = () => openLead(l.id);
          return h("tr", { class: "row", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
            h("td", {}, h("div", { class: "cell-main" }, l.name), h("div", { class: "cell-sub" }, l.email)),
            h("td", {}, h("div", {}, l.company), h("div", { class: "cell-sub" }, l.country || "")),
            d.meta.admin ? h("td", {}, l.account_name || h("span", { class: "muted" }, "Not given yet")) : null,
            h("td", {}, progressBars(l)),
            h("td", {}, nextText(l)),
            h("td", { class: "ink2" }, ago(l.last_activity)),
            h("td", {}, stagePill(l)));
        }) : h("tr", {}, h("td", { colspan: 7, class: "empty" }, "No leads match."))))),
      h("div", { class: "pager" },
        h("span", { class: "muted num" }, `${ui.page} of ${pages}`),
        h("button", { "aria-label": "Previous page", disabled: ui.page <= 1 ? true : null, onclick: () => { ui.page--; renderView(); } }, icon("left", 14)),
        h("button", { "aria-label": "Next page", disabled: ui.page >= pages ? true : null, onclick: () => { ui.page++; renderView(); } }, icon("right", 14))));

    return h("div", {}, h("h1", { class: "page-title" }, "Leads"), statusCards, toolbar, chips, table);
  }

  function progressBars(l) {
    const len = l.seq_len || 11, sent = new Set(Object.keys(l.sent).map(Number));
    const nextStep = l._next ? l._next.step : null;
    return h("span", { title: `${sent.size} of ${len} emails sent` },
      h("span", { class: "progress", "aria-hidden": "true" }, Array.from({ length: len }, (_, i) => h("i", { class: sent.has(i + 1) ? "done" : nextStep === i + 1 ? "next" : null }))),
      h("span", { class: "cell-sub", style: "margin-left:8px" }, `${sent.size} of ${len}`));
  }
  function colOrder(col) {
    if (DEAL_COLUMNS[col] != null) return DEAL_COLUMNS[col];
    const l = S.data.leads.find((x) => x.col === col);
    return l ? l.col_order : 99;
  }

  // ---------------------------------------------------------------- accounts and one account's CRM
  function viewAccounts() {
    const d = S.data;
    return h("div", {}, h("h1", { class: "page-title" }, "Accounts"),
      h("p", { class: "muted", style: "margin:-12px 0 18px" }, "Every sending account has its own CRM. Open one to see its follow-up sheet, today's emails, new leads and pipeline."),
      d.accounts.length ? h("div", { class: "acc-grid" }, d.accounts.map(accountCard)) : h("div", { class: "card empty" }, "No accounts yet."));
  }

  function viewAccount(email) {
    const d = S.data, a = d.accounts.find((x) => x.email === email);
    if (!a) return h("div", { class: "card empty" }, "This account is not here. ", h("button", { class: "link-btn", onclick: () => go("accounts") }, "See all accounts"));
    const leads = d.leads.filter((l) => l.account === a.email);
    const ui = S.crmUI;
    const schedule = d.schedule.filter((x) => x.account === a.email);
    const todayCount = schedule.filter((x) => x.ist_day === d.meta.today && x.status !== "removed" && x.status !== "skipped").length;
    const newLeads = leads.filter((l) => l.step === 0 && isNew(l));
    const replies = d.replies.filter((x) => x.account === a.email);
    const waiting = leads.filter((l) => l.needs_reply).length;

    const head = h("div", { class: "crm-head" },
      d.meta.admin ? h("button", { class: "back", onclick: () => go("accounts") }, icon("left", 16), "All accounts") : null,
      h("div", { class: "initial", style: `width:46px;height:46px;border-radius:50%;display:grid;place-items:center;font-weight:700;color:#0b0b0b;background:${tint(a.email)}` }, a.name.slice(0, 1)),
      h("div", {}, h("h1", {}, `${a.name}'s CRM`), h("div", { class: "muted" }, a.email)),
      h("span", { style: "margin-left:auto" }, accountStatus(a)));
    const kpis = h("div", { class: "crm-kpis" },
      h("div", { class: "mini" }, meter(a.sent_today, a.daily_cap, "Sent today")),
      h("div", { class: "mini" }, h("div", { class: "l" }, "Going out today"), h("div", { class: "v" }, num(todayCount))),
      h("div", { class: "mini" }, h("div", { class: "l" }, "In sequence"), h("div", { class: "v" }, num(a.in_sequence))),
      h("div", { class: "mini" }, h("div", { class: "l" }, "Replied"), h("div", { class: "v" }, num(a.replied)), waiting ? h("div", { class: "l", style: "color:var(--bad-text)" }, `${waiting} waiting for an answer`) : null),
      h("div", { class: "mini" }, h("div", { class: "l" }, "Won"), h("div", { class: "v" }, num(a.won))));

    const tabs = [
      ["sheet", "Follow-ups", leads.length], ["today", "Today", todayCount], ["new", "New leads", newLeads.length],
      ["pipeline", "Pipeline", null], ["replies", "Replies", replies.length]];
    const tabBar = h("div", { class: "tabs", role: "tablist" }, tabs.map(([id, label, n]) => h("button", {
      role: "tab", class: ui.tab === id ? "on" : null, "aria-selected": String(ui.tab === id), onclick: () => { ui.tab = id; renderView(); } },
      label, n != null ? h("span", { class: "n" }, num(n)) : null)));

    let body;
    if (ui.tab === "today") body = scheduleList(schedule, false);
    else if (ui.tab === "new") body = newLeads.length ? h("div", { class: "list-card" }, newLeads.map(newLeadItem))
      : h("div", { class: "card empty" }, "No new leads waiting for this account. New leads are given to an account when the daily plan is built.");
    else if (ui.tab === "pipeline") body = board(leads);
    else if (ui.tab === "replies") body = replies.length ? h("div", { class: "list-card" }, replies.map(replyItem)) : h("div", { class: "card empty" }, "No replies yet.");
    else body = followUpSheet(leads, a);
    return h("div", {}, head, kpis, tabBar, body);
  }

  function newLeadItem(l) {
    const open = () => openLead(l.id);
    return h("div", { class: "item", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
      h("div", { class: "time" }, h("b", {}, l.status === "waiting_approval" ? "Waiting" : "Approved"), h("span", { class: "cell-sub" }, ago(l.created_at))),
      h("div", { class: "body" }, h("div", { class: "cell-main" }, `${l.name} · ${l.company}`),
        h("div", { class: "sum" }, [l.brand, l.model].filter(Boolean).join(" "), l.country ? `, ${l.country}` : "")),
      h("div", { class: "side-r" }, stagePill(l)));
  }

  // The follow-up sheet: one row per lead, Emails 1 to 11 across, a tick and the date for every email sent.
  function followUpSheet(leads, account) {
    const ui = S.crmUI;
    const len = Math.max(11, ...leads.map((l) => l.seq_len || 11));
    const filters = [["all", "All"], ["seq", "In sequence"], ["replied", "Replied"], ["finished", "Finished"]];
    const test = { all: () => true, seq: (l) => isInSequence(l) || isNew(l), replied: (l) => !!l.first_reply_at, finished: (l) => ["done", "bounced", "stopped", "rejected"].includes(l.status) }[ui.filter] || (() => true);
    const q = ui.q.trim().toLowerCase();
    const rank = (l) => (l._next && l._next.kind === "planned" ? 0 : l._next && l._next.kind === "due" ? 1 : l.needs_reply ? 2 : isNew(l) ? 3 : l.first_reply_at ? 4 : 5);
    const rows = leads.filter((l) => test(l) && (!q || l._search.includes(q))).sort((a, b) => rank(a) - rank(b)
      || String(a._next && (a._next.at || a._next.date) || "").localeCompare(String(b._next && (b._next.at || b._next.date) || ""))
      || String(b.last_activity).localeCompare(String(a.last_activity)));

    const input = h("input", { type: "search", placeholder: "Search this account", value: ui.q, "data-focus-id": "crm-q", "aria-label": "Search this account" });
    input.addEventListener("input", () => { ui.q = input.value; renderView(); });
    const toolbar = h("div", { class: "toolbar" },
      h("label", { class: "search" }, icon("search", 16, { style: "color:var(--muted)" }), input),
      h("div", { class: "seg" }, filters.map(([id, t]) => h("button", { class: ui.filter === id ? "on" : null, "aria-pressed": String(ui.filter === id), onclick: () => { ui.filter = id; renderView(); } }, t))),
      h("div", { class: "end" }, h("button", { class: "btn", onclick: () => exportSheet(rows, len, account) }, icon("download", 16), "Export sheet")));

    const thead = h("thead", {}, h("tr", {}, h("th", { class: "lead-col" }, "Lead"), h("th", {}, "Stage"),
      Array.from({ length: len }, (_, i) => h("th", {}, `Email ${i + 1}`)), h("th", {}, "Next")));
    const tbody = h("tbody", {}, rows.length ? rows.map((l) => {
      const open = () => openLead(l.id);
      return h("tr", {},
        h("td", { class: "lead-col", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open), title: "Open this lead" },
          h("div", { class: "cell-main" }, l.name), h("div", { class: "cell-sub" }, `${l.company}${l.country ? " · " + l.country : ""}`)),
        h("td", {}, stagePill(l)),
        Array.from({ length: len }, (_, i) => h("td", { class: "step" }, stepCell(l, i + 1))),
        h("td", {}, nextText(l)));
    }) : h("tr", {}, h("td", { colspan: len + 3, class: "empty" }, leads.length ? "No leads match." : "No leads in this account yet.")));
    return h("div", {}, toolbar,
      h("div", { class: "sheet-wrap", "data-scroll-id": "sheet-" + account.email }, h("table", { class: "sheet" }, thead, tbody)),
      h("div", { class: "sheet-legend" },
        h("span", { class: "mark sent" }, icon("check", 14), "Sent, with the date (IST)"),
        h("span", { class: "mark planned" }, icon("clock", 14), "Planned in today's plan"),
        h("span", { class: "mark due" }, icon("circle", 14), "Next email due"),
        h("span", { class: "mark reply" }, icon("reply", 14), "They replied after this point")));
  }

  function stepCell(l, step) {
    const sentAt = l.sent[String(step)];
    if (sentAt) return h("span", { class: "mark sent", title: `Email ${step} sent ${fullIST(sentAt)}` }, icon("check", 14), dayLabel(istDate(sentAt)));
    if (l.planned && l.planned.step === step) {
      return h("span", { class: "mark planned", title: `Email ${step} planned for ${fullIST(l.planned.send_at)}${l.planned.plan_status === "approved" ? "" : ", waiting for your approval"}` },
        icon("clock", 14), whenShort(l.planned.send_at));
    }
    if (l.first_reply_at && l.replied_after_step != null && step === l.replied_after_step + 1) {
      return h("span", { class: "mark reply", title: `Replied ${fullIST(l.first_reply_at)}` }, icon("reply", 14), "Replied");
    }
    if (step === l.step + 1) {
      if (l.status === "bounced") return h("span", { class: "mark stop" }, icon("x", 14), "Bounced");
      if (l.status === "stopped") return h("span", { class: "mark stop" }, icon("x", 14), "Unsubscribed");
      if (l.status === "ooo" && l.ooo_until) return h("span", { class: "mark due", title: `Out of office until ${l.ooo_until}` }, icon("circle", 14), `Back ${dayLabel(l.ooo_until)}`);
      if (l._next && l._next.kind === "due") return h("span", { class: "mark due", title: `Email ${step} is due ${l.next_due}; it goes in the plan for that day` }, icon("circle", 14), `Due ${dayLabel(l.next_due)}`);
      if (l._next && l._next.kind === "new") return h("span", { class: "mark due" }, icon("circle", 14), "Next plan");
    }
    return "";
  }

  function exportSheet(rows, len, account) {
    downloadCsv(`outreach-${account.name.toLowerCase()}-follow-ups.csv`, [
      ["Name", "Email", "Company", "Country", "Stage", ...Array.from({ length: len }, (_, i) => `Email ${i + 1}`), "Next"],
      ...rows.map((l) => [l.name, l.email, l.company, l.country, l.col,
        ...Array.from({ length: len }, (_, i) => { const t = l.sent[String(i + 1)]; return t ? istDate(t) : l.planned && l.planned.step === i + 1 ? `planned ${fullIST(l.planned.send_at)}` : ""; }),
        l._next ? (l._next.at ? fullIST(l._next.at) : l._next.date || "next plan") : ""])]);
  }

  // ---------------------------------------------------------------- pipeline
  function board(leads) {
    const cols = new Map();
    for (const name of Object.keys(DEAL_COLUMNS)) cols.set(name, { order: DEAL_COLUMNS[name], items: [] });
    for (const l of leads) {
      if (!cols.has(l.col)) cols.set(l.col, { order: l.col_order, items: [] });
      cols.get(l.col).items.push(l);
    }
    const ordered = [...cols.entries()].sort((a, b) => a[1].order - b[1].order);
    return h("div", { class: "board", "data-scroll-id": "board" }, ordered.map(([name, c]) => h("div", { class: "col" },
      h("div", { class: "ch" }, h("span", { class: "dot", style: `width:8px;height:8px;border-radius:50%;background:${colColor(name)}` }), name, h("span", { class: "n" }, num(c.items.length))),
      h("div", { class: "cards" }, c.items.length ? c.items.map((l) => {
        const open = () => openLead(l.id);
        return h("div", { class: "kcard", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
          h("div", { class: "t" }, l.company),
          h("div", { class: "s" }, `${l.name}${S.data.meta.admin && l.account_name ? " · " + l.account_name : ""}`),
          h("div", { class: "s" }, nextText(l)),
          l.evidence ? h("div", { class: "e" }, `"${l.evidence}"`) : null);
      }) : h("div", { class: "muted", style: "font-size:12px;padding:6px 2px" }, "Nobody here yet")))));
  }

  function viewPipeline() {
    const d = S.data, ui = S.pipeUI;
    const leads = d.leads.filter((l) => !ui.account || l.account === ui.account);
    const pick = h("select", { class: "sel", "aria-label": "Account" }, [["", "All accounts"], ...d.accounts.map((a) => [a.email, a.name])].map(([v, t]) => h("option", { value: v, selected: v === ui.account ? true : null }, t)));
    pick.addEventListener("change", () => { ui.account = pick.value; renderView(); });
    return h("div", {}, h("div", { class: "hello" }, h("div", { class: "grow" }, h("h1", {}, "Pipeline"),
      h("p", {}, "Every lead in exactly one column. Cards move by themselves as emails go out and people reply.")),
      d.meta.admin ? pick : null), board(leads));
  }

  // ---------------------------------------------------------------- today
  function scheduleList(items, showAccount) {
    const d = S.data;
    if (!items.length) return h("div", { class: "card empty" }, "Nothing planned. The next plan is built at 10:45 IST and emailed to you for approval.");
    const byDay = new Map();
    for (const x of items) { if (!byDay.has(x.ist_day)) byDay.set(x.ist_day, []); byDay.get(x.ist_day).push(x); }
    const label = (day) => day === d.meta.today ? "Today" : day === addDays(d.meta.today, 1) ? "Tomorrow morning" : weekdayLabel(day);
    return h("div", {}, [...byDay.entries()].map(([day, list]) => [
      h("div", { class: "day-head" }, `${label(day)} · ${list.length} ${list.length === 1 ? "email" : "emails"}`),
      h("div", { class: "list-card" }, list.map((x) => {
        const open = () => openLead(x.lead_id);
        const st = x.status === "sent" ? pill("Sent", "var(--good)")
          : x.status === "skipped" ? pill("Skipped", "var(--muted)")
          : x.status === "removed" ? pill("Removed", "var(--muted)")
          : x.status === "failed" ? pill("Failed", "var(--critical)")
          : x.plan_status === "approved" ? pill("Scheduled", "var(--s1)") : pill("Waiting for approval", "var(--warning)");
        return h("div", { class: "item", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
          h("div", { class: "time" }, h("b", { class: "num" }, `${x.ist} IST`), h("span", { class: "cell-sub" }, `${x.local} ${city(x.tz)}`)),
          h("div", { class: "body" }, h("div", { class: "cell-main" }, `${x.name} · ${x.company}`),
            h("div", { class: "sum" }, `Email ${x.step} · ${x.subject}`),
            x.skip_reason ? h("div", { class: "cell-sub" }, x.skip_reason) : null),
          h("div", { class: "side-r" }, st, showAccount ? h("span", { class: "cell-sub" }, x.account_name) : null));
      }))]));
  }

  function viewToday() {
    const d = S.data, p = d.plan;
    let planBox = null;
    if (p) {
      const st = { awaiting_approval: pill("Waiting for your approval", "var(--warning)"), approved: pill("Approved", "var(--good)"), expired: pill("Expired", "var(--muted)") }[p.status] || pill(p.status, "var(--muted)");
      const sum = p.summary || {};
      planBox = h("section", { class: "card", style: "margin-bottom:16px" }, h("div", { class: "plan-banner" },
        h("div", {}, h("h3", {}, `Plan for ${p.label}`),
          h("div", { class: "muted" }, sum.items != null ? `${sum.items} emails: ${sum.follow_ups || 0} follow-ups, ${sum.new_leads || 0} new leads${sum.waiting ? `, ${sum.waiting} waiting for room` : ""}` : "")),
        st,
        p.approve_url && p.status === "awaiting_approval" ? h("a", { class: "btn white", href: p.approve_url, target: "_blank", rel: "noopener" }, "Review and approve", icon("external", 14)) : null,
        p.approved_at ? h("span", { class: "muted" }, `Approved ${fullIST(p.approved_at)}`) : null));
    }
    return h("div", {}, h("div", { class: "hello" }, h("div", { class: "grow" }, h("h1", {}, "Today"),
      h("p", {}, "Every email planned from this morning to 24 hours ahead, in IST and in the lead's own time."))), planBox, scheduleList(d.schedule, d.meta.admin));
  }

  // ---------------------------------------------------------------- replies
  function replyKind(x) {
    if (x.type === "ooo") return ["Out of office", "var(--warning)"];
    if (x.type === "bounce") return ["Bounced", "var(--critical)"];
    if (x.type === "unsubscribe") return ["Unsubscribed", "var(--critical)"];
    if (x.intent === "interested" || x.intent === "accepted") return [x.intent === "accepted" ? "Wants to go ahead" : "Interested", "var(--s3)"];
    if (x.intent === "not_interested" || x.intent === "declined") return ["Not interested", "var(--serious)"];
    return [x.type === "colleague_reply" ? "Colleague replied" : "Replied", "var(--s7)"];
  }
  function replyItem(x) {
    const [label, color] = replyKind(x);
    const lead = S.data.byId.get(x.lead_id);
    const open = () => openLead(x.lead_id);
    return h("div", { class: "item", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
      h("div", { class: "time" }, h("b", {}, ago(x.at)), h("span", { class: "cell-sub" }, x.account_name || "")),
      h("div", { class: "body" }, h("div", { class: "cell-main" }, `${x.name} · ${x.company}`),
        x.summary ? h("div", { class: "sum" }, x.summary) : null,
        x.text ? h("div", { class: "quote" }, x.text.length > 220 ? x.text.slice(0, 220) + "…" : x.text) : null),
      h("div", { class: "side-r" }, pill(label, color),
        lead && lead.needs_reply ? pill("Waiting for your answer", "var(--critical)") : null,
        x.thread_url ? h("a", { class: "btn", href: x.thread_url, target: "_blank", rel: "noopener", onclick: (e) => e.stopPropagation() }, "Open in Gmail", icon("external", 14)) : null));
  }
  function viewReplies() {
    const d = S.data, ui = S.repliesUI;
    const tests = {
      all: () => true,
      waiting: (x) => (x.type === "reply" || x.type === "colleague_reply") && d.byId.get(x.lead_id) && d.byId.get(x.lead_id).needs_reply,
      interested: (x) => x.intent === "interested" || x.intent === "accepted",
      not_interested: (x) => x.intent === "not_interested" || x.intent === "declined",
      ooo: (x) => x.type === "ooo",
      bounced: (x) => x.type === "bounce" || x.type === "unsubscribe",
    };
    const filters = [["all", "All"], ["waiting", "Waiting for you"], ["interested", "Interested"], ["not_interested", "Not interested"], ["ooo", "Out of office"], ["bounced", "Bounced or unsubscribed"]];
    const list = d.replies.filter(tests[ui.filter] || tests.all);
    // one row per lead for "waiting for you"
    const shown = ui.filter === "waiting" ? list.filter((x, i) => list.findIndex((y) => y.lead_id === x.lead_id) === i) : list;
    return h("div", {}, h("div", { class: "hello" }, h("div", { class: "grow" }, h("h1", {}, "Replies"),
      h("p", {}, "Everything people sent back, read and labelled automatically. Answer from Gmail; the dashboard follows."))),
      h("div", { class: "toolbar" }, h("div", { class: "seg", style: "flex-wrap:wrap" }, filters.map(([id, t]) => h("button", { class: ui.filter === id ? "on" : null, "aria-pressed": String(ui.filter === id), onclick: () => { ui.filter = id; renderView(); } }, t)))),
      shown.length ? h("div", { class: "list-card" }, shown.map(replyItem)) : h("div", { class: "card empty" }, "Nothing here."));
  }

  // ---------------------------------------------------------------- AI Conversion
  const MOVE = {
    us: ["Waiting on us", "var(--critical)"],
    them: ["Waiting on them", "var(--s1)"],
    later: ["Later", "var(--warning)"],
    closed: ["Closed", "var(--muted)"],
    off: ["Do not contact", "var(--muted)"],
  };
  const MOVE_ORDER = { us: 0, them: 1, later: 2, closed: 3, off: 4 };
  const STAGE_LABEL = { not_emailed: "Not emailed", emailed: "Emailed", replied: "Replied", interested: "Interested",
    loom_sent: "Loom sent", call_booked: "Call booked", proposal_sent: "Proposal sent", won: "Won", lost: "Lost",
    not_interested: "Not interested" };
  const KB_KINDS = [["video", "Video (YouTube)"], ["loom", "Loom"], ["price", "Price or offer"], ["note", "Note"], ["link", "Link"]];
  const KB_HINT = { video: "Transcript: paste it here", loom: "What the Loom shows (optional)", price: "Prices and what is included",
    note: "Anything the AI should know", link: "What is on this page (optional)" };
  const DRAFT = {
    drafting: ["AI is writing", "var(--s7)"], asked_expert: ["Asked the expert", "var(--warning)"],
    awaiting_approval: ["Draft waiting for your OK", "var(--warning)"], sending: ["Sending", "var(--s1)"],
    sent: ["Sent by the AI", "var(--good)"], cancelled: ["Draft dropped", "var(--muted)"], superseded: ["Draft replaced", "var(--muted)"],
    no_reply: ["AI: no email needed now", "var(--muted)"], needs_human: ["Needs a person", "var(--critical)"], failed: ["AI draft failed", "var(--critical)"],
  };
  const draftPill = (dr) => { const [t, c] = DRAFT[dr.status] || [dr.status, "var(--muted)"]; return pill(t, c); };
  const stageLabel = (st) => STAGE_LABEL[st] || st;
  const handlePill = (x) => { const [t, c] = MOVE[x.move] || [x.move, "var(--muted)"]; return pill(t, c); };
  const money = (v, cur) => (v == null ? "" : `${!cur || cur === "USD" ? "$" : cur + " "}${Number(v).toLocaleString("en-US")}`);
  const daysSince = (iso) => (iso ? Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86400000)) : null);
  const clip = (t, n) => (t && t.length > n ? t.slice(0, n).trimEnd() + "…" : t);
  const inboxLabel = (x) => (x.watched ? `${x.inbox_name}'s inbox` : "Main Gmail");

  function viewAI() {
    const head = h("div", { class: "hello" }, h("div", { class: "grow" }, h("h1", {}, "AI Conversion"),
      h("p", {}, "Everyone who replied, handed to the AI to turn into sales. Nothing is sent without your OK.")));
    if (!S.data.meta.admin) return h("div", {}, head, h("div", { class: "card empty" }, "AI Conversion is only on the main dashboard link."));
    const ai = S.ai;
    if (!ai) return h("div", {}, head, h("div", { class: "card empty" }, "Loading AI Conversion…"));
    const hs = ai.handles || [], kb = ai.kb || [], ui = S.aiUI;
    const count = (m) => hs.filter((x) => x.move === m).length;
    const open = hs.filter((x) => x.move !== "off" && x.move !== "closed");
    const quoted = open.filter((x) => x.quote_value != null && x.stage !== "won");
    const sales = hs.filter((x) => x.won_since_handover);
    const salesValue = sales.reduce((a, x) => a + Number(x.sale_value || 0), 0);
    const first = hs.map((x) => x.handed_at).sort()[0];
    const waitingUs = count("us");

    const kpis = h("div", { class: "ai-kpis" },
      h("div", { class: "mini" }, h("div", { class: "l" }, "Handed to the AI"), h("div", { class: "v" }, num(hs.length)),
        h("div", { class: "s" }, first ? `since ${dayLabel(istDate(first))}` : "")),
      h("div", { class: "mini" }, h("div", { class: "l" }, "Waiting on us"), h("div", { class: `v${waitingUs ? " bad" : ""}` }, num(waitingUs)),
        h("div", { class: "s" }, "they wrote last")),
      h("div", { class: "mini" }, h("div", { class: "l" }, "Waiting on them"), h("div", { class: "v" }, num(count("them"))),
        h("div", { class: "s" }, "we wrote last")),
      h("div", { class: "mini" }, h("div", { class: "l" }, "Quotes out"), h("div", { class: "v" }, num(quoted.length)),
        h("div", { class: "s" }, quoted.length ? `${money(quoted.reduce((a, x) => a + Number(x.quote_value), 0))} quoted` : "none yet")),
      h("div", { class: "mini" }, h("div", { class: "l" }, "Sales from the AI"), h("div", { class: "v" }, num(sales.length)),
        h("div", { class: "s" }, `${money(salesValue)} · ${hs.length ? ((100 * sales.length) / hs.length).toFixed(1) : "0.0"}% of handed`)));

    const reached = (stages) => hs.filter((x) => stages.includes(x.stage)).length;
    const steps = [
      ["Replied", hs.length],
      ["Interested", reached(["interested", "loom_sent", "call_booked", "proposal_sent", "won"])],
      ["Loom or work sent", reached(["loom_sent", "call_booked", "proposal_sent", "won"])],
      ["Call booked", reached(["call_booked", "proposal_sent", "won"])],
      ["Proposal sent", reached(["proposal_sent", "won"])],
      ["Won", reached(["won"])],
    ];
    const t1 = tableToggle(() => steps.map(([label, n]) => [label, num(n)]), ["Stage reached", "Leads"]);
    const funnel = card("How far each conversation got", "leads that reached at least this stage", t1.btn,
      h("div", { class: "funnel", role: "list" }, steps.map(([label, n]) => {
        const pct = hs.length ? (100 * n) / hs.length : 0;
        return h("div", { class: "row", role: "listitem", "aria-label": `${label}: ${n} of ${hs.length}` },
          h("span", { class: "ink2" }, label),
          h("span", { class: "bar-track" }, h("span", { class: "bar-fill", style: `width:${n ? Math.max(2, pct) : 0}%` })),
          h("span", { class: "n" }, num(n), h("small", {}, `${Math.round(pct)}%`)));
      })), t1.wrap);

    const how = card("How the AI works here", ai.meta && ai.meta.ai_replies_enabled ? "replies switched on" : "replies not switched on yet", null,
      h("ol", { class: "steps" },
        h("li", {}, "When a lead writes back, the conversation moves to ", h("b", {}, "Waiting on us"), "."),
        h("li", {}, "The AI reads the whole conversation and the knowledge base, then writes a reply."),
        h("li", {}, `It emails you the reply first${ai.meta && ai.meta.approver ? ` (${ai.meta.approver})` : ""}. Answer "send", or say what to change.`),
        h("li", {}, "Nothing goes to the lead until you say send. Prices and new details come from the expert.")),
      h("p", { class: "muted", style: "margin:12px 0 0;font-size:13px" }, ai.meta && ai.meta.ai_replies_enabled
        ? `Waiting for your OK: ${hs.filter((x) => x.draft && x.draft.status === "awaiting_approval").length} · With the expert: ${hs.filter((x) => x.draft && x.draft.status === "asked_expert").length} · Sent by the AI: ${hs.filter((x) => x.draft && x.draft.status === "sent").length}`
        : "Until replies are switched on, this page keeps track of every conversation and whose move it is."));

    const tabs = [["handles", "AI Handles", hs.length], ["kb", "Knowledge base", kb.length]];
    const tabBar = h("div", { class: "tabs", role: "tablist" }, tabs.map(([id, label, n]) => h("button", {
      role: "tab", class: ui.tab === id ? "on" : null, "aria-selected": String(ui.tab === id), onclick: () => { ui.tab = id; renderView(); } },
      label, h("span", { class: "n" }, num(n)))));

    return h("div", {}, head, kpis, h("div", { class: "ai-grid" }, funnel, how), tabBar, ui.tab === "kb" ? kbTab(kb) : handlesTab(hs));
  }

  function handlesTab(hs) {
    const ui = S.aiUI;
    const filters = [["all", "All", hs.length], ...Object.keys(MOVE).map((m) => [m, MOVE[m][0], hs.filter((x) => x.move === m).length])]
      .filter(([id, , n]) => id === "all" || id === "us" || id === "them" || n > 0);
    const q = ui.q.trim().toLowerCase();
    const latest = (x) => [x.in_at, x.out_at].filter(Boolean).sort().pop() || "";
    // Waiting on us: longest wait first. Everyone else: most recent conversation first.
    const list = hs.filter((x) => (ui.filter === "all" || x.move === ui.filter)
      && (!q || [x.name, x.email, x.company, x.brand, x.model, x.country, x.inbox_name].join(" ").toLowerCase().includes(q)))
      .sort((a, b) => (MOVE_ORDER[a.move] ?? 9) - (MOVE_ORDER[b.move] ?? 9)
        || (a.move === "us" ? String(a.in_at).localeCompare(String(b.in_at)) : latest(b).localeCompare(latest(a))));
    const input = h("input", { type: "search", placeholder: "Search name, company, car", value: ui.q, "data-focus-id": "ai-q", "aria-label": "Search AI Handles" });
    input.addEventListener("input", () => { ui.q = input.value; renderView(); });
    const toolbar = h("div", { class: "toolbar" },
      h("label", { class: "search" }, icon("search", 16, { style: "color:var(--muted)" }), input),
      h("div", { class: "seg", style: "flex-wrap:wrap" }, filters.map(([id, t, n]) => h("button", {
        class: ui.filter === id ? "on" : null, "aria-pressed": String(ui.filter === id), onclick: () => { ui.filter = id; renderView(); } }, `${t} (${n})`))));
    return h("div", {}, toolbar, list.length ? h("div", { class: "list-card" }, list.map(handleItem))
      : h("div", { class: "card empty" }, hs.length ? "Nobody matches." : "Nobody yet. Everyone who replies to your outreach lands here."));
  }

  function handleItem(x) {
    const since = x.move === "us" ? x.in_at : x.out_at;
    const d = daysSince(since);
    const open = () => openHandle(x.id);
    return h("div", { class: "item", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
      h("div", { class: "time" }, h("b", {}, d == null ? "New" : d === 0 ? "Today" : `${d} d`),
        h("span", { class: "cell-sub" }, d == null ? "" : x.move === "us" ? "since they wrote" : "since we wrote")),
      h("div", { class: "body" },
        h("div", { class: "cell-main" }, `${x.name} · ${x.company}`),
        h("div", { class: "cell-sub" }, [[x.brand, x.model].filter(Boolean).join(" "), x.country, inboxLabel(x)].filter(Boolean).join(" · ")),
        x.in_text ? h("div", { class: "quote" }, clip(x.in_text, 220)) : null,
        x.note ? h("div", { class: "sum" }, clip(x.note, 240)) : null),
      h("div", { class: "side-r" }, handlePill(x), pill(stageLabel(x.stage), colColor(stageLabel(x.stage))),
        x.draft ? draftPill(x.draft) : null,
        x.quote_value != null ? h("span", { class: "cell-sub" }, `Quoted ${money(x.quote_value, x.currency)}`) : null,
        x.sale_value != null ? h("span", { class: "cell-sub" }, `Paid ${money(x.sale_value, x.currency)}`) : null,
        x.thread_url ? h("a", { class: "btn", href: x.thread_url, target: "_blank", rel: "noopener", onclick: (e) => e.stopPropagation() }, "Open in Gmail", icon("external", 14)) : null));
  }

  async function openHandle(id) {
    const x = S.ai && (S.ai.handles || []).find((y) => y.id === id);
    if (!x) return;
    S.drawerId = "handle:" + id;
    const bg = h("div", { class: "drawer-bg", onclick: closeDrawer });
    const timeline = h("ul", { class: "timeline" }, h("li", {}, h("span", { class: "muted" }, "Loading the history…")));
    const panel = h("aside", { class: "drawer", role: "dialog", "aria-modal": "true", "aria-label": x.name },
      h("button", { class: "icon-btn close", "aria-label": "Close", onclick: closeDrawer }, icon("x", 14)),
      h("div", { class: "muted" }, x.watched ? `In ${x.inbox_name}'s inbox` : "In the main Gmail, which the system does not read yet"),
      h("h2", {}, x.name), h("div", { class: "ink2" }, x.company),
      h("div", { class: "pills-row" }, handlePill(x), pill(stageLabel(x.stage), colColor(stageLabel(x.stage))),
        x.thread_url ? h("a", { class: "btn", href: x.thread_url, target: "_blank", rel: "noopener" }, "Open in Gmail", icon("external", 14)) : null),
      h("div", { class: "facts" },
        h("div", {}, h("span", {}, "Email"), x.email),
        h("div", {}, h("span", {}, "Where"), [x.country, city(x.tz)].filter(Boolean).join(", ") || "Not known"),
        h("div", {}, h("span", {}, "Car"), [x.brand, x.model].filter(Boolean).join(" ") || "None"),
        h("div", {}, h("span", {}, "Inbox"), x.inbox),
        h("div", {}, h("span", {}, "They last wrote"), x.in_at ? fullIST(x.in_at) : "Not known"),
        h("div", {}, h("span", {}, "We last wrote"), x.out_at ? fullIST(x.out_at) : "Not known"),
        x.quote_value != null ? h("div", {}, h("span", {}, "Quoted"), money(x.quote_value, x.currency)) : null,
        x.sale_value != null ? h("div", {}, h("span", {}, "Paid"), money(x.sale_value, x.currency)) : null),
      x.in_text ? [h("h4", {}, "What they said last"), h("pre", { class: "said" }, x.in_text)] : null,
      x.in_summary ? h("p", { class: "note" }, x.in_summary) : null,
      x.note ? [h("h4", {}, `Where it stands${x.note_at ? `, as of ${dayLabel(istDate(x.note_at))}` : ""}`), h("p", { class: "note" }, x.note)] : null,
      x.draft ? [
        h("h4", {}, `The AI's latest ${x.draft.kind === "nudge" ? "follow up" : "reply"}${x.draft.version > 1 ? `, version ${x.draft.version}` : ""}`),
        h("div", { class: "pills-row", style: "margin-top:0" }, draftPill(x.draft), h("span", { class: "cell-sub" }, ago(x.draft.updated_at))),
        x.draft.body ? h("pre", { class: "said" }, x.draft.body) : null,
        x.draft.reason ? h("p", { class: "note", style: "margin-top:8px" }, x.draft.reason) : null,
        x.draft.question ? h("p", { class: "note", style: "margin-top:8px" }, `Asked the expert: ${x.draft.question}`) : null,
        (x.draft.flags || []).length ? h("p", { class: "note", style: "margin-top:8px;color:var(--bad-text)" }, `To check: ${x.draft.flags.join("; ")}`) : null,
      ] : null,
      h("h4", {}, "History in the system"), timeline);
    document.querySelectorAll(".drawer, .drawer-bg").forEach((n) => n.remove());
    document.body.append(bg, panel);
    panel.querySelector(".close").focus();
    document.addEventListener("keydown", escClose);

    let detail;
    try { detail = S.demo ? { events: [], emails: [] } : await rpc("dashboard_lead", { p_key: S.key, p_lead: x.lead_id }); }
    catch (e) { detail = null; }
    if (S.drawerId !== "handle:" + id) return;
    const lead = S.data.byId.get(x.lead_id) || { created_at: x.handed_at };
    timeline.replaceChildren(...buildTimeline(lead, detail));
  }

  // ---------------------------------------------------------------- notifications
  const daysText = (d) => (d <= 0 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`);

  function viewNotifications() {
    const head = h("div", { class: "hello" }, h("div", { class: "grow" }, h("h1", {}, "Notifications"),
      h("p", {}, "Replies waiting for you, and prospects who have not replied for 3 days. The same list comes to your email every morning at 9:07.")));
    if (!S.data.meta.admin) return h("div", {}, head, h("div", { class: "card empty" }, "Notifications are only on the main dashboard link."));
    if (!S.notes) return h("div", {}, head, h("div", { class: "card empty" }, "Loading the notifications…"));
    const { notes, drafts } = needsYou();
    const replies = notes.filter((n) => n.kind === "reply_needed").sort((a, b) => b.days - a.days);
    const quiet = notes.filter((n) => n.kind === "no_reply").sort((a, b) => a.days - b.days);
    const group = (title, sub, items) => items.length ? [h("div", { class: "day-head" }, `${title} · ${items.length}`, sub ? h("span", { class: "muted", style: "font-weight:400" }, ` ${sub}`) : null),
      h("div", { class: "list-card" }, items)] : null;
    const body = [
      group("Waiting for your reply", "", replies.map((n) => noteItem(n, `wrote ${daysText(n.days)}`, "var(--critical)"))),
      group("AI drafts waiting for your OK", "answer the Approve email with send, or say what to change", drafts.map(draftNoteItem)),
      group("No reply for 3 days or more", "", quiet.map((n) => noteItem(n, `our last email was ${daysText(n.days)}`, "var(--warning)"))),
    ].filter(Boolean);
    return h("div", {}, head, body.length ? body : h("div", { class: "card empty" }, "Nothing needs you right now."));
  }

  function noteItem(n, what, color) {
    const open = () => openHandle(n.handle_id);
    return h("div", { class: "item", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
      h("div", { class: "time" }, h("b", {}, n.days <= 0 ? "Today" : `${n.days} d`), h("span", { class: "cell-sub" }, n.kind === "reply_needed" ? "waiting" : "quiet")),
      h("div", { class: "body" },
        h("div", { class: "cell-main" }, `${n.name} · ${n.company}`),
        h("div", { class: "sum" }, `${n.watched ? `${n.inbox_name}'s inbox` : "Main Gmail"}: ${what}`),
        n.watched ? null : h("div", { class: "cell-sub" }, "The system does not read the main Gmail yet, so check the thread for a reply.")),
      h("div", { class: "side-r" }, pill(n.kind === "reply_needed" ? "Reply needed" : "No reply yet", color),
        n.thread_url ? h("a", { class: "btn", href: n.thread_url, target: "_blank", rel: "noopener", onclick: (e) => e.stopPropagation() }, "Open in Gmail", icon("external", 14)) : null,
        S.demo ? null : h("button", { class: "btn", onclick: (e) => { e.stopPropagation(); dismissNote(n); } }, "Dismiss")));
  }

  function draftNoteItem(x) {
    const open = () => openHandle(x.id);
    return h("div", { class: "item", role: "button", tabindex: 0, onclick: open, onkeydown: onEnter(open) },
      h("div", { class: "time" }, h("b", {}, ago(x.draft.updated_at)), h("span", { class: "cell-sub" }, `version ${x.draft.version}`)),
      h("div", { class: "body" }, h("div", { class: "cell-main" }, `${x.name} · ${x.company}`),
        x.draft.body ? h("div", { class: "quote" }, clip(x.draft.body, 200)) : null),
      h("div", { class: "side-r" }, draftPill(x.draft)));
  }

  async function dismissNote(n) {
    try {
      await rpc("notification_dismiss", { p_key: S.key, p_id: n.id });
      S.notes = (S.notes || []).filter((x) => x.id !== n.id);
    } catch (e) { /* the next refresh shows it again */ }
    renderView();
  }

  // The knowledge base: what the AI may use when it writes. The owner adds to it here.
  function kbTab(kb) {
    const f = S.kbDraft;
    const kind = h("select", { class: "sel", "aria-label": "Type", "data-focus-id": "kb-kind" },
      KB_KINDS.map(([v, t]) => h("option", { value: v, selected: f.kind === v ? true : null }, t)));
    kind.addEventListener("change", () => { f.kind = kind.value; renderView(); });
    const field = (key, tag, attrs) => {
      const n = h(tag, { ...attrs, "data-focus-id": "kb-" + key, "data-scroll-id": tag === "textarea" ? "kb-" + key : null });
      n.value = f[key];
      n.addEventListener("input", () => { f[key] = n.value; });
      return n;
    };
    const form = h("section", { class: "card kb-form" },
      h("div", { class: "head" }, h("h3", {}, "Add to the knowledge base"), h("span", { class: "sub" }, "What the AI may use when it writes replies")),
      h("div", { class: "kb-grid" },
        h("label", {}, h("span", {}, "Type"), kind),
        h("label", {}, h("span", {}, "Title"), field("title", "input", { type: "text", placeholder: "e.g. Launch film for a client", maxlength: 200 })),
        h("label", {}, h("span", {}, "Link"), field("url", "input", { type: "url", placeholder: "https://", maxlength: 1000 })),
        h("label", {}, h("span", {}, f.kind === "loom" ? "Brand" : "Brand (optional)"), field("brand", "input", { type: "text", placeholder: "e.g. Bristol", maxlength: 100 }))),
      h("label", { class: "kb-text" }, h("span", {}, KB_HINT[f.kind]), field("body", "textarea", { rows: 7, placeholder: KB_HINT[f.kind] })),
      h("div", { class: "kb-actions" },
        h("button", { class: "btn white", onclick: saveKb, disabled: S.kbBusy || S.demo ? true : null }, S.kbBusy ? "Saving…" : "Save"),
        S.demo ? h("span", { class: "muted", style: "font-size:13px" }, "Sample data: saving is off.") : null,
        S.kbMsg ? h("span", { class: S.kbMsg.ok ? "ok-text" : "bad-text", role: "status" }, S.kbMsg.text) : null));
    const list = kb.length ? h("div", { class: "list-card" }, kb.map(kbItem))
      : h("div", { class: "card empty" }, "Nothing here yet. Add your YouTube films with their transcripts, the Looms you have made, your prices, and anything else the AI should know.");
    return h("div", {}, form, h("div", { class: "day-head" }, `${kb.length} ${kb.length === 1 ? "item" : "items"}`), list);
  }

  function kbItem(b) {
    const label = (KB_KINDS.find(([v]) => v === b.kind) || [b.kind, b.kind])[1];
    const full = S.kbOpen.has(b.id) ? S.kbBodies.get(b.id) : null;
    return h("div", { class: "item kb-item" },
      h("div", { class: "time" }, pill(label, "var(--s7)")),
      h("div", { class: "body" },
        h("div", { class: "cell-main" }, b.title),
        h("div", { class: "cell-sub" }, [b.brand, b.chars ? `${num(b.chars)} characters` : null, `added ${dayLabel(istDate(b.created_at))}`].filter(Boolean).join(" · ")),
        b.url ? h("a", { class: "kb-link", href: b.url, target: "_blank", rel: "noopener" }, b.url) : null,
        full != null ? h("pre", { class: "said" }, full) : b.preview ? h("div", { class: "quote" }, b.chars > 400 ? b.preview + "…" : b.preview) : null),
      h("div", { class: "side-r" },
        b.chars > 400 ? h("button", { class: "btn", onclick: () => toggleKb(b.id) }, S.kbOpen.has(b.id) ? "Show less" : "Show all") : null,
        S.demo ? null : h("button", { class: "btn", onclick: () => removeKb(b) }, "Remove")));
  }

  async function toggleKb(id) {
    if (S.kbOpen.has(id)) { S.kbOpen.delete(id); renderView(); return; }
    if (!S.kbBodies.has(id)) {
      try {
        const item = await rpc("kb_item", { p_key: S.key, p_id: id });
        S.kbBodies.set(id, item ? item.body || "" : "");
      } catch (e) { return; }
    }
    S.kbOpen.add(id);
    renderView();
  }

  function kbMessage(ok, text) { S.kbMsg = { ok, text }; renderView(); }

  async function saveKb() {
    const f = S.kbDraft, title = f.title.trim(), url = f.url.trim(), body = f.body.trim();
    if (!title) return kbMessage(false, "Give it a title.");
    if (url && !/^https?:\/\/\S+$/i.test(url)) return kbMessage(false, "The link must start with https://");
    if (!url && !body) return kbMessage(false, "Add a link or some text.");
    if (body.length > 200000) return kbMessage(false, "The text is too long: 200,000 characters at most.");
    S.kbBusy = true;
    S.kbMsg = null;
    renderView();
    try {
      await rpc("kb_add", { p_key: S.key, p_kind: f.kind, p_title: title, p_url: url || null, p_brand: f.brand.trim() || null, p_body: body || null });
      S.kbDraft = { kind: f.kind, title: "", url: "", brand: "", body: "" };
      S.kbMsg = { ok: true, text: `Saved "${title}".` };
      await loadAI();
    } catch (e) {
      S.kbMsg = { ok: false, text: "Could not save. Check the connection and try again." };
    }
    S.kbBusy = false;
    renderView();
  }

  async function removeKb(b) {
    if (!confirm(`Remove "${b.title}" from the knowledge base?`)) return;
    try {
      await rpc("kb_remove", { p_key: S.key, p_id: b.id });
      S.kbOpen.delete(b.id);
      S.kbMsg = { ok: true, text: `Removed "${b.title}".` };
      await loadAI();
    } catch (e) {
      S.kbMsg = { ok: false, text: "Could not remove it. Try again." };
    }
    renderView();
  }

  // ---------------------------------------------------------------- one lead, in full
  async function openLead(id) {
    const l = S.data && S.data.byId.get(id);
    if (!l) return;
    S.drawerId = id;
    const bg = h("div", { class: "drawer-bg", onclick: closeDrawer });
    const timeline = h("ul", { class: "timeline" }, h("li", {}, h("span", { class: "muted" }, "Loading the history…")));
    const panel = h("aside", { class: "drawer", role: "dialog", "aria-modal": "true", "aria-label": l.name },
      h("button", { class: "icon-btn close", "aria-label": "Close", onclick: closeDrawer }, icon("x", 14)),
      h("div", { class: "muted" }, l.account_name ? `${l.account_name}'s lead` : "Not given to an account yet"),
      h("h2", {}, l.name), h("div", { class: "ink2" }, `${l.title ? l.title + ", " : ""}${l.company}`),
      h("div", { style: "margin-top:10px;display:flex;gap:8px;flex-wrap:wrap" }, stagePill(l),
        l.thread_url ? h("a", { class: "btn", href: l.thread_url, target: "_blank", rel: "noopener" }, "Open in Gmail", icon("external", 14)) : null),
      h("div", { class: "facts" },
        h("div", {}, h("span", {}, "Email"), l.email),
        h("div", {}, h("span", {}, "Where"), `${l.country || ""}${l.tz ? ", " + city(l.tz) : ""}`),
        h("div", {}, h("span", {}, "Car"), [l.brand, l.model].filter(Boolean).join(" ") || "None"),
        h("div", {}, h("span", {}, "Next email"), nextText(l))),
      h("div", {}, progressBars(l)),
      timeline);
    document.querySelectorAll(".drawer, .drawer-bg").forEach((n) => n.remove());
    document.body.append(bg, panel);
    panel.querySelector(".close").focus();
    document.addEventListener("keydown", escClose);

    let detail;
    try { detail = S.demo ? demoLead(l) : await rpc("dashboard_lead", { p_key: S.key, p_lead: id }); }
    catch (e) { detail = null; }
    if (S.drawerId !== id) return;
    timeline.replaceChildren(...buildTimeline(l, detail));
  }
  function escClose(e) { if (e.key === "Escape") closeDrawer(); }
  function closeDrawer() {
    S.drawerId = null;
    document.querySelectorAll(".drawer, .drawer-bg").forEach((n) => n.remove());
    document.removeEventListener("keydown", escClose);
  }

  function demoLead(l) {
    const events = [];
    for (const [step, at] of Object.entries(l.sent)) events.push({ type: "sent", at, step: Number(step) });
    for (const r of S.data.replies.filter((x) => x.lead_id === l.id)) events.push({ type: r.type, at: r.at, intent: r.intent, summary: r.summary, text: r.text, return_date: r.return_date });
    if (l.evidence) events.push({ type: "stage_change", at: l.stage_updated_at || l.last_activity, stage_to: l.stage, evidence: l.evidence });
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    return { events, emails: [] };
  }

  function buildTimeline(l, detail) {
    if (!detail) return [h("li", {}, h("span", { class: "muted" }, "Could not load the history. Try again in a moment."))];
    const bodies = new Map((detail.emails || []).filter((e) => e.status === "sent").map((e) => [e.step, e]));
    const items = [h("li", { style: "--tl:var(--muted)" }, h("div", { class: "when" }, fullIST(l.created_at)), h("div", { class: "what" }, "Added as a lead"))];
    for (const e of detail.events || []) {
      let what, color = "var(--muted)", extra = null;
      if (e.type === "sent") {
        what = `Email ${e.step} sent`; color = "var(--s1)";
        const b = bodies.get(e.step);
        if (b) extra = h("details", {}, h("summary", {}, b.subject), h("pre", {}, b.body));
      } else if (e.type === "reply" || e.type === "colleague_reply") {
        what = e.type === "reply" ? "They replied" : "A colleague replied"; color = "var(--s7)";
        extra = [e.summary ? h("div", { class: "ink2" }, e.summary) : null, e.text ? h("pre", {}, e.text) : null];
      } else if (e.type === "ooo") {
        what = `Out of office${e.return_date ? ", back " + dayLabel(e.return_date) : ""}`; color = "var(--warning)";
      } else if (e.type === "bounce") { what = "Bounced"; color = "var(--critical)"; }
      else if (e.type === "unsubscribe") { what = "Asked to stop"; color = "var(--critical)"; }
      else if (e.type === "team_message" || e.type === "team_reply") {
        what = "Your team replied in the thread"; color = "var(--good)";
        extra = e.text ? h("details", {}, h("summary", {}, "Show the message"), h("pre", {}, e.text)) : null;
      } else if (e.type === "stage_change") {
        what = `Stage: ${String(e.stage_to || "").replace(/_/g, " ")}`; color = "var(--s3)";
        extra = e.evidence ? h("div", { class: "ink2" }, `"${e.evidence}"`) : null;
      } else if (e.type === "status_change") {
        what = `Status: ${String(e.stage_to || e.reason || "").replace(/_/g, " ")}`;
      } else if (e.type === "auto_reply") { what = "Automatic reply"; }
      else if (e.type === "error") { what = "Sending problem"; color = "var(--critical)"; }
      else what = e.type;
      items.push(h("li", { style: `--tl:${color}` }, h("div", { class: "when" }, fullIST(e.at)), h("div", { class: "what" }, what), extra));
    }
    for (const e of (detail.emails || []).filter((x) => x.status === "planned")) {
      items.push(h("li", { style: "--tl:var(--warning)" }, h("div", { class: "when" }, fullIST(e.send_at)), h("div", { class: "what" }, `Email ${e.step} planned`),
        h("details", {}, h("summary", {}, e.subject), h("pre", {}, e.body))));
    }
    return items;
  }

  // ---------------------------------------------------------------- sign in and out
  function forgetKey() {
    S.key = null;
    try { localStorage.removeItem(KEY_STORE); } catch (e) { /* ignore */ }
  }
  function signOut() {
    if (!confirm("Sign out of the dashboard on this device? You will need your private link to come back.")) return;
    forgetKey();
    renderLock();
  }
  function renderLock(message) {
    closeDrawer();
    const input = h("input", { type: "password", placeholder: "Paste your private dashboard link", "aria-label": "Private dashboard link", autocomplete: "off" });
    const submit = () => {
      const m = input.value.match(/key=([A-Za-z0-9]{32,})/) || input.value.trim().match(/^([A-Za-z0-9]{32,})$/);
      if (!m) { alert("That does not look like a dashboard link."); return; }
      try { localStorage.setItem(KEY_STORE, m[1]); } catch (e) { /* ignore */ }
      S.key = m[1];
      start();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
    document.getElementById("root").replaceChildren(h("div", { class: "lock-screen" }, h("div", { class: "lock-card" },
      icon("waves", 36, { "stroke-width": 2.2 }),
      h("h1", {}, "Outreach"),
      h("p", {}, message || "Open your private dashboard link once on this device and it stays signed in. Or paste the link here."),
      input,
      h("button", { class: "btn white", onclick: submit }, "Open the dashboard"),
      h("p", { style: "margin:16px 0 0;font-size:13px" }, h("a", { href: "/dashboard?demo#/overview" }, "See it with sample data")))));
  }

  // ---------------------------------------------------------------- start
  function parseRoute() {
    const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
    return { name: parts[0] || "overview", param: parts[1] ? decodeURIComponent(parts[1]) : null };
  }
  let started = false;
  function start() {
    S.route = parseRoute();
    renderShell();
    load();
    if (started) return;
    started = true;
    setInterval(() => { if (document.visibilityState === "visible" && (S.key || S.demo)) load(); }, REFRESH_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && (S.key || S.demo) && (!S.updatedAt || Date.now() - S.updatedAt.getTime() > 30000)) load();
    });
    window.addEventListener("hashchange", () => {
      const prev = S.route;
      S.route = parseRoute();
      closeDrawer();
      renderView();
      if (prev.name !== S.route.name || prev.param !== S.route.param) window.scrollTo(0, 0);
    });
    let t = null;
    window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(() => S.redraws.forEach((f) => f()), 150); });
  }

  function boot() {
    S.demo = new URLSearchParams(location.search).has("demo");
    const m = location.hash.match(/key=([A-Za-z0-9]{32,})/);
    if (m) {
      S.key = m[1];
      try { localStorage.setItem(KEY_STORE, m[1]); } catch (e) { /* ignore */ }
      history.replaceState(null, "", location.pathname + location.search + "#/overview");
    } else {
      try { S.key = localStorage.getItem(KEY_STORE); } catch (e) { S.key = null; }
    }
    if (!S.demo && !S.key) { renderLock(); return; }
    start();
  }
  boot();
})();
