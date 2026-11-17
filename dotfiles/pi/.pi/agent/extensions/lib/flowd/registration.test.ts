import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { createPiRecommender } from "./recommendation.ts";
import { registerFlowd, type FlowdHost } from "./registration.ts";
import { createPiSummarizer } from "./summarizer.ts";

test("structural host registers only explicit command and metadata hooks; print mode never prompts or injects context", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-registration-")));
  try {
    type Handler = Parameters<FlowdHost["on"]>[1];
    const events = new Map<string, Handler>();
    const commands = new Map<string, Parameters<FlowdHost["registerCommand"]>[1]>();
    const entries: { type: string; customType: string; data: unknown }[] = [];
    const host: FlowdHost = {
      on(event, handler) { events.set(event, handler); },
      appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
      registerCommand(name, command) { commands.set(name, command); },
    };
    const called: string[][] = [];
    registerFlowd(host, async (args) => {
      called.push([...args]);
      return { text: "Standalone planning view", exitCode: 0, snapshot: null };
    });
    assert.deepEqual([...events.keys()], ["session_start", "agent_settled"]);
    assert.deepEqual([...commands.keys()], ["flowd"]);
    const ctx: Parameters<Handler>[1] = {
      cwd: root, mode: "print", hasUI: false,
      sessionManager: { getSessionId: () => "fixture", getEntries: () => entries },
      ui: { select: async () => { throw new Error("Print mode must not prompt"); } },
    };
    const start = events.get("session_start");
    const settled = events.get("agent_settled");
    const command = commands.get("flowd");
    assert.ok(start && settled && command);
    await start({}, ctx);
    await settled({}, ctx);
    await start({ reason: "resume" }, ctx);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].customType, "pi-flowd-session");
    assert.equal(called.length, 0);
    await command.handler("", ctx);
    await command.handler("task add -- literal $(not-shell) text", ctx);
    assert.deepEqual(called, [[], ["task", "add", "--", "literal", "$(not-shell)", "text"]]);
    assert.equal(entries.at(-1)?.customType, "pi-flowd-view");
    ctx.mode = "tui";
    ctx.hasUI = true;
    ctx.ui.select = async () => "inbox";
    await command.handler("", ctx);
    assert.deepEqual(called.at(-1), ["inbox"]);
    const source = await readFile(new URL("../../pi-flowd/index.ts", import.meta.url), "utf8");
    assert.match(source, /registerEntryRenderer<\{ text: string \}>/);
    assert.match(source, /new Text\(entry.data\?\.text \?\? "", 0, 0\)/);
    for (const path of ["registration.ts", "../../pi-flowd/index.ts"]) {
      const source = await readFile(new URL(path, import.meta.url), "utf8");
      assert.doesNotMatch(source, /sendUserMessage|sendMessage|registerTool|before_agent_start|\.on\("context"/);
    }
    await assert.rejects(readFile(join(root, "state.json")), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("journal and recommendation adapters share fixed isolated Haiku argv and visible unavailable-model failure", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-model-")));
  try {
    const executable = join(root, "pi.mjs");
    const report = join(root, "report.json");
    await writeFile(executable, `#!${process.execPath}\nlet input = ''; for await (const chunk of process.stdin) input += chunk;\nconst fs = await import('node:fs/promises');\nawait fs.writeFile(${JSON.stringify(report)}, JSON.stringify({ argv: process.argv.slice(2), input: JSON.parse(input), child: process.env.PI_CHILD, job: process.env.PI_FLOWD_JOB }));\nconsole.log(JSON.stringify({facts:[],tasks:[],completions:[]}));\n`);
    await chmod(executable, 0o700);
    const summary = createPiSummarizer({ cwd: root, executable });
    const recommend = createPiRecommender({ cwd: root, executable });
    await summary({ projectId: "a".repeat(64), evidence: [], acceptedTasks: [] });
    const first: unknown = JSON.parse(await readFile(report, "utf8"));
    await recommend({ date: "2030-03-12", focusIds: [], tasks: [], evidence: [] });
    const second: unknown = JSON.parse(await readFile(report, "utf8"));
    for (const reportValue of [first, second]) {
      assert.ok(typeof reportValue === "object" && reportValue !== null && "argv" in reportValue && "child" in reportValue && "job" in reportValue);
      assert.ok(Array.isArray(reportValue.argv));
      assert.deepEqual(reportValue.argv.slice(0, 4), ["--provider", "anthropic", "--model", "claude-haiku-5-5"]);
      for (const flag of ["--no-session", "--no-extensions", "--no-tools", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "-p"]) assert.ok(reportValue.argv.includes(flag));
      assert.equal(reportValue.child, "1");
      assert.equal(reportValue.job, "1");
    }
    await writeFile(executable, `#!${process.execPath}\nprocess.stderr.write('private external diagnostic'); process.exit(1);\n`);
    await assert.rejects(recommend({ date: "2030-03-12", focusIds: [], tasks: [], evidence: [] }), /Fixed Haiku subprocess/);
    await assert.rejects(summary({ projectId: "a".repeat(64), evidence: [], acceptedTasks: [] }), /Fixed Haiku subprocess/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("standalone Node CLI loads private config without a Pi host and exits nonzero on invalid configuration", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-cli-")));
  try {
    const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published") }, {}, root);
    const configPath = join(root, "config.json");
    await writeFile(configPath, JSON.stringify(config));
    await mkdir(config.sessionsDir);
    const cli = new URL("./cli.ts", import.meta.url).href;
    const invoke = (args: string[]) => new Promise<{ output: string; failed: boolean }>((resolve) => {
      execFile(process.execPath, ["--input-type=module", "--eval", `process.argv = [process.execPath, 'cli.ts', ...${JSON.stringify(args)}]; await import(${JSON.stringify(cli)});`],
        { cwd: root, env: { ...process.env, PI_FLOWD_CONFIG: configPath, PI_FLOWD_PUBLISH_DIR: config.publishedJournalDir }, timeout: 15_000 },
        (error, stdout) => resolve({ output: stdout, failed: error !== null }));
    });
    const quiet = await invoke(["sync"]);
    assert.equal(quiet.failed, false);
    assert.match(quiet.output, /0 pending · 0 failures/);
    await writeFile(join(config.sessionsDir, "invalid.jsonl"), "not json\n");
    const pending = await invoke(["sync"]);
    assert.equal(pending.failed, true);
    assert.match(pending.output, /source-unavailable/);
    await writeFile(configPath, JSON.stringify({ vaultDir: config.publishedJournalDir }));
    const invalid = await invoke(["sync"]);
    assert.equal(invalid.failed, true);
    assert.match(invalid.output, /overlaps/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
