import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseConfig } from "./config.ts";
import { runFlowdCommand } from "./commands.ts";
import { stableId } from "./identity.ts";
import { readJournalStatus, syncJournal } from "./journal.ts";
import { openState } from "./state.ts";
import { PrivateStore } from "./storage.ts";
import type { Summarizer } from "./summarizer.ts";

const start = new Date("2030-03-12T10:00:00Z");
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-failure-reason-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"),
    sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published") }, {}, root);
  await mkdir(config.sessionsDir);
  const path = join(config.sessionsDir, "fixture.jsonl");
  await writeFile(path, [
    { type: "session", version: 3, id: "fixture", cwd, timestamp: start.toISOString() },
    { type: "message", id: "entry", parentId: null, timestamp: start.toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "Implemented journal ingestion; verification remains pending." }] } },
  ].map((entry) => JSON.stringify(entry) + "\n").join(""));
  const store = new PrivateStore(config);
  await openState(store, start);
  return { config, cwd, path, store };
}

const summarize: Summarizer = async (input) => ({
  facts: [{ kind: "outcome", text: "Implemented incremental journal ingestion", evidence: input.evidence.map((entry) => entry.id) }],
  tasks: [{ text: "Verify the change by running focused tests", evidence: input.evidence.map((entry) => entry.id) }], completions: [],
});

test("scheduled proposals have an actionable safe reason and procedural retry clears it", async (t) => {
  const f = await fixture(t);
  const failed = await syncJournal(f.config, { summarize: async () => { throw new Error("Task proposals cannot set deadlines"); } });
  assert.equal(failed.failures[0]?.reason, "proposed-deadline");
  assert.deepEqual((await openState(f.store)).state.watermarks, {});
  const view = await runFlowdCommand(["status"], { config: f.config, cwd: f.cwd, date: "2030-03-12" });
  assert.match(view.text, /summary-failed \(proposed-deadline\)/);
  const recovered = await syncJournal(f.config, { summarize });
  assert.deepEqual(recovered.failures, []);
  assert.equal(recovered.pending.length, 0);
  assert.equal(recovered.sources, 1);
});

test("malformed JSON is classified without persisting raw source or external exception text", async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, "{invalid private-source-sentinel}\n");
  const failed = await syncJournal(f.config, { summarize });
  assert.equal(failed.failures[0]?.reason, "invalid-source");
  assert.doesNotMatch((await f.store.read("state", "journal.json")).text ?? "", /private-source-sentinel/);
  await rm(f.path);
  await writeFile(f.path, [
    { type: "session", version: 3, id: "fixture", cwd: f.cwd, timestamp: start.toISOString() },
    { type: "message", id: "entry", parentId: null, timestamp: start.toISOString(), message: { role: "user", content: "Verify the migration behavior." } },
  ].map((entry) => JSON.stringify(entry) + "\n").join(""));
  const external = await syncJournal(f.config, { summarize: async () => { throw new Error("private-error-sentinel"); } });
  assert.equal(external.failures[0]?.reason, "invalid-summary");
  assert.doesNotMatch((await f.store.read("state", "journal.json")).text ?? "", /private-error-sentinel/);
});

test("legacy failures remain readable and arbitrary persisted diagnostic text is rejected", async (t) => {
  const f = await fixture(t);
  const failure = { id: stableId("failure"), code: "summary-failed", attempts: 1, at: start.toISOString() };
  let snapshot = await f.store.read("state", "journal.json");
  snapshot = await f.store.replace("state", "journal.json", snapshot, JSON.stringify({ version: 1, pending: [], failures: [failure] }));
  assert.equal((await readJournalStatus(f.config)).failures[0]?.reason, undefined);
  await f.store.replace("state", "journal.json", snapshot, JSON.stringify({ version: 1, pending: [], failures: [{ ...failure, reason: "private-error-sentinel" }] }));
  await assert.rejects(readJournalStatus(f.config), /Invalid journal failure/);
});
