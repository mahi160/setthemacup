import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { runFlowdCommand } from "./commands.ts";
import { runPopup } from "./popup.ts";
import { createPiRecommender } from "./recommendation.ts";
import { openState } from "./state.ts";
import { PrivateStore } from "./storage.ts";
import { createPiSummarizer } from "./summarizer.ts";
import { TaskService } from "./tasks.ts";

const date = "2030-03-12";
test("closed source -> fixed external Haiku -> private journal/proposal -> popup acceptance -> editor checkbox -> focus/evidence; failures remain visible", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-popup-integration-")));
  try {
    const cwd = join(root, "project");
    const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published") }, {}, root);
    for (const dir of [cwd, config.sessionsDir, config.publishedJournalDir]) await mkdir(dir);
    const sentinel = join(config.publishedJournalDir, "publication.txt");
    await writeFile(sentinel, "Existing public journal stays unchanged\n");
    const store = new PrivateStore(config);
    await openState(store, new Date("2030-03-12T08:00:00Z"));
    const service = new TaskService(config);
    const executable = join(root, "fake-pi.mjs");
    const report = join(root, "calls.jsonl");
    const unavailable = join(root, "unavailable");
    await writeFile(executable, `#!${process.execPath}
import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
const args = process.argv.slice(2);
assert.deepEqual(args.slice(0, 12), ['--provider','anthropic','--model','claude-haiku-5-5','--no-session','--no-extensions','--no-tools','--no-mcp','--no-skills','--no-prompt-templates','--no-context-files','--system-prompt']);
assert.equal(args.length, 14);
assert.ok(args[12].length > 0);
assert.equal(args[13], '-p');
assert.equal(process.env.PI_CHILD, '1');
assert.equal(process.env.PI_FLOWD_JOB, '1');
let text = ''; for await (const chunk of process.stdin) text += chunk;
const input = JSON.parse(text);
await appendFile(${JSON.stringify(report)}, JSON.stringify({args, input}) + '\\n');
if (existsSync(${JSON.stringify(unavailable)})) process.exit(1);
const evidence = input.evidence.map(item => item.id);
console.log(JSON.stringify(input.date ? {
  kind:'action',text:'Inspect the remaining migration assertion',reason:'The selected focus and left-off evidence identify this assertion',taskIds:input.tasks.map(item => item.id),evidence
} : {
  facts:[{kind:'leftOff',text:'Migration assertion still needs a focused review',evidence}],
  tasks:[{text:'Inspect the remaining migration assertion',evidence}],completions:[]
}));
`);
    await chmod(executable, 0o700);
    const run = (args: readonly string[]) => runFlowdCommand(args, { config, cwd, date,
      summarize: createPiSummarizer({ cwd: root, executable }), recommend: createPiRecommender({ cwd: root, executable }),
    });
    const popup = async (choices: string[]) => {
      let output = "";
      await runPopup(run, Readable.from(choices.map((choice) => choice + "\n")), new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback(); } }));
      return output;
    };
    const source = join(config.sessionsDir, "closed.jsonl");
    const stamp = "2030-03-12T09:00:00Z";
    const records = [
      { type: "session", version: 3, id: "closed", cwd, timestamp: stamp },
      { type: "custom", id: "meta", parentId: null, timestamp: stamp, customType: "pi-flowd-session", data: { child: false, branch: "topic" } },
      { type: "message", id: "observed", parentId: null, timestamp: stamp, message: { role: "assistant", content: [{ type: "text", text: "Migration assertion still needs a focused review" }], timestamp: Date.parse(stamp) } },
    ];
    const sourceText = records.map((record) => JSON.stringify(record) + "\n").join("");
    await writeFile(source, sourceText);
    assert.equal((await run(["sync"])).exitCode, 0);
    let planning = await service.readPlanning(date);
    assert.equal(planning.tasks.length, 0);
    assert.equal(planning.proposals.length, 1);
    const proposal = planning.proposals[0];
    assert.ok(proposal);
    const accepted = await popup(["3", "1", "a", "2", "1", "q"]);
    assert.match(accepted, /accept proposal/);
    assert.match(accepted, /closed:observed/);
    assert.match(accepted, /file:/);
    assert.match(accepted, /topic/);
    planning = await service.readPlanning(date);
    const task = planning.tasks[0];
    assert.ok(task);
    assert.equal(planning.proposals[0]?.id, proposal.id);
    const taskPath = join(config.vaultDir, "projects", task.projectId, "tasks.md");
    const original = await readFile(taskPath, "utf8");
    const edited = original.replace("- [ ]", "- [x]") + "\nHandwritten note remains.\n";
    await writeFile(taskPath, edited);
    await run(["today"]);
    assert.equal((await service.readPlanning(date)).tasks[0]?.checked, true);
    assert.equal(await readFile(taskPath, "utf8"), edited);
    const added = await run(["task", "add", "--project", task.projectId, "--", "Inspect the remaining migration assertion"]);
    assert.equal(added.exitCode, 0);
    const selected = await popup(["1", "t", "1", "f", "4", "q"]);
    assert.match(selected, /Selected focus/);
    assert.match(selected, /action: Inspect the remaining migration assertion/);
    assert.match(selected, /Evidence:/);
    assert.match(selected, /closed:observed/);
    const calls = (await readFile(report, "utf8")).trim().split("\n");
    assert.equal(calls.length, 2);
    assert.equal((await run(["sync"])).exitCode, 0);
    assert.equal((await readFile(report, "utf8")).trim().split("\n").length, calls.length);
    assert.equal(await readFile(source, "utf8"), sourceText);
    assert.equal(await readFile(sentinel, "utf8"), "Existing public journal stays unchanged\n");
    const resume = join(config.vaultDir, "projects", task.projectId, "resume.md");
    await writeFile(resume, (await readFile(resume, "utf8")).replace("Migration assertion", "User-edited assertion"));
    const nextStamp = "2030-03-12T10:00:00Z";
    await writeFile(source, sourceText + JSON.stringify({ type: "message", id: "later", parentId: "observed", timestamp: nextStamp, message: { role: "assistant", content: [{ type: "text", text: "Another migration assertion needs a focused review" }], timestamp: Date.parse(nextStamp) } }) + "\n");
    const conflict = await popup(["s", "q"]);
    assert.match(conflict, /output-conflict/);
    assert.match(conflict, /Pending journal:/);
    assert.match(await readFile(resume, "utf8"), /User-edited assertion/);
    await writeFile(unavailable, "unavailable");
    assert.match(await popup(["4", "q"]), /Fixed Haiku subprocess/);
    const other = join(root, "other-project");
    await mkdir(other);
    await writeFile(join(config.sessionsDir, "failed.jsonl"), [
      { type: "session", version: 3, id: "failed", cwd: other, timestamp: nextStamp },
      { type: "message", id: "failed-event", parentId: null, timestamp: nextStamp, message: { role: "assistant", content: [{ type: "text", text: "Another project assertion still needs review" }], timestamp: Date.parse(nextStamp) } },
    ].map((record) => JSON.stringify(record) + "\n").join(""));
    assert.match(await popup(["s", "q"]), /summary-failed/);
    assert.equal(await readFile(sentinel, "utf8"), "Existing public journal stays unchanged\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});
