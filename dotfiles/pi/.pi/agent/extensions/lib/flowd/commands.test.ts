import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { resolveId, runFlowdCommand } from "./commands.ts";
import { identifyProject, stableId } from "./identity.ts";
import { appendEntry } from "./markdown.ts";
import { openState } from "./state.ts";
import { PrivateStore } from "./storage.ts";
import { MAX_INPUT_BYTES } from "./summarizer.ts";
import { TaskService } from "./tasks.ts";

const date = "2030-03-12";
const start = new Date("2030-03-12T08:00:00Z");
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-commands-")));
  const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published") }, {}, root);
  const cwd = join(root, "project");
  await mkdir(cwd);
  await mkdir(config.sessionsDir);
  const store = new PrivateStore(config);
  await openState(store, start);
  const project = await identifyProject(cwd, "fixture");
  const tasks = new TaskService(config);
  const run = (args: string[], extra: Partial<Parameters<typeof runFlowdCommand>[1]> = {}) => runFlowdCommand(args, { config, cwd, date, ...extra });
  const put = async (path: string, text: string) => store.replace("vault", path, await store.read("vault", path), text);
  const source = async (id: string, directory: string, stamp: string, text: string, branch: string | null = null) => {
    const values = [
      { type: "session", version: 3, id, cwd: directory, timestamp: stamp },
      { type: "custom", id: "metadata", parentId: null, timestamp: stamp, customType: "pi-flowd-session", data: { child: false, branch } },
      { type: "message", id: "event", parentId: null, timestamp: stamp, message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.parse(stamp) } },
    ];
    await writeFile(join(config.sessionsDir, `${id}.jsonl`), values.map((value) => JSON.stringify(value) + "\n").join(""));
  };
  return { root, config, cwd, store, tasks, project, run, put, source };
}

const summarize: NonNullable<Parameters<typeof runFlowdCommand>[1]["summarize"]> = async (input) => ({
  facts: [{ kind: "leftOff", text: input.evidence[0].text, evidence: input.evidence.map((entry) => entry.id) }], tasks: [], completions: [],
});

function proposal(projectId: string, evidence: string[], target?: string) {
  const id = stableId(target ? "completion" : "proposal", target ?? projectId, ...evidence);
  const body = `- [ ] Review the concrete migration plan\n` + (target
    ? `  Target: [${target}](../projects/${projectId}/tasks.md#${target})\n`
    : `  Project: [${projectId}](../projects/${projectId}/tasks.md)\n`) +
    `  pi-flowd-meta: project=${projectId}; ${target ? `target=${target}; ` : ""}evidence=${evidence.join(",")}\n  Evidence: fixture\n`;
  return { id, text: appendEntry("", target ? "completion" : "proposal", id, body) };
}

test("explicit task, proposal, completion and focus commands preserve confirmation boundaries", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.run(["task", "add", "--deadline", "2030-03-15", "--", "Review", "migration"])).exitCode, 0);
    let planning = await f.tasks.readPlanning(date);
    const task = planning.tasks[0];
    assert.equal(task.deadline, "2030-03-15");
    assert.equal((await f.run(["focus", "add", task.id.slice(0, 12)])).exitCode, 0);
    planning = await f.tasks.readPlanning(date);
    assert.equal((await f.run(["focus", "remove", planning.focus[0].id.slice(0, 12)])).exitCode, 0);
    assert.equal((await f.run(["task", "done", task.id])).exitCode, 0);
    const p = proposal(f.project.id, [stableId("evidence")]);
    await f.put("inbox/tasks.md", p.text);
    assert.match((await f.run(["inbox"])).text, /Review the concrete/);
    assert.equal((await f.tasks.readPlanning(date)).tasks.length, 1);
    assert.equal((await f.run(["proposal", "accept", p.id.slice(0, 12)])).exitCode, 0);
    const accepted = stableId("task", p.id);
    const completion = proposal(f.project.id, [stableId("completed")], accepted);
    await f.put("inbox/completions.md", completion.text);
    await f.run(["status"]);
    assert.equal((await f.tasks.readPlanning(date)).tasks.find((item) => item.id === accepted)?.checked, false);
    assert.equal((await f.run(["completion", "confirm", completion.id])).exitCode, 0);
    assert.equal((await f.tasks.readPlanning(date)).tasks.find((item) => item.id === accepted)?.checked, true);
    const dismissed = proposal(f.project.id, [stableId("dismissed")]);
    await f.put("inbox/tasks.md", p.text + dismissed.text);
    assert.equal((await f.run(["proposal", "dismiss", dismissed.id])).exitCode, 0);
    assert.equal((await f.run(["proposal", "accept", dismissed.id])).exitCode, 1);
    const ignored = proposal(f.project.id, [stableId("ignored")], accepted);
    await f.put("inbox/completions.md", completion.text + ignored.text);
    assert.equal((await f.run(["completion", "dismiss", ignored.id])).exitCode, 0);
    assert.equal((await f.run(["completion", "confirm", ignored.id])).exitCode, 1);
    assert.equal((await f.tasks.readPlanning(date)).tasks.length, 2);
    assert.equal((await f.run(["task", "add", "--deadline", "invented", "--", "No"])).exitCode, 1);
    assert.throws(() => resolveId("a", ["a".repeat(64), "ab".repeat(32)]), /Ambiguous/);
    assert.throws(() => resolveId("$(touch file)", [task.id]), /Expected/);
    assert.equal((await f.run(["resume", "f".repeat(64)])).exitCode, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("newest observed resume survives late older ingestion; source IDs and dates remain visible", async () => {
  const f = await fixture();
  try {
    await f.source("new", f.cwd, "2030-03-13T12:00:00Z", "Newest unresolved migration blocker", "new-branch");
    assert.equal((await f.run(["sync"], { summarize })).exitCode, 0);
    const first = await f.run(["resume"]);
    assert.match(first.text, /Newest unresolved/);
    await f.source("old", f.cwd, "2030-03-12T09:00:00Z", "Older unresolved migration blocker", "old-branch");
    await f.run(["sync"], { summarize });
    const resumed = await f.run(["resume", f.project.id.slice(0, 12)]);
    assert.equal(resumed.snapshot?.projects.length, 1);
    const project = resumed.snapshot?.projects[0];
    assert.match(project?.resume ?? "", /Newest unresolved/);
    assert.doesNotMatch(project?.resume ?? "", /Older unresolved/);
    assert.equal(project?.observedAt, "2030-03-13T12:00:00Z");
    assert.deepEqual(project?.sources.map((entry) => entry.branch), ["new-branch", "old-branch"]);
    assert.match(resumed.text, /new:event/);
    assert.match(resumed.text, /file:/);
    assert.match(resumed.text, /2030-03-12/);
    const state = (await openState(f.store)).state;
    for (const source of project?.sources ?? []) assert.ok(state.receipts[source.id]);
    const missing = await f.run(["resume"], { cwd: f.root });
    assert.match(missing.text, /No resumption snapshot available/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("quiet standalone synchronization, pending failures, full backlogs and bounded per-project AI inputs", async () => {
  const f = await fixture();
  try {
    const quiet = await f.run(["sync"], { summarize: async () => { throw new Error("Should not call for quiet sources"); } });
    assert.equal(quiet.exitCode, 0);
    for (let i = 0; i < 70; i++) await f.tasks.addTask({ requestId: String(i), projectId: f.project.id, text: `Task ${i} ${"long task text ".repeat(50)}` });
    const planning = await f.tasks.readPlanning(date);
    const focus = planning.tasks.at(-1);
    assert.ok(focus);
    await f.tasks.selectFocus(date, focus.projectId, focus.id);
    await f.source("one", f.cwd, "2030-03-12T09:00:00Z", "Unresolved concrete migration blocker");
    let calls = 0;
    const synced = await f.run(["sync"], { summarize: async (input) => {
      calls++;
      assert.ok(input.acceptedTasks.length <= 32);
      assert.equal(input.acceptedTasks[0].id, focus.id);
      assert.ok(input.acceptedTasks.every((task) => task.text.length <= 240));
      assert.ok(Buffer.byteLength(JSON.stringify(input)) <= MAX_INPUT_BYTES);
      return { facts: [], tasks: [], completions: [] };
    } });
    assert.equal(synced.exitCode, 0);
    assert.equal(calls, 1);
    assert.match(synced.text, /38 omitted, 32 excerpted/);
    assert.equal(synced.snapshot?.planning.tasks.length, 70);
    assert.equal(synced.snapshot?.planning.tasks[0].text.length, planning.tasks[0].text.length);
    await f.source("failure", f.cwd, "2030-03-12T10:00:00Z", "Another concrete migration blocker");
    const failed = await f.run(["sync"], { summarize: async () => { throw new Error("External model unavailable"); } });
    assert.equal(failed.exitCode, 1);
    assert.match(failed.text, /summary-failed/);
    assert.match((await f.run(["status"])).text, /summary-failed/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("next action asks when insufficient, pins focus, excludes completed tasks and rejects unknown references/model failures", async () => {
  const f = await fixture();
  try {
    const empty = await f.run(["now"], { recommend: async () => { throw new Error("No evidence must not invoke AI"); } });
    assert.equal(empty.exitCode, 0);
    assert.equal(empty.snapshot?.recommendation?.kind, "question");
    const focus = await f.tasks.addTask({ requestId: "focus", projectId: f.project.id, text: "Inspect failing migration" });
    const unrelated = await f.tasks.addTask({ requestId: "other", projectId: f.project.id, text: "Do unrelated work", deadline: "2030-03-14" });
    await f.tasks.selectFocus(date, f.project.id, focus);
    const success = await f.run(["now"], { recommend: async (input) => {
      assert.deepEqual(input.tasks.map((task) => task.id), [focus]);
      return { kind: "action", text: "Inspect the failing migration assertion", reason: "This is the selected focus task", taskIds: [focus], evidence: [] };
    } });
    assert.equal(success.exitCode, 0);
    const invalid = await f.run(["now"], { recommend: async () => ({ kind: "action", text: "Do unrelated work immediately", reason: "Invented priority over chosen focus", taskIds: [unrelated], evidence: [] }) });
    assert.equal(invalid.exitCode, 1);
    assert.match(invalid.text, /Unknown next-action reference/);
    const failed = await f.run(["now"], { recommend: async () => { throw new Error("Fixed Haiku unavailable"); } });
    assert.equal(failed.exitCode, 1);
    assert.match(failed.text, /Fixed Haiku unavailable/);
    await f.tasks.completeTask(f.project.id, focus);
    const completed = await f.run(["now"], { recommend: async (input) => {
      assert.ok(!input.tasks.some((task) => task.id === focus));
      return { kind: "question", text: "Which part of the remaining work is blocked?", reason: "The previously selected focus is complete", taskIds: [], evidence: [] };
    } });
    assert.equal(completed.exitCode, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

function git(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => execFile("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" },
  }, (error) => error ? reject(error) : resolve()));
}

test("resume groups real worktrees once with readable canonical labels and branch/session evidence", async () => {
  const f = await fixture();
  try {
    await git(f.cwd, ["init", "--initial-branch=main"]);
    await git(f.cwd, ["commit", "--allow-empty", "-m", "fixture"]);
    const linked = join(f.root, "linked");
    await git(f.cwd, ["worktree", "add", "-b", "topic", linked]);
    await f.source("main", f.cwd, "2030-03-12T09:00:00Z", "Main migration needs further review", "main");
    await f.source("linked", linked, "2030-03-12T10:00:00Z", "Topic migration needs further review", "topic");
    await f.run(["sync"], { summarize });
    const result = await f.run(["resume"], { cwd: linked });
    assert.equal(result.exitCode, 0);
    assert.equal(result.snapshot?.projects.length, 1);
    assert.equal(result.snapshot?.projects[0].label, "project");
    assert.deepEqual(result.snapshot?.projects[0].sources.map((entry) => entry.branch), ["topic", "main"]);
    assert.match(result.text, /main:event/);
    assert.match(result.text, /linked:event/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("pending resume conflicts remain visible and recommendations cite supplied journal evidence only", async () => {
  const f = await fixture();
  try {
    await f.source("first", f.cwd, "2030-03-12T09:00:00Z", "Inspect the unresolved migration assertion");
    await f.run(["sync"], { summarize });
    const next = await f.run(["now"], { recommend: async (input) => {
      assert.equal(input.tasks.length, 0);
      assert.equal(input.evidence.length, 1);
      return { kind: "action", text: "Inspect the unresolved migration assertion", reason: "The journal records this unresolved assertion", taskIds: [], evidence: [input.evidence[0].id] };
    } });
    assert.equal(next.exitCode, 0);
    assert.ok(next.snapshot?.projects[0].sources.some((source) => source.id === next.snapshot?.recommendation?.evidence[0]));
    const invalid = await f.run(["now"], { recommend: async () => ({ kind: "action", text: "Inspect the unresolved migration assertion", reason: "This is supported by missing evidence", taskIds: [], evidence: [stableId("missing")] }) });
    assert.equal(invalid.exitCode, 1);
    const path = `projects/${f.project.id}/resume.md`;
    const existing = (await f.store.read("vault", path)).text;
    assert.ok(existing);
    await f.put(path, existing.replace("Inspect the unresolved", "User edited the unresolved"));
    await f.source("second", f.cwd, "2030-03-12T10:00:00Z", "Another unresolved migration assertion remains");
    const pending = await f.run(["sync"], { summarize });
    assert.equal(pending.exitCode, 1);
    assert.match(pending.text, /Pending journal:/);
    assert.match((await f.run(["status"])).text, /output-conflict/);
    assert.match((await f.store.read("vault", path)).text ?? "", /User edited/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
