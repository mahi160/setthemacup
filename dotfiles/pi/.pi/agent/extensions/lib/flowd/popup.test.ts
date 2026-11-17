import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { runFlowdCommand } from "./commands.ts";
import { identifyProject, stableId } from "./identity.ts";
import { appendEntry } from "./markdown.ts";
import { runPopup, type CommandRunner } from "./popup.ts";
import { PrivateStore } from "./storage.ts";
import { TaskService } from "./tasks.ts";

const date = "2030-03-12";
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-popup-")));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published") }, {}, root);
  const service = new TaskService(config);
  const project = await identifyProject(cwd, "fixture");
  const run: CommandRunner = (args) => runFlowdCommand(args, { config, cwd, date,
    recommend: async () => { throw new Error("Fixed Haiku unavailable"); },
    summarize: async () => { throw new Error("No source should call a model"); },
  });
  const store = new PrivateStore(config);
  return { root, config, service, project, run, store };
}

async function transcript(run: CommandRunner, choices: string[]) {
  let text = "";
  const output = new Writable({ write(chunk, _encoding, callback) { text += chunk.toString(); callback(); } });
  await runPopup(run, Readable.from(choices.map((choice) => choice + "\n")), output);
  return text;
}

test("Today uses project labels, explicit capture/project/deadline, focus and completion/removal decisions", async () => {
  const f = await fixture();
  try {
    const cancelled = await transcript(f.run, ["1", "c", "1", "", "q"]);
    assert.match(cancelled, /Choose project explicitly/);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
    const captured = await transcript(f.run, ["1", "c", "1", "Inspect migration assertion", "2030-03-14", "a", "q"]);
    assert.match(captured, /Added task/);
    let planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks[0]?.deadline, "2030-03-14");
    const selected = await transcript(f.run, ["1", "t", "1", "f", "q"]);
    assert.match(selected, /project · Inspect migration/);
    planning = await f.service.readPlanning(date);
    assert.equal(planning.focus.length, 1);
    await transcript(f.run, ["1", "t", "1", "d", "q"]);
    assert.equal((await f.service.readPlanning(date)).tasks[0]?.checked, true);
    await transcript(f.run, ["1", "r", "1", "r", "q"]);
    assert.equal((await f.service.readPlanning(date)).focus.length, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("Today preserves the three-item cap and pages the full real backlog", async () => {
  const f = await fixture();
  try {
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await f.service.addTask({ requestId: String(i), projectId: f.project.id, text: `Review migration item ${i}` }));
    const planning = await f.service.readPlanning(date);
    for (const task of planning.tasks.slice(0, 3)) await f.service.selectFocus(date, task.projectId, task.id);
    const output = await transcript(f.run, ["1", "t", "n", "1", "f", "q"]);
    assert.match(output, /page 2\/2/);
    assert.match(output, /pi-flowd:/);
    assert.equal((await f.service.readPlanning(date)).focus.length, 3);
    assert.equal((await f.service.readPlanning(date)).tasks.length, ids.length);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("Inbox cancellation, acceptance, completion confirmation and dismissal remain explicit", async () => {
  const f = await fixture();
  try {
    const evidence = stableId("event");
    const proposal = stableId("proposal", f.project.id, evidence);
    const body = `- [ ] Review the concrete migration plan\n  Project: [${f.project.id}](../projects/${f.project.id}/tasks.md)\n  pi-flowd-meta: project=${f.project.id}; evidence=${evidence}\n`;
    const put = async (path: string, text: string) => f.store.replace("vault", path, await f.store.read("vault", path), text);
    await put("inbox/tasks.md", appendEntry("", "proposal", proposal, body));
    await transcript(f.run, ["3", "1", "", "q"]);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
    await transcript(f.run, ["3", "1", "a", "q"]);
    const task = (await f.service.readPlanning(date)).tasks[0];
    assert.ok(task);
    const completion = stableId("completion", task.id, evidence);
    await put("inbox/completions.md", appendEntry("", "completion", completion,
      `- [ ] Migration plan review is complete\n  Target: [${task.id}](../projects/${f.project.id}/tasks.md#${task.id})\n  pi-flowd-meta: project=${f.project.id}; target=${task.id}; evidence=${evidence}\n`));
    await transcript(f.run, ["3", "1", "d", "q"]);
    assert.equal((await f.service.readPlanning(date)).completions[0]?.outcome, "dismissed");
    assert.equal((await f.service.readPlanning(date)).tasks[0]?.checked, false);
    const secondEvidence = stableId("second");
    const second = stableId("completion", task.id, secondEvidence);
    await put("inbox/completions.md", appendEntry("", "completion", second,
      `- [ ] Migration plan review is complete\n  Target: [${task.id}](../projects/${f.project.id}/tasks.md#${task.id})\n  pi-flowd-meta: project=${f.project.id}; target=${task.id}; evidence=${secondEvidence}\n`));
    const output = await transcript(f.run, ["3", "1", "a", "q"]);
    assert.match(output, /confirm completion/);
    assert.equal((await f.service.readPlanning(date)).tasks[0]?.checked, true);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("Resume, questions and model errors are readable without a Pi conversation; EOF cancels", async () => {
  const f = await fixture();
  try {
    assert.match(await transcript(f.run, ["2", "1", "4", "q"]), /No resumption snapshot available/);
    assert.match(await transcript(f.run, ["4", "q"]), /question:/);
    const id = await f.service.addTask({ requestId: "focus", projectId: f.project.id, text: "Review migration assertion" });
    await f.service.selectFocus(date, f.project.id, id);
    assert.match(await transcript(f.run, ["4", "q"]), /Fixed Haiku unavailable/);
    await transcript(f.run, ["1", "c", "1", "Incomplete capture"]);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
