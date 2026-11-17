import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { parseConfig } from "./config.ts";
import { runFlowdCommand } from "./commands.ts";
import { identifyProject, stableId } from "./identity.ts";
import { appendEntry } from "./markdown.ts";
import { runPopup, type CommandRunner } from "./popup.ts";
import { PrivateStore } from "./storage.ts";
import { TaskService } from "./tasks.ts";

const date = "2030-03-12";
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-popup-toggle-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published") }, {}, root);
  const service = new TaskService(config);
  const project = await identifyProject(cwd, "fixture");
  const run: CommandRunner = (args) => runFlowdCommand(args, { config, cwd, date,
    recommend: async () => { throw new Error("No model should be called"); },
    summarize: async () => { throw new Error("No model should be called"); },
  });
  await run(["status"]);
  return { config, service, project, run };
}

function streams(t: TestContext) {
  const input = new PassThrough();
  emitKeypressEvents(input);
  let text = "";
  let notify = () => {};
  const output = new Writable({ write(chunk, _encoding, callback) { text += chunk.toString(); notify(); callback(); } });
  t.after(() => { input.destroy(); output.destroy(); });
  const waitFor = (prompt: string, start = 0) => new Promise<void>((resolve) => {
    notify = () => { if (text.slice(start).includes(prompt)) resolve(); };
    notify();
  });
  return { input, output, waitFor, text: () => text };
}

const prompts = [
  { name: "main menu", choices: [], prompt: ">  " },
  { name: "project selection", choices: ["1", "c"], prompt: "Choose project explicitly" },
  { name: "capture text", choices: ["1", "c", "1"], prompt: "Task text (Enter: cancel):" },
  { name: "capture deadline", choices: ["1", "c", "1", "Pending commitment"], prompt: "Deadline YYYY-MM-DD" },
  { name: "capture confirmation", choices: ["1", "c", "1", "Pending commitment", ""], prompt: "a: add commitment" },
  { name: "backlog selection", choices: ["1", "t"], prompt: "Unfinished backlog" },
  { name: "task confirmation", choices: ["1", "t", "1"], prompt: "f: choose focus" },
  { name: "proposal confirmation", choices: ["3", "1"], prompt: "a: accept" },
  { name: "completion confirmation", choices: ["3", "2"], prompt: "a: confirm" },
];

for (const scenario of prompts) {
  test(`Alt-j closes at ${scenario.name} without newline, EOF or decisions`, { timeout: 5000 }, async (t) => {
    const f = await fixture(t);
    const task = await f.service.addTask({ requestId: "existing", projectId: f.project.id, text: "Existing commitment" });
    const store = new PrivateStore(f.config);
    const evidence = stableId("event");
    const proposal = stableId("proposal", f.project.id, evidence);
    const completion = stableId("completion", task, evidence);
    await store.replace("vault", "inbox/tasks.md", await store.read("vault", "inbox/tasks.md"), appendEntry("", "proposal", proposal,
      `- [ ] Proposed commitment\n  Project: [${f.project.id}](../projects/${f.project.id}/tasks.md)\n  pi-flowd-meta: project=${f.project.id}; evidence=${evidence}\n`));
    await store.replace("vault", "inbox/completions.md", await store.read("vault", "inbox/completions.md"), appendEntry("", "completion", completion,
      `- [ ] Completion suggestion\n  Target: [${task}](../projects/${f.project.id}/tasks.md#${task})\n  pi-flowd-meta: project=${f.project.id}; target=${task}; evidence=${evidence}\n`));
    const before = await f.service.readPlanning(date);
    const s = streams(t);
    const listeners = s.input.listenerCount("keypress");
    const done = runPopup(f.run, s.input, s.output);
    if (scenario.choices.length) s.input.write(scenario.choices.join("\n") + "\n");
    await s.waitFor(scenario.prompt);
    assert.equal(s.input.listenerCount("keypress"), listeners + 1);
    s.input.write("\x1bj");
    await done;
    assert.equal(s.input.readableEnded, false);
    assert.equal(s.input.listenerCount("keypress"), listeners);
    assert.deepEqual(await f.service.readPlanning(date), before);
    assert.match(s.text(), /Alt-j\/q Close/);
  });
}

test("plain j remains task text and does not close the popup", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const s = streams(t);
  const done = runPopup(f.run, s.input, s.output);
  s.input.write("1\nc\n1\n");
  await s.waitFor("Task text (Enter: cancel):");
  s.input.write("j");
  s.input.write("\n");
  await s.waitFor("Deadline YYYY-MM-DD");
  s.input.write("\n");
  await s.waitFor("a: add commitment");
  s.input.write("a\nq\n");
  await done;
  const planning = await f.service.readPlanning(date);
  assert.equal(planning.tasks.length, 1);
  assert.equal(planning.tasks[0]?.text, "j");
  assert.equal(s.input.listenerCount("keypress"), 0);
});

test("reopening on the same input leaves no popup keypress listeners", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const s = streams(t);
  const existing = () => {};
  s.input.on("keypress", existing);
  for (const close of ["\x1bj", "q\n", "\x1bj"]) {
    const start = s.text().length;
    const done = runPopup(f.run, s.input, s.output);
    await s.waitFor(">  ", start);
    assert.equal(s.input.listenerCount("keypress"), 2);
    s.input.write(close);
    await done;
    assert.deepEqual(s.input.listeners("keypress"), [existing]);
  }
});
