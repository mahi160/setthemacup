import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stableId } from "./identity.ts";
import { createPiSummarizer, type SummaryInput } from "./summarizer.ts";

const projectId = stableId("project");
const first = stableId("event", "first");
const second = stableId("event", "second");
const taskId = stableId("task");
const input: SummaryInput = {
  projectId, acceptedTasks: [{ id: taskId, projectId, text: "Verify the migration behavior" }],
  evidence: [first, second].map((id) => ({ id, sessionId: "private-session-sentinel", entryId: "private-entry-sentinel",
    timestamp: "2030-03-12T10:00:00Z", branch: "main", role: "assistant", text: "Implemented the migration behavior",
    source: "/private-source-sentinel/session.jsonl" })),
};

async function fixture(t: TestContext, response: unknown) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-citation-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "pi-fixture");
  const report = join(root, "wire.json");
  await writeFile(executable, `#!${process.execPath}\nlet input = ''; for await (const chunk of process.stdin) input += chunk;\nconst fs = await import('node:fs/promises');\nawait fs.writeFile(${JSON.stringify(report)},input);\nconsole.log(JSON.stringify(${JSON.stringify(response)}));\n`, { mode: 0o700 });
  return { summarize: createPiSummarizer({ cwd: root, executable }), report };
}

const response = {
  facts: [{ kind: "outcome", text: "Implemented the migration behavior", evidence: ["E2", "E1"] }],
  tasks: [{ text: "Review the remaining migration assertion", evidence: ["E1"] }],
  completions: [{ text: "Verified the migration behavior", taskId: "T1", evidence: ["E2"] }],
};

test("short wire citations resolve to original provenance and omit private source identifiers", async (t) => {
  const f = await fixture(t, response);
  const result = await f.summarize(input);
  assert.deepEqual(result, {
    facts: [{ ...response.facts[0], evidence: [first, second].sort() }],
    tasks: [{ ...response.tasks[0], evidence: [first] }],
    completions: [{ ...response.completions[0], taskId, evidence: [second] }],
  });
  const wire = await readFile(f.report, "utf8");
  assert.doesNotMatch(wire, /private-session-sentinel|private-entry-sentinel|private-source-sentinel/);
  assert.doesNotMatch(wire, new RegExp(`${first}|${second}|${taskId}`));
  const payload = JSON.parse(wire);
  assert.deepEqual(payload.evidence.map((item: { id: string }) => item.id), ["E1", "E2"]);
  assert.equal(payload.acceptedTasks[0].id, "T1");
});

test("unknown labels, uncited facts and model-invented original hashes are not repaired or accepted", async (t) => {
  for (const references of [["E99"], [], [first], ["E1", "E99"]]) {
    const f = await fixture(t, { ...response, facts: [{ ...response.facts[0], evidence: references }] });
    await assert.rejects(f.summarize(input), /Invalid summary evidence references/);
  }
  const f = await fixture(t, { ...response, completions: [{ ...response.completions[0], taskId: "T99" }] });
  await assert.rejects(f.summarize(input), /Unknown accepted completion target/);
});
