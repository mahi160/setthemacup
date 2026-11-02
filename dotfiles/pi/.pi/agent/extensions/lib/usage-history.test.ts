import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { classifyError, UsageHistory } from "./usage-history.ts";

const meta = { sessionId: "session-1", cwd: "/project", source: "interactive", thinking: "high" };
const usage = { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, reasoning: 5, totalTokens: 37, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } };
const message = { timestamp: 100, provider: "anthropic", model: "model-a", stopReason: "error" as const, usage, errorMessage: "429 quota exceeded credential-secret" };

function temporary() {
  const root = mkdtempSync(join(tmpdir(), "usage-history-"));
  return { root, path: join(root, "history", "usage.db") };
}

test("records individual responses, retains failures, and never stores message contents or errors", () => {
  const { root, path } = temporary();
  try {
    const history = new UsageHistory(path);
    const response = { ...message, content: [{ type: "text", text: "private-prompt-secret" }] };
    history.recordRequest(meta, response);
    history.recordRequest({ ...meta, sessionId: "session-2", parentSessionId: "session-1", source: "child", thinking: "low" }, {
      ...message, timestamp: 200, provider: "openai", model: "model-b", stopReason: "stop", errorMessage: undefined,
      usage: { ...usage, reasoning: undefined },
    });
    history.close();
    const reopened = new UsageHistory(path);
    reopened.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare("SELECT * FROM requests ORDER BY timestamp").all();
      assert.equal(rows.length, 2);
      assert.notEqual(rows[0].id, rows[1].id);
      assert.deepEqual({ ...rows[0], id: "id" }, {
        id: "id", timestamp: 100, session_id: "session-1", parent_session_id: null, cwd: "/project", source: "interactive",
        provider: "anthropic", model: "model-a", thinking: "high", stop_reason: "error", error_kind: "quota",
        input: 10, output: 20, cache_read: 3, cache_write: 4, cost: 0.25, reasoning: 5,
      });
      assert.equal(rows[1].session_id, "session-2");
      assert.equal(rows[1].parent_session_id, "session-1");
      assert.equal(rows[1].provider, "openai");
      assert.equal(rows[1].model, "model-b");
      assert.equal(rows[1].source, "child");
      assert.equal(rows[1].thinking, "low");
      assert.equal(rows[1].error_kind, null);
      assert.equal(rows[1].reasoning, null);
      const disk = readFileSync(path).toString("latin1");
      assert.ok(!disk.includes("private-prompt-secret"));
      assert.ok(!disk.includes("credential-secret"));
      assert.ok(!disk.includes(message.errorMessage));
    } finally {
      db.close();
    }
    assert.equal(statSync(join(root, "history")).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("classifies failures without returning raw errors", () => {
  assert.equal(classifyError("error", "429 insufficient_quota"), "quota");
  assert.equal(classifyError("error", "429 rate limit"), "rate_limit");
  assert.equal(classifyError("error", "401 unauthorized"), "auth");
  assert.equal(classifyError("error", "context length exceeded"), "context");
  assert.equal(classifyError("error", "503 overloaded"), "server");
  assert.equal(classifyError("aborted"), "aborted");
  assert.equal(classifyError("error", "unexpected"), "error");
  assert.equal(classifyError("stop"), null);
});

test("deduplicates quota windows and skips snapshots without windows", () => {
  const { root, path } = temporary();
  try {
    const history = new UsageHistory(path);
    const snapshot = { fetchedAt: 123, windows: [{ label: "5h" as const, remaining: 45 }, { label: "7d" as const, remaining: 80 }] };
    history.recordQuota("anthropic", snapshot);
    history.recordQuota("anthropic", snapshot);
    history.recordQuota("openai-codex", { fetchedAt: 123 });
    history.recordQuota("openai-codex", { fetchedAt: 123, windows: [] });
    history.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(db.prepare("SELECT * FROM quota ORDER BY window").all().map((row) => ({ ...row })), [
        { provider: "anthropic", fetched_at: 123, window: "5h", remaining: 45 },
        { provider: "anthropic", fetched_at: 123, window: "7d", remaining: 80 },
      ]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("independent workers record one event per assistant response", async () => {
  const { root, path } = temporary();
  try {
    const initial = new UsageHistory(path);
    initial.close();
    const run = () => new Promise<void>((resolve, reject) => {
      const worker = new Worker(`
        const { workerData } = require('node:worker_threads');
        import(workerData.module).then(({ UsageHistory }) => {
          const history = new UsageHistory(workerData.path);
          for (let i = 0; i < 30; i++) history.recordRequest(workerData.meta, workerData.message);
          history.close();
        });
      `, { eval: true, workerData: { module: new URL("./usage-history.ts", import.meta.url).href, path, meta, message } });
      worker.on("error", reject);
      worker.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`Worker exited ${code}`)));
    });
    await Promise.all([run(), run(), run(), run()]);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare("SELECT count(*) AS count, count(DISTINCT id) AS ids, sum(input) AS input FROM requests").get();
      assert.deepEqual({ ...row }, { count: 120, ids: 120, input: 1200 });
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not modify a different SQLite database", () => {
  const { root, path } = temporary();
  try {
    const history = new UsageHistory(path);
    history.close();
    const other = join(root, "history", "other.db");
    const db = new DatabaseSync(other);
    db.exec("CREATE TABLE runs (id TEXT); PRAGMA user_version = 7");
    db.close();
    assert.throws(() => new UsageHistory(other), /Not a usage history database/);
    const check = new DatabaseSync(other, { readOnly: true });
    try {
      assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, 7);
      assert.equal(check.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table'").get()?.count, 1);
    } finally {
      check.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
