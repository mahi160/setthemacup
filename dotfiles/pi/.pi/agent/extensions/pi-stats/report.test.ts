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

function panel(db: DatabaseSync): string {
  const html = buildHtml(db);
  return html.slice(html.indexOf('<section class="model-usage">'), html.indexOf('<div class="grid">'));
}

test("model panel aggregates providers and Claude families without merging versions or providers", () => {
  const db = database();
  try {
    const insert = db.prepare(`INSERT INTO runs
      (provider, model, requests, input, output, cache_read, cache_write, cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run("anthropic", "claude-sonnet-5-5", 2, 100, 20, 30, 10, 1);
    insert.run("anthropic", "claude-sonnet-5-5", 3, 200, 40, 60, 20, 2);
    insert.run("anthropic", "claude-sonnet-4-5", 1, 10, 2, 3, 1, 0.5);
    insert.run("anthropic", "claude-opus-5-5", 1, 50, 10, 15, 5, 4);
    insert.run("other", "claude-sonnet-5-5", 4, 1, 2, 3, 4, 8);
    const html = panel(db);
    assert.ok(html.includes('<strong>anthropic</strong><span>4 prompts · 7 requests · 576 tok · $7.50'));
    assert.ok(html.includes('<strong>sonnet</strong><span>3 prompts · 6 requests · 496 tok · $3.50'));
    assert.ok(html.includes('<strong>other</strong><span>1 prompts · 4 requests · 10 tok · $8.00'));
    assert.ok(html.includes('5.5<small>claude-sonnet-5-5</small></th><td>2</td><td>5</td><td>300</td><td>60</td><td>90</td><td>30</td><td>480</td><td>$3.00</td>'));
    assert.ok(html.includes('4.5<small>claude-sonnet-4-5'));
    assert.ok(html.includes('scope="col"'));
    assert.ok(html.includes('tabindex="0" role="region"'));
    assert.ok(html.includes('last model recorded per prompt; compactions are excluded'));
  } finally {
    db.close();
  }
});

test("legacy Claude IDs, generic models, unknown IDs and more than ten versions remain visible", () => {
  const db = database();
  try {
    const insert = db.prepare("INSERT INTO runs (provider, model) VALUES (?, ?)");
    insert.run("anthropic", "claude-3-5-sonnet-20241022");
    insert.run("openai", "gpt-6.1-terra");
    insert.run("", "");
    insert.run('<script>"&', '<img src=x onerror="boom">');
    for (let n = 1; n <= 12; n++) insert.run("custom", `model-${n}`);
    const html = panel(db);
    assert.ok(html.includes('<strong>sonnet</strong>'));
    assert.ok(html.includes('3.5-20241022<small>claude-3-5-sonnet-20241022'));
    assert.ok(html.includes('<strong>gpt</strong>'));
    assert.ok(html.includes('6.1-terra<small>gpt-6.1-terra'));
    assert.ok(html.includes('Unknown provider'));
    assert.ok(html.includes('Unknown model'));
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(html.includes('&#60;script&#62;&#34;&#38;'));
    for (let n = 1; n <= 12; n++) assert.ok(html.includes(`<small>model-${n}</small>`));
  } finally {
    db.close();
  }
});

test("empty model usage has an explicit empty state", () => {
  const db = database();
  try {
    assert.ok(panel(db).includes("No model usage recorded yet."));
  } finally {
    db.close();
  }
});
