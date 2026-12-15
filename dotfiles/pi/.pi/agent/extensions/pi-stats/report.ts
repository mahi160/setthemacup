import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

type Totals = { runs: number; sessions: number; cost: number; tokens: number; cache: number; errors: number };
type Row = Record<string, string | number>;

const PALETTES = {
  gruvbox: {
    bg: "#1d2021", fg: "#d4be98", title: "#d8a657", head: "#a9b665", muted: "#928374",
    card: "#282828", accent: "#e78a4e", bar: "#7daea3", hover: "#d8a657", line: "#32302f",
    light: { bg: "#f9f5d7", card: "#fbf1c7", fg: "#3c3836", muted: "#665c54", accent: "#af3a03", bar: "#427b58", line: "#d5c4a1" },
  },
  "kanagawa-wave": {
    bg: "#16161d", fg: "#dcd7ba", title: "#e6c384", head: "#98bb6c", muted: "#727169",
    card: "#1f1f28", accent: "#ffa066", bar: "#7e9cd8", hover: "#e6c384", line: "#2a2a37",
    light: { bg: "#f2ecbc", card: "#e7dba0", fg: "#545464", muted: "#625e5a", accent: "#b35b00", bar: "#4d699b", line: "#c9c5ac" },
  },
  everforest: {
    bg: "#1e2326", fg: "#d3c6aa", title: "#dbbc7f", head: "#a7c080", muted: "#859289",
    card: "#272e33", accent: "#e69875", bar: "#7fbbb3", hover: "#dbbc7f", line: "#2e383c",
    light: { bg: "#fdf6e3", card: "#f4f0d9", fg: "#5c6a72", muted: "#58635a", accent: "#9d5827", bar: "#3c6f63", line: "#d3d6c6" },
  },
};

// ~/.config/theme: written by bin/theme
function palette() {
  try {
    const name = readFileSync(join(homedir(), ".config/theme"), "utf8").trim();
    return PALETTES[name as keyof typeof PALETTES] ?? PALETTES["kanagawa-wave"];
  } catch {
    return PALETTES["kanagawa-wave"];
  }
}
const TOTALS = `
  SELECT COUNT(*) AS runs, COUNT(DISTINCT session_id) AS sessions,
         COALESCE(SUM(cost), 0) AS cost,
         COALESCE(SUM(input + output + cache_read + cache_write), 0) AS tokens,
         COALESCE(SUM(cache_read) * 1.0 / NULLIF(SUM(input + cache_read + cache_write), 0), 0) AS cache,
         COUNT(error) AS errors
  FROM runs WHERE started_at >= ?`;

export function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function totals(db: DatabaseSync, since: number): Totals {
  return db.prepare(TOTALS).get(since) as Totals;
}

export const money = (n: number) => `$${n.toFixed(2)}`;
export const tokens = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${n}`;

function streak(db: DatabaseSync, now: number): number {
  const days = new Set(
    (db.prepare("SELECT DISTINCT date(started_at / 1000, 'unixepoch', 'localtime') AS d FROM runs WHERE started_at <= ?").all(now) as Row[]).map((r) => r.d),
  );
  const d = new Date();
  const key = () => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  if (!days.has(key())) d.setDate(d.getDate() - 1);
  let n = 0;
  while (days.has(key())) {
    n += 1;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

type ModelUsage = {
  provider: string; model: string; runs: number; requests: number;
  input: number; output: number; cacheRead: number; cacheWrite: number; cost: number;
};

function modelIdentity(model: string): { family: string; version: string } {
  const claude = /^claude-(?:(sonnet|opus|haiku)-(\d+(?:[.-]\d+)?)(.*)|(\d+(?:[.-]\d+)?)-(sonnet|opus|haiku)(.*))$/.exec(model);
  if (claude) {
    const version = (claude[2] ?? claude[4]).replace(/-/g, ".");
    return { family: claude[1] ?? claude[5], version: version + (claude[3] ?? claude[6]) };
  }
  const generic = /^(.*?)-(\d.*)$/.exec(model);
  return generic ? { family: generic[1], version: generic[2] } : { family: model || "Unknown model", version: model || "Unknown model" };
}

function modelPanel(db: DatabaseSync, since: number, until: number, title: string): string {
  const models = db.prepare(`
    SELECT provider, model, COUNT(*) AS runs, SUM(requests) AS requests,
           SUM(input) AS input, SUM(output) AS output,
           SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(cost) AS cost
    FROM runs WHERE started_at >= ? AND started_at <= ?
    GROUP BY provider, model ORDER BY cost DESC, provider, model`).all(since, until) as ModelUsage[];
  const providers = new Map<string, Map<string, ModelUsage[]>>();
  for (const m of models) {
    const provider = m.provider || "Unknown provider";
    let families = providers.get(provider);
    if (!families) providers.set(provider, families = new Map());
    const { family } = modelIdentity(m.model);
    const versions = families.get(family);
    if (versions) versions.push(m);
    else families.set(family, [m]);
  }
  const summary = (label: string, rows: ModelUsage[]) => {
    const sum = rows.reduce((a, m) => ({
      runs: a.runs + m.runs, requests: a.requests + m.requests, cost: a.cost + m.cost,
      tokens: a.tokens + m.input + m.output + m.cacheRead + m.cacheWrite,
    }), { runs: 0, requests: 0, cost: 0, tokens: 0 });
    return `<summary><strong>${esc(label)}</strong><span>${sum.runs} prompts · ${sum.requests} requests · ${tokens(sum.tokens)} tok · ${money(sum.cost)}</span></summary>`;
  };
  const groups = [...providers].map(([provider, families]) => {
    const rows = [...families.values()].flat();
    const groups = [...families].map(([family, versions]) => {
      const head = ["Version / model", "Prompts", "Requests", "Input", "Output", "Cache read", "Cache write", "Total tok", "Cost"];
      const body = versions.map((m) => `<tr><th scope="row">${esc(modelIdentity(m.model).version)}<small>${esc(m.model)}</small></th>${[
        m.runs, m.requests, tokens(m.input), tokens(m.output), tokens(m.cacheRead), tokens(m.cacheWrite),
        tokens(m.input + m.output + m.cacheRead + m.cacheWrite), money(m.cost),
      ].map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("");
      return `<details open>${summary(family, versions)}<div class="model-table" tabindex="0" role="region" aria-label="${esc(provider)} / ${esc(family)} usage"><table><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div></details>`;
    }).join("");
    return `<details>${summary(provider, rows)}<div class="model-families">${groups}</div></details>`;
  }).join("");
  return `<section class="model-usage"><h2>Models · ${title}</h2><p>Provider → family → version. Usage is attributed to the last model recorded per prompt; compactions are excluded.</p>${groups || "<p>No model usage recorded yet.</p>"}</section>`;
}

export function workflowCacheUsage(db: DatabaseSync, since: number, until: number) {
  return db.prepare(`SELECT source, provider, COUNT(*) AS requests,
    SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite
    FROM requests WHERE timestamp >= ? AND timestamp <= ?
    GROUP BY source, provider ORDER BY source, provider`).all(since, until).map(row => ({
      source: String(row.source), provider: String(row.provider), requests: Number(row.requests),
      input: Number(row.input), output: Number(row.output), cacheRead: Number(row.cacheRead), cacheWrite: Number(row.cacheWrite),
    }));
}

function historyPanels(db: DatabaseSync, since: number, now: number, hasRequests: boolean, hasQuota: boolean): string {
  const coverage = (table: string, column: string) => {
    const row = db.prepare(`SELECT MIN(${column}) AS earliest FROM ${table} WHERE ${column} <= ?`).get(now) as { earliest: number | null };
    return row.earliest === null ? "No history recorded yet." : `History recorded since ${esc(new Date(row.earliest).toLocaleString())}.`;
  };
  const table = (name: string, headers: string[], rows: string) => `<div class="table-scroll" tabindex="0" role="region" aria-label="${name}"><table><thead><tr>${headers.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
  const workflows = hasRequests ? workflowCacheUsage(db, since, now) : [];
  const workflowRows = workflows.map(r => {
    const denominator = r.input + r.cacheRead + r.cacheWrite;
    const ratio = denominator ? `${(100 * r.cacheRead / denominator).toFixed(1)}%` : "—";
    return `<tr><th scope="row">${esc(r.source)}</th>${[
      r.provider, r.requests, tokens(r.input), tokens(r.cacheWrite), tokens(r.cacheRead), tokens(r.output), ratio,
    ].map(value => `<td>${esc(value)}</td>`).join("")}</tr>`;
  }).join("");
  const requests = hasRequests ? db.prepare(`SELECT cwd, provider, model, thinking, source, COUNT(*) AS count,
    SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(cost) AS cost
    FROM requests WHERE timestamp >= ? AND timestamp <= ?
    GROUP BY cwd, provider, model, thinking, source ORDER BY cost DESC, cwd, provider, model, thinking, source`).all(since, now) as Row[] : [];
  const requestRows = requests.map((r) => `<tr><th scope="row">${esc(r.cwd || "Unknown project")}</th>${[r.provider || "Unknown provider", r.model || "Unknown model", r.thinking || "Unknown", r.source || "Unknown", r.count, tokens(Number(r.input)), tokens(Number(r.output)), tokens(Number(r.cacheRead)), tokens(Number(r.cacheWrite)), money(Number(r.cost))].map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("");
  const failures = hasRequests ? db.prepare(`SELECT timestamp, provider, model, error_kind FROM requests
    WHERE timestamp >= ? AND timestamp <= ? AND error_kind IS NOT NULL ORDER BY timestamp DESC LIMIT 8`).all(since, now) as Row[] : [];
  const quota = hasQuota ? db.prepare(`SELECT provider, window, fetched_at, remaining FROM quota q
    WHERE fetched_at >= ? AND fetched_at <= ? AND fetched_at = (SELECT MAX(fetched_at) FROM quota
      WHERE provider = q.provider AND window = q.window AND fetched_at >= ? AND fetched_at <= ?)
    ORDER BY provider, window`).all(since, now, since, now) as Row[] : [];
  const timeline = hasQuota ? db.prepare(`SELECT provider, window, fetched_at, remaining FROM quota
    WHERE fetched_at >= ? AND fetched_at <= ? ORDER BY fetched_at DESC, provider, window LIMIT 40`).all(since, now) as Row[] : [];
  const quotaRows = (rows: Row[]) => rows.map((r) => `<tr><th scope="row">${esc(r.provider)}</th><td>${esc(r.window)}</td><td>${esc(`${r.remaining}%`)}</td><td>${esc(new Date(Number(r.fetched_at)).toLocaleString())}${now - Number(r.fetched_at) > 15 * 60 * 1000 ? " · Stale" : ""}</td></tr>`).join("");
  const quotaHeaders = ["Provider", "Window", "Remaining", "Observed"];
  return `<section class="history-panel"><h2>Request history</h2><p>${hasRequests ? coverage("requests", "timestamp") : "No history recorded yet."} Request history can overlap prompt totals above and is not added to them. API cost is not subscription allowance.</p>
    ${requestRows ? table("Request history", ["Project", "Provider", "Model", "Thinking", "Source", "Requests", "Input", "Output", "Cache read", "Cache write", "API cost"], requestRows) : "<p>No requests recorded for this period.</p>"}
    <h2>Workflow cache efficiency</h2><p>Each request is counted once. Cache reuse = cache read / (input + cache read + cache write). Reported cache tokens are not billed savings; missing upstream metrics may appear as zero.</p>${workflowRows ? table("Workflow cache efficiency", ["Workflow", "Provider", "Requests", "Input", "Cache write", "Cache read", "Output", "Cache reuse"], workflowRows) : "<p>No workflow requests recorded for this period.</p>"}
    <h2>Recent request failures <small>Latest 8</small></h2>${failures.length ? table("Recent request failures", ["Observed", "Provider", "Model", "Failure"], failures.map((r) => `<tr><th scope="row">${esc(new Date(Number(r.timestamp)).toLocaleString())}</th><td>${esc(r.provider)}</td><td>${esc(r.model)}</td><td>${esc(r.error_kind)}</td></tr>`).join("")) : "<p>No request failures recorded for this period.</p>"}</section>
    <section class="history-panel"><h2>Subscription observations</h2><p>${hasQuota ? coverage("quota", "fetched_at") : "No history recorded yet."} Remaining percentages are observed snapshots, not an exact reset time or usage across resets.</p>
    ${quota.length ? table("Latest subscription observations", quotaHeaders, quotaRows(quota)) : "<p>No subscription observations recorded for this period.</p>"}
    ${timeline.length ? `<details><summary>Observation timeline · latest 40</summary>${table("Subscription observation timeline", quotaHeaders, quotaRows(timeline))}</details>` : ""}</section>`;
}

function calendarStart(days: number): number {
  const d = new Date(startOfToday());
  d.setDate(d.getDate() - days + 1);
  return d.getTime();
}

function chart(title: string, daily: Row[], field: "cost" | "runs"): string {
  const peak = Math.max(0, ...daily.map((d) => Number(d[field])));
  const magnitude = peak ? 10 ** Math.floor(Math.log10(peak / 3)) : 1;
  const step = peak ? Math.max(field === "runs" ? 1 : 0.01, Math.ceil(peak / 3 / magnitude) * magnitude) : 0;
  const max = step * 3;
  const format = field === "cost" ? money : (n: number) => n.toLocaleString();
  const bars = daily.map((d) => {
    const value = Number(d[field]);
    return `<div class="lane" tabindex="0" aria-label="${esc(d.day)}: ${format(value)}" title="${esc(d.day)}: ${format(value)}"><span class="chart-tip">${esc(d.day)}: ${format(value)}</span><div class="bar" style="height:${max ? value / max * 100 : 0}%"></div></div>`;
  }).join("");
  const indices = [...new Set(Array.from({ length: 5 }, (_, i) => Math.round(i * (daily.length - 1) / 4)))];
  const dates = indices.map((i) => `<span>${esc(new Date(`${daily[i].day}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</span>`).join("");
  return `<section><h2>${title}</h2><div class="chart-scroll" tabindex="0" role="region" aria-label="${title}"><div class="chart"><div class="ticks">${[max, step * 2, step, 0].map((v) => `<span>${format(v)}</span>`).join("")}</div><div class="plot">${bars}</div></div><div class="dates">${dates}</div></div></section>`;
}

function period(db: DatabaseSync, id: string, label: string, since: number, now: number, hasRequests: boolean, hasQuota: boolean): string {
  const t = db.prepare(`SELECT COUNT(*) AS runs, COUNT(DISTINCT session_id) AS sessions,
    COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(requests), 0) AS requests,
    COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
    COALESCE(SUM(cache_read), 0) AS cacheRead, COALESCE(SUM(cache_write), 0) AS cacheWrite,
    COUNT(error) AS errors, COUNT(DISTINCT date(started_at / 1000, 'unixepoch', 'localtime')) AS days
    FROM runs WHERE started_at >= ? AND started_at <= ?`).get(since, now) as Row;
  const n = (key: string) => Number(t[key]);
  const percent = (a: number, b: number) => `${(b ? a / b * 100 : 0).toFixed(1)}%`;
  const totalTokens = n("input") + n("output") + n("cacheRead") + n("cacheWrite");
  const chartSince = Math.max(since, calendarStart(30));
  const recorded = db.prepare(`SELECT date(started_at / 1000, 'unixepoch', 'localtime') AS day,
    SUM(cost) AS cost, COUNT(*) AS runs FROM runs WHERE started_at >= ? AND started_at <= ?
    GROUP BY day ORDER BY day`).all(chartSince, now) as Row[];
  const byDay = new Map(recorded.map((r) => [r.day, r]));
  const daily: Row[] = [];
  const date = new Date(chartSince);
  while (date.getTime() <= now) {
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    daily.push(byDay.get(key) ?? { day: key, cost: 0, runs: 0 });
    date.setDate(date.getDate() + 1);
  }
  const projects = db.prepare(`SELECT cwd, COUNT(*) AS runs, SUM(cost) AS cost FROM runs
    WHERE started_at >= ? AND started_at <= ? GROUP BY cwd ORDER BY cost DESC, cwd`).all(since, now) as Row[];
  const tools = db.prepare(`SELECT j.key AS tool, SUM(j.value) AS calls FROM runs, json_each(runs.tools) j
    WHERE started_at >= ? AND started_at <= ? AND json_valid(runs.tools)
    GROUP BY j.key ORDER BY calls DESC, j.key`).all(since, now) as Row[];
  const errors = db.prepare(`SELECT started_at, model, error FROM runs WHERE started_at >= ? AND started_at <= ?
    AND error IS NOT NULL ORDER BY started_at DESC LIMIT 8`).all(since, now) as Row[];
  const projectRows = projects.map((p) => {
    const cwd = String(p.cwd);
    const name = cwd ? cwd.replace(/\/+$/, "").split("/").pop() || cwd : "Unknown project";
    return `<tr><th scope="row" title="${esc(cwd || "Unknown project")}">${esc(name)}</th><td>${p.runs}</td><td>${money(Number(p.cost))}</td></tr>`;
  }).join("");
  const toolRows = tools.slice(0, 12).map((t) => `<tr><th scope="row">${esc(t.tool)}</th><td>${esc(t.calls)}</td></tr>`).join("");
  const categories = [["Input", n("input")], ["Output", n("output")], ["Cache read", n("cacheRead")], ["Cache write", n("cacheWrite")]] as const;
  return `<article class="period" id="${id}" aria-label="${label}">
    <section><h2>Overview · ${label}</h2>${n("runs") ? "" : "<p>No prompts recorded for this period yet.</p>"}
    <div class="lead"><span>Total cost</span><strong>${money(n("cost"))}</strong></div>
    <div class="kpis"><div><strong>${n("runs")}</strong><span>Prompts</span></div><div><strong>${n("sessions")}</strong><span>Sessions</span></div>
    <div><strong>${n("requests")}</strong><span>Requests · ${n("runs") ? (n("requests") / n("runs")).toFixed(1) : "0.0"} per prompt</span></div>
    <div><strong>${percent(n("cacheRead"), n("input") + n("cacheRead") + n("cacheWrite"))}</strong><span>Cache reuse of input tokens</span></div></div></section>
    ${historyPanels(db, since, now, hasRequests, hasQuota)}
    <div class="charts">${chart(`Daily cost · ${id === "all" ? "last 30 days" : label}`, daily, "cost")}${chart(`Daily prompts · ${id === "all" ? "last 30 days" : label}`, daily, "runs")}</div>
    <div class="analytics-grid"><section><h2>Token composition <small>${tokens(totalTokens)} total</small></h2><p class="definition">Cache reuse = cache read / (input + cache read + cache write).</p><div class="kpis">${categories.map(([name, value]) => `<div><strong>${tokens(value)}</strong><span>${name} · ${percent(value, totalTokens)} of total</span></div>`).join("")}</div></section>
    <section><h2>Prompt outcomes and activity</h2><div class="kpis"><div><strong>${n("errors")}</strong><span>Final error or abort · ${percent(n("errors"), n("runs"))} of prompts</span></div><div><strong>${money(n("runs") ? n("cost") / n("runs") : 0)}</strong><span>Average cost / prompt</span></div><div><strong>${money(n("sessions") ? n("cost") / n("sessions") : 0)}</strong><span>Average cost / session</span></div><div><strong>${n("days")}</strong><span>Active days</span></div></div></section></div>
    ${modelPanel(db, since, now, label.toLowerCase())}
    <div class="grid">
    <section><h2>Projects</h2>${projectRows ? `<div class="table-scroll" tabindex="0" role="region" aria-label="Projects"><table><thead><tr><th scope="col">Project</th><th scope="col">Prompts</th><th scope="col">Cost</th></tr></thead><tbody>${projectRows}</tbody></table></div>` : "<p>No projects recorded yet.</p>"}</section>
    <section><h2>Tools</h2><p>${tools.reduce((sum, t) => sum + Number(t.calls), 0)} calls · top 12</p>${toolRows ? `<div class="table-scroll" tabindex="0" role="region" aria-label="Tools"><table><thead><tr><th scope="col">Tool</th><th scope="col">Calls</th></tr></thead><tbody>${toolRows}</tbody></table></div>` : "<p>No tool calls recorded yet.</p>"}</section>
    </div>
    <section><h2>Recent prompt errors or aborts <small>Latest 8</small></h2>${errors.length ? errors.map((e) => `<details class="error"><summary>${esc(new Date(Number(e.started_at)).toLocaleString())} · ${esc(e.model || "Unknown model")}</summary><pre>${esc(e.error)}</pre></details>`).join("") : "<p>No prompt errors or aborts recorded.</p>"}</section>
  </article>`;
}

export function buildHtml(db: DatabaseSync): string {
  const now = Date.now();
  const comp = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(cost), 0) AS cost FROM compactions").get() as Row;
  const periods = [["all", "All time", 0], ["today", "Today", calendarStart(1)], ["week", "7 days", calendarStart(7)], ["month", "30 days", calendarStart(30)]] as const;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('requests', 'quota')").all() as { name: string }[];
  const hasRequests = tables.some((table) => table.name === "requests");
  const hasQuota = tables.some((table) => table.name === "quota");
  const c = palette();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>pi stats</title>
<style>
  :root{color-scheme:light dark;--ground:${c.bg};--card:${c.card};--ink:${c.fg};--muted:color-mix(in srgb, ${c.muted} 45%, ${c.fg});--bar:${c.bar};--accent:${c.accent};--line:${c.line}}
  @media(prefers-color-scheme:light){:root{--ground:${c.light.bg};--card:${c.light.card};--ink:${c.light.fg};--muted:${c.light.muted};--bar:${c.light.bar};--accent:${c.light.accent};--line:${c.light.line}}}
  *{box-sizing:border-box}
  body{margin:0;background:var(--ground);color:var(--ink);font:14px/1.5 "Avenir Next",Avenir,system-ui,sans-serif;font-variant-numeric:tabular-nums}
  main{max-width:1280px;margin:auto;padding:28px 32px}
  h1{font-size:24px;letter-spacing:-.03em;margin:0}h1 b{color:var(--bar);margin-right:8px;font-size:30px}
  h2{font-size:16px;font-weight:600;margin:0 0 16px}h2 small{float:right;font-size:12px;font-weight:400;color:var(--muted)}
  p{color:var(--muted);margin:8px 0 16px}a{color:var(--ink)}
  header{display:flex;justify-content:space-between;align-items:center;gap:20px;margin-bottom:24px}header p{font-size:12px;text-align:right;margin:0}
  nav{display:flex;gap:4px;border-bottom:1px solid var(--line);margin-bottom:24px}
  nav a{display:block;min-height:44px;padding:10px 16px;text-decoration:none;color:var(--muted);border-bottom:2px solid transparent}
  nav a:hover{color:var(--ink)}
  body:not(:has(.period:target)) nav a[href="#month"]{border-color:var(--ink);color:var(--ink)}
  ${periods.map(([id]) => `body:has(#${id}:target) nav a[href="#${id}"]{border-color:var(--ink);color:var(--ink)}`).join("\n")}
  .period{display:none;scroll-margin-top:24px}#month{display:block}
  body:has(.period:target) #month{display:none}
  body:has(.period:target) .period:target,body:has(.period:target) #month:target{display:block}
  .period>section,.charts,.analytics-grid,.grid{margin-bottom:24px}
  .period>section:first-child{display:grid;grid-template-columns:1fr 4fr;gap:16px;background:var(--card);padding:20px;border-radius:6px}
  .period>section:first-child h2,.period>section:first-child p{grid-column:1/-1}
  .period>section:first-child h2{margin-bottom:0}
  .lead{min-width:0}.lead span,.kpis span{display:block;color:var(--muted);font-size:12px}
  .lead strong{display:block;font-size:36px;letter-spacing:-.035em;font-weight:600;line-height:1.3}
  .kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px}
  .kpis>div{min-width:0}.kpis strong{display:block;font-size:24px;font-weight:500;line-height:1.5}
  .period>section:first-child .kpis>div{padding-left:20px;border-left:1px solid var(--line)}
  /* Two equal columns plus one 24px gutter close the report's full inner width. */
  .charts,.grid,.analytics-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px}
  .charts>section,.analytics-grid>section,.grid>section{min-width:0;background:var(--card);padding:20px;border-radius:6px}
  .analytics-grid .kpis{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 24px}
  .analytics-grid .kpis strong{font-size:20px}.definition{font-size:12px;margin-bottom:12px}
  .chart-scroll{padding-top:24px;overflow:hidden}
  .chart{display:flex;height:148px}
  .ticks{display:flex;flex-direction:column;justify-content:space-between;text-align:right;color:var(--muted);font-size:11px;min-width:52px;padding-right:12px;line-height:1}
  .plot{position:relative;display:flex;align-items:end;flex:1;gap:3px;border-bottom:1px solid var(--line)}
  .lane{height:100%;flex:1;min-width:0;display:flex;align-items:end;justify-content:center}
  .bar{width:100%;background:var(--bar)}.lane:only-child .bar{max-width:40px}
  .chart-tip{display:none;position:absolute;top:-24px;right:0;font-size:12px;white-space:nowrap;background:var(--card);color:var(--ink)}
  .lane:hover .chart-tip,.lane:focus-visible .chart-tip{display:block}
  .dates{display:flex;justify-content:space-between;padding-left:52px;margin-top:12px;color:var(--muted);font-size:11px}
  .history-panel{min-width:0;background:var(--card);padding:20px;border-radius:6px}
  .history-panel h2:not(:first-child){margin-top:20px}.history-panel summary{cursor:pointer;padding:12px 0}
  .table-scroll,.model-table{overflow:auto;max-width:100%;max-height:390px}
  table{width:100%;border-collapse:separate;border-spacing:0}
  td,th{padding:10px 8px;border-bottom:1px solid var(--line);white-space:nowrap;text-align:right}
  th{color:var(--muted);font-weight:400;font-size:12px}th:first-child{text-align:left}
  thead{position:sticky;top:0;z-index:2;background:var(--card)}
  tbody th:first-child{position:sticky;left:0;z-index:1;background:var(--card);color:var(--ink);max-width:240px;overflow:hidden;text-overflow:ellipsis;font-size:14px}
  .model-usage>p{font-size:12px}.model-usage>details{border-bottom:1px solid var(--line)}
  .model-usage details,.error{background:var(--card);padding:8px 16px;margin:0}
  .model-usage summary,.error summary{cursor:pointer;padding:8px 0;overflow-wrap:anywhere;min-height:40px}
  .model-usage summary span{float:right;color:var(--muted);font-size:12px;margin-left:16px}
  .model-families{padding:12px 0 12px 16px}.model-families details{padding-right:0}
  .model-table tbody th{min-width:180px}
  .model-table small{display:block;color:var(--muted);font-size:12px;overflow-wrap:anywhere;white-space:normal}
  .error{border-bottom:1px solid var(--line)}.error pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;color:var(--muted)}
  footer{border-top:1px solid var(--line);padding-top:16px;color:var(--muted);font-size:12px}
  :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  @media(max-width:1000px){.period>section:first-child{grid-template-columns:1fr}.period>section:first-child .kpis>div{padding-left:0;border:0}.model-usage summary span{float:none;display:block;margin-left:0}}
  @media(max-width:700px){
    main{padding:20px 16px}header{align-items:start}header p{max-width:180px}
    nav a{padding-inline:12px}.kpis{grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
    .charts,.grid,.analytics-grid{grid-template-columns:minmax(0,1fr);gap:16px}
    .charts>section,.analytics-grid>section,.grid>section{padding:16px}
    .model-families{padding-left:0}.model-usage details{padding-inline:12px}
    .model-table tbody th{min-width:140px;max-width:160px}.lead strong{font-size:32px}
  }
</style></head><body><main><header><h1><b aria-hidden="true">π</b>pi stats</h1><p>Snapshot ${esc(new Date(now).toLocaleString())} · Run /stat to refresh</p></header>
<nav aria-label="Date range"><a href="#today">Today</a><a href="#week">7 days</a><a href="#month">30 days</a><a href="#all">All time</a></nav>
${periods.map(([id, label, since]) => period(db, id, label, since, now, hasRequests, hasQuota)).join("")}
<footer>All-time compactions: ${comp.n} · ${money(Number(comp.cost))} (excluded from prompt metrics) · Current streak: ${streak(db, now)} days</footer></main></body></html>`;
}
