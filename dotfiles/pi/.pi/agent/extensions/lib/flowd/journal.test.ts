import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { stableId } from "./identity.ts";
import { readJournalStatus, syncJournal } from "./journal.ts";
import { appendEntry, parseMarkdown } from "./markdown.ts";
import { extractEvidence, readSession } from "./sessions.ts";
import { eventId, openState, sourceId } from "./state.ts";
import { PrivateStore } from "./storage.ts";
import { createPiSummarizer, MAX_INPUT_BYTES, validateSummary, type Summarizer, type SummaryInput } from "./summarizer.ts";

const start = new Date("2030-03-12T09:00:00.000Z");
const stamp = "2030-03-12T09:05:00.000Z";
const header = (id: string, cwd: string, parentSession?: string) => ({ type: "session", version: 3, id, cwd, timestamp: stamp, parentSession });
const message = (id: string, text = "Implemented bounded journal ingestion", timestamp = stamp) => ({
  type: "message", id, parentId: null, timestamp,
  message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.parse(timestamp) },
});
const jsonl = (values: unknown[]) => values.map((value) => JSON.stringify(value) + "\n").join("");
const summary: Summarizer = async (input) => ({
  facts: [{ kind: "outcome", text: "Implemented bounded journal ingestion", evidence: input.evidence.map((event) => event.id) }],
  tasks: [], completions: [],
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-journal-")));
  const config = await parseConfig({
    vaultDir: join(root, "vault"), stateDir: join(root, "state"), sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published"),
  }, {}, root);
  const cwd = join(root, "project");
  await mkdir(cwd);
  await mkdir(config.sessionsDir);
  const path = join(config.sessionsDir, "one.jsonl");
  const store = new PrivateStore(config);
  await openState(store, start);
  return { root, config, cwd, path, store };
}

async function daily(config: { vaultDir: string }): Promise<string> {
  return readFile(join(config.vaultDir, "daily", "2030-03-12.md"), "utf8");
}

test("first-use skips old activity; quiet evidence and partial records do not generate entries", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const summarize: Summarizer = async () => { calls++; return { facts: [], tasks: [], completions: [] }; };
    await writeFile(f.path, jsonl([header("one", f.cwd), message("old", "Old completed work", "2030-03-12T08:00:00Z")]));
    await syncJournal(f.config, { summarize });
    assert.equal(calls, 0);
    const prefix = await readFile(f.path);
    await appendFile(f.path, JSON.stringify(message("new")));
    await syncJournal(f.config, { summarize });
    assert.equal(calls, 0);
    assert.equal((await openState(f.store)).state.watermarks[sourceId("one")].offset, prefix.length);
    await appendFile(f.path, "\n");
    await syncJournal(f.config, { summarize });
    assert.equal(calls, 1);
    await assert.rejects(daily(f.config), { code: "ENOENT" });
    await syncJournal(f.config, { summarize });
    assert.equal(calls, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("incremental closed/reopened sources survive prefix rewrites and user-deleted receipted entries", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const summarize: Summarizer = async (input) => { calls++; return summary(input); };
    await writeFile(f.path, jsonl([header("one", f.cwd), message("first")]));
    await syncJournal(f.config, { summarize });
    const original = await daily(f.config);
    await writeFile(f.path, jsonl([header("one", f.cwd), message("first"), message("second", "Resolved the remaining journal conflict", "2030-03-12T10:05:00Z")]));
    await syncJournal(f.config, { summarize });
    assert.equal(calls, 2);
    assert.ok((await daily(f.config)).startsWith(original));
    await writeFile(join(f.config.vaultDir, "daily", "2030-03-12.md"), "User removed generated blocks\n");
    await writeFile(f.path, jsonl([header("one", f.cwd), { type: "compaction", id: "compact", parentId: null, timestamp: stamp, summary: "Generated summary" }, message("first"), message("second", "Changed wording", "2030-03-12T10:05:00Z")]));
    await syncJournal(f.config, { summarize });
    assert.equal(calls, 2);
    assert.equal(await daily(f.config), "User removed generated blocks\n");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("copied fork entries are not fresh evidence; metadata excludes children and generated content", async () => {
  const f = await fixture();
  try {
    const parent = join(f.config.sessionsDir, "parent.jsonl");
    await writeFile(parent, jsonl([header("parent", f.cwd), message("inherited")]));
    await writeFile(f.path, jsonl([
      header("fork", f.cwd, parent), message("inherited"),
      { type: "custom", id: "meta", parentId: null, timestamp: stamp, customType: "pi-flowd-session", data: { child: false, branch: "historical" } },
      { type: "custom_message", id: "recap", parentId: null, timestamp: stamp, customType: "pi-recap", content: "Do not journal recap" },
      { type: "branch_summary", id: "branch", parentId: null, timestamp: stamp, summary: "Do not journal generated summary" },
      message("fresh"),
    ]));
    const source = await readSession(f.path);
    const sources = new Map([[source.path, source], [parent, await readSession(parent)]]);
    const events = extractEvidence(source, sources, start.toISOString());
    assert.deepEqual(events.map((event) => event.entryId), ["fresh"]);
    assert.equal(events[0].branch, "historical");
    sources.delete(parent);
    assert.throws(() => extractEvidence(source, sources, start.toISOString()), /lineage unavailable/);
    await appendFile(f.path, jsonl([{ type: "custom", id: "child", parentId: null, timestamp: stamp, customType: "pi-flowd-session", data: { child: true } }]));
    const child = await readSession(f.path);
    assert.deepEqual(extractEvidence(child, sources, start.toISOString()), []);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("all backlog chunks are processed with bounded extraction; thinking, images and secrets stay out", async () => {
  const f = await fixture();
  try {
    const values: unknown[] = [header("one", f.cwd)];
    for (let i = 0; i < 55; i++) values.push(message(String(i), "Observed a concrete result. ".repeat(300)));
    values.push({ type: "message", id: "system", parentId: null, timestamp: stamp, message: { role: "system", content: "PRIVATE_SYSTEM_PROMPT", timestamp: Date.parse(stamp) } });
    values.push({ type: "message", id: "private", parentId: null, timestamp: stamp, message: { role: "assistant", content: [
      { type: "thinking", thinking: "PRIVATE_THINKING" }, { type: "image", data: "PRIVATE_IMAGE" },
      { type: "text", text: "token=super-secret-value sk-abcdefghijklmnop user@example.com 10.1.2.3" },
      { type: "toolCall", name: "read", arguments: { path: "DO_NOT_SEND_ARGUMENTS" } },
    ] } });
    await writeFile(f.path, jsonl(values));
    const seen: string[] = [];
    await syncJournal(f.config, { summarize: async (input) => {
      const payload = JSON.stringify(input);
      assert.ok(Buffer.byteLength(payload) <= MAX_INPUT_BYTES);
      assert.doesNotMatch(payload, /PRIVATE_SYSTEM_PROMPT|PRIVATE_THINKING|PRIVATE_IMAGE|super-secret-value|sk-abcdefghijklmnop|user@example.com|10\.1\.2\.3|DO_NOT_SEND_ARGUMENTS/);
      seen.push(...input.evidence.map((event) => event.entryId));
      return summary(input);
    } });
    assert.equal(new Set(seen).size, 56);
    assert.equal((await openState(f.store)).state.watermarks[sourceId("one")].offset, (await readFile(f.path)).length);
    assert.doesNotMatch(await daily(f.config), /Observed a concrete result|super-secret-value/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("overlapping syncs serialize without a second summarizer call", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, jsonl([header("one", f.cwd), message("fresh")]));
    let calls = 0;
    const summarize: Summarizer = async (input) => { calls++; return summary(input); };
    await Promise.all([syncJournal(f.config, { summarize }), syncJournal(f.config, { summarize })]);
    assert.equal(calls, 1);
    assert.equal(parseMarkdown(await daily(f.config)).entries.length, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("model failure keeps evidence pending without starving an independent project", async () => {
  const f = await fixture();
  try {
    const other = join(f.root, "other");
    await mkdir(other);
    await writeFile(f.path, jsonl([header("one", f.cwd), message("fails")]));
    await writeFile(join(f.config.sessionsDir, "two.jsonl"), jsonl([header("two", other), message("works")]));
    const status = await syncJournal(f.config, { summarize: async (input) => {
      if (input.evidence.some((event) => event.entryId === "fails")) throw new Error("private secret error");
      return summary(input);
    } });
    assert.equal(status.failures[0].code, "summary-failed");
    assert.doesNotMatch(JSON.stringify(status), /private secret error/);
    const state = (await openState(f.store)).state;
    assert.equal(state.watermarks[sourceId("one")], undefined);
    assert.ok(state.watermarks[sourceId("two")]);
    await syncJournal(f.config, { summarize: summary });
    assert.deepEqual((await readJournalStatus(f.config)).failures, []);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("preserves edited resumes and replays pending output without regenerating or overwriting timeline", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, jsonl([header("one", f.cwd), message("first")]));
    await syncJournal(f.config, { summarize: summary });
    const state = (await openState(f.store)).state;
    const project = state.receipts[eventId("one", "first")][0].projectId;
    const resumePath = join(f.config.vaultDir, "projects", project, "resume.md");
    const generated = await readFile(resumePath, "utf8");
    await writeFile(resumePath, generated.replace("Implemented bounded journal ingestion", "My edited resumption instructions"));
    await appendFile(f.path, jsonl([message("second", "Resolved another concrete ingestion issue", "2030-03-12T10:05:00Z")]));
    const failed = await syncJournal(f.config, { summarize: summary });
    assert.equal(failed.pending.length, 1);
    const timeline = await daily(f.config);
    assert.equal(parseMarkdown(timeline).entries.length, 2);
    await syncJournal(f.config, { summarize: async () => { throw new Error("Must replay saved job"); } });
    assert.match(await readFile(resumePath, "utf8"), /My edited resumption instructions/);
    assert.equal(await daily(f.config), timeline);
    await writeFile(resumePath, generated);
    const retried = await syncJournal(f.config, { summarize: async () => { throw new Error("Must not summarize again"); } });
    assert.deepEqual(retried.pending, []);
    assert.deepEqual(retried.failures, []);
    assert.equal(await daily(f.config), timeline);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("recovers crash after resume write before baseline and receipts; uncertain deleted outputs fail closed", async () => {
  const f = await fixture();
  try {
    const projectId = stableId("project");
    const id = stableId("job");
    const resumeId = stableId("resume", projectId);
    const provenance = [{ projectId, sessionId: "one", entryId: "entry", cwd: f.cwd, branch: null, timestamp: stamp }];
    const resumeBody = "- outcome: Implemented crash recovery safely\n";
    const outputId = stableId("timeline");
    const job = {
      id, projectId, provenance,
      outputs: [{ path: "daily/2030-03-12.md", id: outputId, kind: "timeline", body: "Observed a concrete result\n", attempted: true }],
      resume: { id: resumeId, body: resumeBody, expected: null, attempted: true },
    };
    await f.store.replace("state", "journal.json", await f.store.read("state", "journal.json"), JSON.stringify({ version: 1, pending: [job], failures: [] }));
    await f.store.replace("vault", "daily/2030-03-12.md", await f.store.read("vault", "daily/2030-03-12.md"), appendEntry("", "timeline", outputId, job.outputs[0].body));
    const resumePath = `projects/${projectId}/resume.md`;
    await f.store.replace("vault", resumePath, await f.store.read("vault", resumePath), appendEntry("", "resume", resumeId, resumeBody));
    const result = await syncJournal(f.config, { summarize: async () => { throw new Error("No model during replay"); } });
    assert.deepEqual(result.pending, []);
    assert.equal((await f.store.read("state", `resume/${projectId}.md`)).text, resumeBody);
    assert.ok((await openState(f.store)).state.receipts[id]);
    const next = { ...job, id: stableId("another-job"), outputs: [{ ...job.outputs[0], id: stableId("missing-output") }], resume: null };
    await f.store.replace("state", "journal.json", await f.store.read("state", "journal.json"), JSON.stringify({ version: 1, pending: [next], failures: [] }));
    const uncertain = await syncJournal(f.config, { summarize: summary });
    assert.equal(uncertain.failures[0].code, "output-conflict");
    assert.equal(parseMarkdown(await daily(f.config)).entries.length, 1);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("proposals remain editable plain Markdown and completion targets must be supplied accepted IDs", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, jsonl([header("one", f.cwd), message("fresh")]));
    const projectId = stableId("directory", f.cwd);
    const taskId = stableId("accepted-task");
    await syncJournal(f.config, { acceptedTasks: [{ id: taskId, projectId, text: "Implement the journal service" }], summarize: async (input) => ({
      facts: [{ kind: "outcome", text: "Implemented the journal service", evidence: [input.evidence[0].id] }],
      tasks: [{ text: "Review the journal recovery behavior", evidence: [input.evidence[0].id] }],
      completions: [{ text: "Journal service implementation is finished", taskId, evidence: [input.evidence[0].id] }],
    }) });
    const proposals = parseMarkdown((await f.store.read("vault", "inbox/tasks.md")).text ?? "");
    const completions = parseMarkdown((await f.store.read("vault", "inbox/completions.md")).text ?? "");
    assert.equal(proposals.entries[0].checkbox?.checked, false);
    assert.match(proposals.entries[0].body, new RegExp(`pi-flowd-meta: project=${projectId}; evidence=`));
    assert.match(completions.entries[0].body, new RegExp(`target=${taskId}`));
    assert.equal((await f.store.read("vault", `projects/${projectId}/tasks.md`)).text, null);
    const input: SummaryInput = { projectId, evidence: extractEvidence(await readSession(f.path), new Map(), start.toISOString()), acceptedTasks: [] };
    assert.throws(() => validateSummary({ facts: [], tasks: [], completions: [{ text: "The task was fully completed", taskId, evidence: [input.evidence[0].id] }] }, input), /Unknown accepted/);
    assert.throws(() => validateSummary({ facts: [{ kind: "outcome", text: "It worked", evidence: [input.evidence[0].id] }], tasks: [], completions: [] }, input));
    assert.throws(() => validateSummary({ facts: [{ kind: "outcome", text: "Implemented a concrete feature", evidence: [stableId("invented")] }], tasks: [], completions: [] }, input));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("read-only status does not initialize state; malformed sources stay visibly pending", async () => {
  const f = await fixture();
  try {
    await rm(f.config.stateDir, { recursive: true });
    assert.equal((await readJournalStatus(f.config)).startedAt, null);
    await assert.rejects(readFile(join(f.config.stateDir, "state.json")), { code: "ENOENT" });
    await writeFile(f.path, jsonl([header("one", f.cwd)]) + "{invalid}\n");
    const status = await syncJournal(f.config, { now: start, summarize: async () => { throw new Error("No malformed evidence may reach the model"); } });
    assert.equal(status.failures[0].code, "source-unavailable");
    assert.deepEqual((await openState(f.store)).state.watermarks, {});
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("output validation redacts sensitive facts idempotently and rejects deadline proposals", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, jsonl([header("one", f.cwd), message("fresh")]));
    const input: SummaryInput = { projectId: stableId("project"), evidence: extractEvidence(await readSession(f.path), new Map(), start.toISOString()), acceptedTasks: [] };
    const response = {
      facts: [{ kind: "outcome", text: "Removed token=super-secret-value from generated output", evidence: [input.evidence[0].id] }], tasks: [], completions: [],
    };
    const safe = validateSummary(response, input);
    assert.doesNotMatch(JSON.stringify(safe), /super-secret-value/);
    assert.deepEqual(validateSummary(safe, input), safe);
    assert.throws(() => validateSummary({ ...response, tasks: [{ text: "Review the migration by Friday", evidence: [input.evidence[0].id] }] }, input), /deadlines/);
    assert.throws(() => validateSummary({ ...response, tasks: [{ text: "Review the migration plan", evidence: [input.evidence[0].id], deadline: "2030-03-13" }] }, input), /fields/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

function git(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => execFile("git", args, { cwd }, (error) => error ? reject(error) : resolve()));
}

test("concurrent sessions in real linked worktrees share project/day/window while historical branches remain distinct", async () => {
  const f = await fixture();
  try {
    await git(f.cwd, ["init", "-q"]);
    await git(f.cwd, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);
    const worktree = join(f.root, "worktree");
    await git(f.cwd, ["worktree", "add", "-qb", "fixture-branch", worktree]);
    const metadata = (id: string, branch: string) => ({ type: "custom", id, parentId: null, timestamp: stamp, customType: "pi-flowd-session", data: { child: false, branch } });
    await writeFile(f.path, jsonl([header("one", f.cwd), metadata("m1", "historical-main"), message("first")]));
    await writeFile(join(f.config.sessionsDir, "two.jsonl"), jsonl([header("two", worktree), metadata("m2", "historical-worktree"), message("second")]));
    let calls = 0;
    await syncJournal(f.config, { summarize: async (input) => {
      calls++;
      assert.equal(input.evidence.length, 2);
      assert.deepEqual(new Set(input.evidence.map((event) => event.branch)), new Set(["historical-main", "historical-worktree"]));
      return summary(input);
    } });
    assert.equal(calls, 1);
    assert.equal(parseMarkdown(await daily(f.config)).entries.length, 1);
    const receipts = (await openState(f.store)).state.receipts;
    assert.equal(receipts[eventId("one", "first")][0].projectId, receipts[eventId("two", "second")][0].projectId);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("fixed-model adapter uses argv/stdin/isolated flags and bounds failures using only a fake executable", async () => {
  const f = await fixture();
  try {
    const executable = join(f.root, "fake-pi.mjs");
    const report = join(f.root, "report.json");
    await writeFile(executable, `#!${process.execPath}\nlet text = ''; for await (const chunk of process.stdin) text += chunk;\nconst fs = await import('node:fs/promises');\nawait fs.writeFile(${JSON.stringify(report)}, JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),child:process.env.PI_CHILD,job:process.env.PI_FLOWD_JOB,input:JSON.parse(text)}));\nconsole.log(JSON.stringify({facts:[],tasks:[],completions:[]}));\n`);
    await chmod(executable, 0o700);
    const input: SummaryInput = { projectId: stableId("project"), evidence: [], acceptedTasks: [] };
    const summarize = createPiSummarizer({ cwd: f.root, executable });
    await summarize(input);
    const observed = JSON.parse(await readFile(report, "utf8"));
    assert.deepEqual(observed.args.slice(0, 4), ["--provider", "anthropic", "--model", "claude-haiku-5-5"]);
    for (const flag of ["--no-session", "--no-extensions", "--no-tools", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--system-prompt", "-p"]) assert.ok(observed.args.includes(flag));
    assert.equal(observed.child, "1");
    assert.equal(observed.job, "1");
    assert.deepEqual(observed.input, input);
    assert.equal(observed.cwd, f.root);
    await writeFile(executable, `#!${process.execPath}\nconsole.error('private credential failure'); process.exit(1);\n`);
    await assert.rejects(summarize(input), /Fixed Haiku subprocess/);
    await writeFile(executable, `#!${process.execPath}\nconsole.log('x'.repeat(40000));\n`);
    await assert.rejects(summarize(input), /Fixed Haiku subprocess/);
    await writeFile(executable, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`);
    await assert.rejects(createPiSummarizer({ cwd: f.root, executable, timeoutMs: 20 })(input), /Fixed Haiku subprocess/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
