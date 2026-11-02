import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { CHILD_ENV } from "../lib/child-pi.ts";
import { FRESH_MS, QUOTA_PROVIDERS, SubscriptionUsage } from "../lib/subscription-usage.mts";
import { UsageHistory } from "../lib/usage-history.ts";
import { mergeUsageHistory } from "../lib/usage-migration.ts";
import { closeDb, emptyRun, foldMessages, openDb, saveCompaction, saveRun } from "./db.ts";
import { buildHtml, money, startOfToday, tokens, totals } from "./report.ts";

export default function (pi: ExtensionAPI): void {
  let startedAt = 0;
  let history: UsageHistory | undefined;
  let historyWarning = false;
  let quotaTimer: ReturnType<typeof setInterval> | undefined;
  let sampling: Promise<void> | undefined;
  const quotaAbort = new AbortController();
  const quotas = new SubscriptionUsage();

  function record(ctx: ExtensionContext, action: (db: UsageHistory) => void): void {
    try {
      history ??= new UsageHistory(openDb());
      action(history);
    } catch {
      if (!historyWarning) ctx.ui.notify("Usage history could not be saved; some observations will be missing.", "warning");
      historyWarning = true;
    }
  }

  function sampleQuota(ctx: ExtensionContext): Promise<void> {
    if (process.env[CHILD_ENV] || quotaAbort.signal.aborted) return Promise.resolve();
    sampling ??= Promise.all(QUOTA_PROVIDERS.map(async (provider) => {
      const snapshot = await quotas.refresh(provider, quotaAbort.signal);
      if (snapshot && !quotaAbort.signal.aborted) record(ctx, (db) => db.recordQuota(provider, snapshot));
    })).then(() => {}).finally(() => { sampling = undefined; });
    return sampling;
  }

  async function mergeLegacy(ctx: ExtensionContext): Promise<void> {
    if (process.env[CHILD_ENV]) return;
    try {
      await mergeUsageHistory(openDb(), join(getAgentDir(), "usage-history", "history.db"), join(getAgentDir(), "usage-backups"));
    } catch {
      ctx.ui.notify("Legacy usage history was not merged. Original data is retained; /stat will retry.", "warning");
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    openDb();
    await mergeLegacy(ctx);
    record(ctx, () => {});
    void sampleQuota(ctx);
    if (!process.env[CHILD_ENV] && ctx.mode === "tui" && !quotaTimer) {
      quotaTimer = setInterval(() => { void sampleQuota(ctx); }, FRESH_MS);
      quotaTimer.unref();
    }
  });

  pi.on("agent_start", (_event, ctx) => {
    startedAt = Date.now();
    void sampleQuota(ctx);
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const message = event.message;
    record(ctx, (db) => db.recordRequest({
      sessionId: ctx.sessionManager.getSessionId(),
      parentSessionId: process.env.PI_USAGE_PARENT_SESSION || undefined,
      cwd: ctx.cwd,
      source: process.env.PI_USAGE_SOURCE ?? (process.env[CHILD_ENV] ? "child" : "main"),
      thinking: message.thinkingLevel ?? ctx.thinkingLevel ?? "unrecorded",
    }, message));
  });

  pi.on("agent_end", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const run = emptyRun(randomUUID(), sessionId, ctx.cwd, startedAt || Date.now());
    saveRun(openDb(), foldMessages(run, event.messages));
    void sampleQuota(ctx);
  });

  pi.on("session_compact", (event, ctx) => {
    const e = event.compactionEntry;
    saveCompaction(openDb(), e.id, ctx.sessionManager.getSessionId(), Date.parse(e.timestamp) || Date.now(), e.tokensBefore, e.usage?.cost.total ?? 0);
  });

  pi.on("session_shutdown", async () => {
    if (quotaTimer) clearInterval(quotaTimer);
    quotaAbort.abort();
    await sampling;
    history?.close();
    closeDb();
  });

  pi.registerCommand("stat", {
    description: "Open usage stats dashboard in browser",
    handler: async (_args, ctx) => {
      await mergeLegacy(ctx);
      await sampleQuota(ctx);
      const path = join(tmpdir(), "pi-stats.html");
      writeFileSync(path, buildHtml(openDb()), "utf8");
      execFile(process.platform === "darwin" ? "open" : "xdg-open", [path]).on("error", () => {});
      ctx.ui.notify(`Stats: ${path}`, "info");
    },
  });

  pi.registerCommand("cost", {
    description: "Show today's cost",
    handler: async (_args, ctx) => {
      const t = totals(openDb(), startOfToday());
      ctx.ui.notify(`Today: ${money(t.cost)} · ${t.runs} prompts · ${tokens(t.tokens)} tok`, "info");
    },
  });
}
