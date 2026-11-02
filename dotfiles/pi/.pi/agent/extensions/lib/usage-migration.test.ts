import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UsageHistory } from "./usage-history.ts";
import { mergeUsageHistory } from "./usage-migration.ts";

const message = {
  provider: "anthropic", model: "claude", stopReason: "stop", timestamp: 1,
  usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total: 0.5 } },
};

test("merges legacy history once, keeps the source, and writes private backups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "usage-merge-"));
  try {
    const legacyDir = join(dir, "usage-history");
    const legacy = new UsageHistory(join(legacyDir, "history.db"));
    legacy.recordRequest({ sessionId: "s", cwd: "/p", source: "main", thinking: "low" }, message);
    legacy.recordQuota("anthropic", { fetchedAt: 2, windows: [{ label: "5h" as const, remaining: 40 }] });
    legacy.close();

    const target = new DatabaseSync(":memory:");
    new UsageHistory(target);
    const backups = join(dir, "backups");
    await mergeUsageHistory(target, join(legacyDir, "history.db"), backups);
    await mergeUsageHistory(target, join(legacyDir, "history.db"), backups);

    assert.equal(target.prepare("SELECT count(*) AS n FROM requests").get()?.n, 1);
    assert.equal(target.prepare("SELECT remaining FROM quota").get()?.remaining, 40);
    assert.ok(existsSync(join(legacyDir, "history.db")));
    const files = readdirSync(backups);
    assert.equal(files.length, 2);
    for (const file of files) assert.equal(statSync(join(backups, file)).mode & 0o777, 0o600);
    target.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
