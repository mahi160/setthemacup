import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { buildHtml } from "./report.ts";

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE runs (
      session_id TEXT DEFAULT 'session', cwd TEXT DEFAULT '',
      started_at INTEGER DEFAULT 0, ended_at INTEGER DEFAULT 0,
      provider TEXT DEFAULT '', model TEXT DEFAULT '', requests INTEGER DEFAULT 0,
      input INTEGER DEFAULT 0, output INTEGER DEFAULT 0,
      cache_read INTEGER DEFAULT 0, cache_write INTEGER DEFAULT 0,
      cost REAL DEFAULT 0, tools TEXT DEFAULT '{}', error TEXT
    );
    CREATE TABLE compactions (cost REAL DEFAULT 0);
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
  assert.ok(match, `missing ${id} article`);
  return match[1];
}

test("dashboard scopes every prompt metric to its period and excludes future runs", () => {
  const db = database();
  try {
    const insert = db.prepare(`INSERT INTO runs
      (session_id, cwd, started_at, provider, model, requests, cost, tools, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [name, offset, cost] of [
      ["current", 0, 1], ["weekly", -6, 2], ["monthly", -29, 4],
      ["older", -40, 8], ["future", 1, 16],
    ] as const) {
      insert.run(name, `/projects/project-${name}`, day(offset), "provider", `model-${name}`,
        1, cost, JSON.stringify({ [`tool-${name}`]: cost }), `error-${name}`);
    }
    db.prepare("INSERT INTO compactions (cost) VALUES (?)").run(99);
    const html = buildHtml(db);
    for (const [id, cost, count, included] of [
      ["today", "$1.00", 1, ["current"]],
      ["week", "$3.00", 2, ["current", "weekly"]],
      ["month", "$7.00", 3, ["current", "weekly", "monthly"]],
      ["all", "$15.00", 4, ["current", "weekly", "monthly", "older"]],
    ] as const) {
      const panel = article(html, id);
      assert.ok(panel.includes(`<span>Total cost</span><strong>${cost}</strong>`));
      assert.ok(panel.includes(`<strong>${count}</strong><span>Prompts</span>`));
      assert.ok(panel.includes(`<strong>${count}</strong><span>Final error or abort`));
      for (const name of ["current", "weekly", "monthly", "older", "future"]) {
        for (const prefix of ["project", "model", "tool", "error"]) {
          assert.equal(panel.includes(`${prefix}-${name}`), included.some((item) => item === name), `${id}: ${prefix}-${name}`);
        }
      }
    }
    assert.ok(html.includes("All-time compactions: 1 · $99.00 (excluded from prompt metrics)"));
    assert.ok(!html.includes("project-future"));
  } finally {
    db.close();
  }
});

test("daily charts include zero bars for every missing calendar day", () => {
  const db = database();
  try {
    const html = buildHtml(db);
    for (const [id, count] of [["all", 30], ["month", 30], ["week", 7], ["today", 1]] as const) {
      const panel = article(html, id);
      const charts = [...panel.matchAll(/<div class="plot">([\s\S]*?)<\/div><\/div><div class="dates">/g)];
      assert.equal(charts.length, 2, id);
      for (const chart of charts) {
        assert.equal((chart[1].match(/class="lane"/g) ?? []).length, count, id);
        assert.equal((chart[1].match(/height:0%/g) ?? []).length, count, id);
      }
    }
    assert.ok(!/NaN|Infinity/.test(html));
  } finally {
    db.close();
  }
});

test("cache reuse excludes output tokens and handles a zero input denominator", () => {
  const db = database();
  try {
    db.prepare(`INSERT INTO runs (started_at, input, output, cache_read, cache_write)
      VALUES (?, ?, ?, ?, ?)`).run(day(0), 10, 1000, 30, 20);
    const panel = article(buildHtml(db), "today");
    assert.ok(panel.includes("<strong>50.0%</strong><span>Cache reuse"));
    db.exec("DELETE FROM runs");
    db.prepare("INSERT INTO runs (started_at, output) VALUES (?, ?)").run(day(0), 1000);
    const html = buildHtml(db);
    assert.ok(article(html, "today").includes("<strong>0.0%</strong><span>Cache reuse"));
    assert.ok(!/NaN|Infinity/.test(html));
  } finally {
    db.close();
  }
});

test("project paths, tool names and errors are escaped", () => {
  const db = database();
  try {
    const value = '<img src="x" & onerror="boom">';
    db.prepare("INSERT INTO runs (started_at, cwd, tools, error) VALUES (?, ?, ?, ?)")
      .run(day(0), `/projects/${value}`, JSON.stringify({ [value]: 1 }), value);
    const panel = article(buildHtml(db), "today");
    const escaped = "&#60;img src=&#34;x&#34; &#38; onerror=&#34;boom&#34;&#62;";
    assert.ok(panel.includes(`title="/projects/${escaped}">${escaped}</th>`));
    assert.ok(panel.includes(`scope="row">${escaped}</th><td>1</td>`));
    assert.ok(panel.includes(`<pre>${escaped}</pre>`));
    assert.ok(!panel.includes(value));
  } finally {
    db.close();
  }
});
