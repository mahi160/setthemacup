import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { QuotaProvider, QuotaSnapshot } from "./subscription-usage.mts";

type RequestMeta = { sessionId: string; parentSessionId?: string; cwd: string; source: string; thinking: string };
type RequestMessage = Pick<AssistantMessage, "timestamp" | "provider" | "model" | "stopReason" | "usage" | "errorMessage">;

type ErrorKind = "quota" | "rate_limit" | "auth" | "context" | "server" | "aborted" | "error" | null;

export function classifyError(stopReason: string, errorMessage?: string): ErrorKind {
  if (stopReason === "aborted") return "aborted";
  if (stopReason !== "error") return null;
  const message = errorMessage ?? "";
  if (/quota|insufficient[_\s-]+credits|billing|usage limit/i.test(message)) return "quota";
  if (/rate[_\s-]*limit|too many requests|\b429\b/i.test(message)) return "rate_limit";
  if (/auth|unauthorized|forbidden|api[_\s-]*key|\b40[13]\b/i.test(message)) return "auth";
  if (/context|too many tokens|maximum token/i.test(message)) return "context";
  if (/server|overloaded|\b5\d\d\b/i.test(message)) return "server";
  return "error";
}

export class UsageHistory {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(storage: string | DatabaseSync) {
    this.ownsDb = typeof storage === "string";
    let db: DatabaseSync;
    if (typeof storage === "string") {
      const dir = dirname(storage);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if ((statSync(dir).mode & 0o777) !== 0o700) throw new Error("Usage history requires a private dedicated directory");
      closeSync(openSync(storage, "a", 0o600));
      db = new DatabaseSync(storage, { timeout: 5000 });
    } else {
      db = storage;
    }
    try {
      if (typeof storage === "string") {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
        if (tables.length && !tables.some((table) => table.name === "usage_history_meta")) {
          throw new Error("Not a usage history database");
        }
        chmodSync(storage, 0o600);
      }
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS usage_history_meta (version INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS requests (
          id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, session_id TEXT NOT NULL,
          parent_session_id TEXT, cwd TEXT NOT NULL, source TEXT NOT NULL,
          provider TEXT NOT NULL, model TEXT NOT NULL, thinking TEXT NOT NULL,
          stop_reason TEXT NOT NULL, error_kind TEXT,
          input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL,
          cache_write INTEGER NOT NULL, cost REAL NOT NULL, reasoning INTEGER
        );
        CREATE TABLE IF NOT EXISTS quota (
          provider TEXT NOT NULL, fetched_at INTEGER NOT NULL, window TEXT NOT NULL,
          remaining REAL NOT NULL, UNIQUE(provider, fetched_at, window)
        );
      `);
      db.prepare("INSERT OR IGNORE INTO usage_history_meta VALUES (?)").run(1);
      this.db = db;
    } catch (error) {
      if (this.ownsDb) db.close();
      throw error;
    }
  }

  recordRequest(meta: RequestMeta, message: RequestMessage): void {
    const { usage } = message;
    this.db.prepare("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      randomUUID(), message.timestamp, meta.sessionId, meta.parentSessionId ?? null, meta.cwd, meta.source,
      message.provider, message.model, meta.thinking, message.stopReason, classifyError(message.stopReason, message.errorMessage),
      usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost.total, usage.reasoning ?? null,
    );
  }

  recordQuota(provider: QuotaProvider, snapshot: QuotaSnapshot): void {
    const insert = this.db.prepare("INSERT OR IGNORE INTO quota (provider, fetched_at, window, remaining) VALUES (?,?,?,?)");
    for (const window of snapshot.windows ?? []) insert.run(provider, snapshot.fetchedAt, window.label, window.remaining);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
