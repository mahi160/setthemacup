import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UsageHistory } from "../lib/usage-history.ts";
import { buildHtml, workflowCacheUsage } from "./report.ts";

test("workflow cache totals count requests once within the selected period", () => {
	const db = new DatabaseSync(":memory:");
	try {
		new UsageHistory(db);
		const insert = db.prepare(`INSERT INTO requests VALUES (?, ?, 'session', NULL, '/fixture', ?, ?, 'model', 'low', 'stop', NULL, ?, ?, ?, ?, 0, NULL)`);
		insert.run("a", 10, "orca:scout", "anthropic", 10, 2, 30, 10);
		insert.run("b", 20, "orca:scout", "anthropic", 5, 3, 20, 0);
		insert.run("c", 20, "orca:scout", "tokensbd", 0, 0, 0, 0);
		insert.run("future", 31, "other", "tokensbd", 100, 100, 100, 100);
		assert.deepEqual(workflowCacheUsage(db, 10, 30), [
			{source: "orca:scout", provider: "anthropic", requests: 2, input: 15, output: 5, cacheRead: 50, cacheWrite: 10},
			{source: "orca:scout", provider: "tokensbd", requests: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
		]);
		assert.deepEqual(workflowCacheUsage(db, 21, 30), []);
		db.exec(`CREATE TABLE runs (session_id TEXT, cwd TEXT, started_at INTEGER, ended_at INTEGER, provider TEXT,
			model TEXT, requests INTEGER, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
			cost REAL, tools TEXT, error TEXT); CREATE TABLE compactions (cost REAL);`);
		const all = buildHtml(db).split('<article class="period" id="all"')[1].split("</article>")[0];
		assert.ok(all.includes("Cache reuse = cache read / (input + cache read + cache write)"));
		assert.ok(all.includes("<td>15</td><td>10</td><td>50</td><td>5</td><td>66.7%</td>"));
		assert.ok(all.includes("<td>0</td><td>0</td><td>0</td><td>0</td><td>—</td>"));
	} finally { db.close(); }
});
