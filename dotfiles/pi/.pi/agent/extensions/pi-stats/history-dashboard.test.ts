import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { buildHtml } from "./report.ts";

function database(history = true): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE runs (session_id TEXT DEFAULT 'session', cwd TEXT DEFAULT '', started_at INTEGER DEFAULT 0,
      ended_at INTEGER DEFAULT 0, provider TEXT DEFAULT '', model TEXT DEFAULT '', requests INTEGER DEFAULT 0,
      input INTEGER DEFAULT 0, output INTEGER DEFAULT 0, cache_read INTEGER DEFAULT 0, cache_write INTEGER DEFAULT 0,
      cost REAL DEFAULT 0, tools TEXT DEFAULT '{}', error TEXT);
    CREATE TABLE compactions (cost REAL DEFAULT 0);
  `);
  if (history) db.exec(`
    CREATE TABLE requests (id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, session_id TEXT NOT NULL,
      parent_session_id TEXT, cwd TEXT NOT NULL, source TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      thinking TEXT NOT NULL, stop_reason TEXT NOT NULL, error_kind TEXT, input INTEGER NOT NULL,
      output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL, reasoning INTEGER);
    CREATE TABLE quota (provider TEXT NOT NULL, fetched_at INTEGER NOT NULL, window TEXT NOT NULL,
      remaining REAL NOT NULL, UNIQUE(provider, fetched_at, window));
  `);
  return db;
}

function day(offset: number): number {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date.getTime();
}

function article(html: string, id: string): string {
  const match = html.match(new RegExp(`<article class="period" id="${id}"[^>]*>([\\s\\S]*?)</article>`));
  assert.ok(match);
  return match[1];
}

test("request history respects calendar boundaries and preserves attribution without adding overlapping cost", () => {
  const db = database();
  try {
    db.prepare("INSERT INTO runs (started_at, cost) VALUES (?, ?)").run(day(0), 3);
    const insert = db.prepare(`INSERT INTO requests VALUES (?, ?, 'session', NULL, ?, ?, ?, ?, ?, 'stop', NULL, 10, 20, 30, 40, ?, NULL)`);
    for (const [name, offset] of [["today", 0], ["week", -6], ["month", -29], ["old", -30], ["future", 1]] as const) {
      insert.run(name, day(offset), `/project-${name}`, `source-${name}`, `provider-${name}`, `model-${name}`, `effort-${name}`, 5);
    }
    const html = buildHtml(db);
    for (const [id, included] of [["today", ["today"]], ["week", ["today", "week"]], ["month", ["today", "week", "month"]], ["all", ["today", "week", "month", "old"]]] as const) {
      const panel = article(html, id);
      assert.ok(panel.includes('<span>Total cost</span><strong>$3.00</strong>'));
      assert.ok(panel.includes("Request history can overlap prompt totals above and is not added to them"));
      assert.ok(panel.includes("API cost is not subscription allowance"));
      for (const name of ["today", "week", "month", "old", "future"]) {
        for (const prefix of ["project", "source", "provider", "model", "effort"]) {
          assert.equal(panel.includes(`${prefix}-${name}`), included.some((item) => item === name), `${id}: ${prefix}-${name}`);
        }
      }
      assert.ok(panel.includes("<td>10</td><td>20</td><td>30</td><td>40</td><td>$5.00</td>"));
    }
  } finally {
    db.close();
  }
});

test("quota snapshots are scoped, preserve zero, label stale data and cap the timeline", () => {
  const db = database();
  try {
    const insert = db.prepare("INSERT INTO quota VALUES (?, ?, ?, ?)");
    const now = Date.now();
    for (let i = 0; i < 45; i++) insert.run("provider", now - 20 * 60_000 - i * 1000, "window", i);
    insert.run("old-provider", day(-30), "old-window", 88);
    insert.run("future-provider", day(1), "future-window", 99);
    const html = buildHtml(db);
    const panel = article(html, "all");
    assert.ok(panel.includes('<th scope="row">provider</th><td>window</td><td>0%</td>'));
    assert.ok(panel.includes(" · Stale"));
    assert.ok(panel.includes("old-provider"));
    assert.ok(!panel.includes("future-provider"));
    assert.ok(!article(html, "month").includes("old-provider"));
    const timeline = panel.split("Observation timeline · latest 40")[1].split("</details>")[0];
    assert.equal((timeline.match(/<tr><th scope="row">/g) ?? []).length, 40);
    assert.ok(!timeline.includes("old-provider"));
  } finally {
    db.close();
  }
});

test("history escapes labels and failures, and reports absent tables honestly", () => {
  const db = database();
  try {
    const value = '<img src="x" &>';
    db.prepare(`INSERT INTO requests VALUES ('id', ?, 'session', NULL, ?, ?, ?, ?, ?, 'error', ?, 0, 0, 0, 0, 0, NULL)`)
      .run(Date.now(), value, value, value, value, value, value);
    db.prepare("INSERT INTO quota VALUES (?, ?, ?, 0)").run(value, Date.now(), value);
    const panel = article(buildHtml(db), "all");
    assert.ok(panel.includes("&#60;img src=&#34;x&#34; &#38;&#62;"));
    assert.ok(!panel.includes(value));
    assert.ok(panel.includes("Recent request failures"));
    assert.ok(panel.includes('tabindex="0" role="region"'));
    assert.ok(panel.includes('scope="col"'));
    assert.ok(panel.includes('scope="row"'));
  } finally {
    db.close();
  }
  const legacy = database(false);
  try {
    const panel = article(buildHtml(legacy), "all");
    assert.ok(panel.includes("No history recorded yet."));
    assert.ok(panel.includes("No requests recorded for this period."));
    assert.ok(panel.includes("No subscription observations recorded for this period."));
    assert.ok(!panel.includes("<td>0%</td>"));
  } finally {
    legacy.close();
  }
});
