import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { stableId } from "./identity.ts";
import { appendEntry, parseMarkdown } from "./markdown.ts";
import { eventId } from "./state.ts";
import { ConflictError, PrivateStore, type Snapshot } from "./storage.ts";
import { TaskService, unfinishedAcceptedTasks } from "./tasks.ts";

const projectId = stableId("project");
const otherProject = stableId("other-project");
const date = "2030-03-12";
const backlog = `projects/${projectId}/tasks.md`;

type Hook = (area: "vault" | "state", name: string, expected: Snapshot, text: string) => Promise<void>;

class ControlledStore extends PrivateStore {
  before: Hook | null = null;
  after: Hook | null = null;

  override async replace(area: "vault" | "state", name: string, expected: Snapshot, text: string): Promise<Snapshot> {
    await this.before?.(area, name, expected, text);
    const result = await super.replace(area, name, expected, text);
    await this.after?.(area, name, expected, text);
    return result;
  }
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-tasks-")));
  const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), publishedJournalDir: join(root, "published") }, {}, root);
  const store = new ControlledStore(config);
  const service = new TaskService(config, store);
  const put = async (path: string, text: string) => store.replace("vault", path, await store.read("vault", path), text);
  const seed = async (kind: "proposal" | "completion", options: { target?: string; project?: string; checked?: boolean; evidence?: string[] } = {}) => {
    const project = options.project ?? projectId;
    const evidence = (options.evidence ?? [stableId("event", kind)]).sort();
    const target = options.target;
    const id = stableId(kind, target ?? project, ...evidence);
    const link = target === undefined ? `  Project: [${project}](../projects/${project}/tasks.md)`
      : `  Target: [${target}](../projects/${project}/tasks.md#${target})`;
    const body = `- [${options.checked ? "x" : " "}] Review the migration plan\n${link}\n` +
      `  pi-flowd-meta: project=${project}; ${target === undefined ? "" : `target=${target}; `}evidence=${evidence.join(",")}\n  Evidence: fixture\n`;
    const path = kind === "proposal" ? "inbox/tasks.md" : "inbox/completions.md";
    const snapshot = await store.read("vault", path);
    await store.replace("vault", path, snapshot, appendEntry(snapshot.text ?? "Human notes\r\n- [ ] handwritten note\r\n", kind, id, body));
    return id;
  };
  return { root, config, store, service, put, seed };
}

test("manual capture is accepted, idempotent, deadline-only-by-user, and leaves handwritten boxes as notes", async () => {
  const f = await fixture();
  try {
    await f.put(backlog, "My notes\r\n- [ ] not a commitment\r\n");
    const input = { requestId: "capture", projectId, text: "Review migration" };
    const id = await f.service.addTask(input);
    const scheduled = await f.service.addTask({ requestId: "dated", projectId, text: "Ship migration", deadline: "2030-03-20" });
    assert.equal(await f.service.addTask(input), id);
    const planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks.length, 2);
    assert.equal(planning.tasks.find((item) => item.id === id)?.deadline, null);
    assert.equal(planning.tasks.find((item) => item.id === scheduled)?.deadline, "2030-03-20");
    assert.equal(unfinishedAcceptedTasks(planning).length, 2);
    assert.ok((await f.store.read("vault", backlog)).text?.startsWith("My notes\r\n- [ ] not a commitment\r\n"));
    assert.equal((await f.store.read("state", "state.json")).text, null);
    const receipts = (await f.store.read("state", "tasks/decisions.json")).text;
    assert.ok(receipts?.includes('"evidence": []'));
    assert.ok(!receipts?.includes("sessionId"));
    await assert.rejects(f.service.addTask({ ...input, requestId: "invalid", deadline: "2030-02-30" }), /Invalid local date/);
    await assert.rejects(f.service.addTask({ ...input, projectId: otherProject }), ConflictError);
    await f.put(backlog, "User deleted all commitments\n");
    await f.service.addTask(input);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("proposals remain suggestions until acceptance; stable evidence deduplicates and decisions survive deletion", async () => {
  const f = await fixture();
  try {
    const evidence = [eventId("fixture", "a"), eventId("fixture", "b")];
    const id = await f.seed("proposal", { evidence });
    const sources = ["a", "b"].map((entryId) => ({ projectId, sessionId: "fixture", entryId, cwd: f.root, branch: null, timestamp: "2030-03-12T12:00:00Z" }));
    const sourceState = JSON.stringify({ version: 1, startedAt: "2030-03-12T00:00:00Z", watermarks: {}, receipts: { [id]: sources } });
    await f.store.replace("state", "state.json", await f.store.read("state", "state.json"), sourceState);
    assert.equal(await f.seed("proposal", { evidence: [...evidence].reverse() }), id);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
    const inbox = await f.store.read("vault", "inbox/tasks.md");
    await f.put("inbox/tasks.md", (inbox.text ?? "").replace("Review the migration plan", "User-edited plan").replace("  Evidence: fixture", "  Evidence: fixture\n  Deadline: 2030-03-25\n  Preserve this note"));
    await f.service.acceptProposal(id);
    await f.service.acceptProposal(id);
    const planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks.length, 1);
    assert.equal(planning.tasks[0].id, stableId("task", id));
    assert.notEqual(planning.tasks[0].id, id);
    assert.equal(planning.tasks[0].text, "User-edited plan");
    assert.equal(planning.tasks[0].deadline, "2030-03-25");
    assert.match(planning.tasks[0].body, /Preserve this note/);
    assert.equal(planning.proposals[0].outcome, "accepted");
    assert.equal(planning.proposals[0].checked, true);
    assert.ok((await f.store.read("vault", "inbox/tasks.md")).text?.startsWith("Human notes\r\n- [ ] handwritten note\r\n"));
    await f.put(backlog, "Deleted by user\n");
    await f.put("inbox/tasks.md", "Keep these inbox notes\n");
    await f.service.acceptProposal(id);
    await f.seed("proposal", { checked: true, evidence });
    await f.service.reconcile();
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
    const ledger = JSON.parse((await f.store.read("state", "tasks/decisions.json")).text ?? "null");
    assert.deepEqual(ledger.decisions[id].evidence, evidence.sort());
    assert.equal((await f.store.read("state", "state.json")).text, sourceState);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("discard is durable, optionally removes only the selected entry, and checked replay cannot accept it", async () => {
  const f = await fixture();
  try {
    const kept = await f.seed("proposal");
    const removed = await f.seed("proposal", { evidence: [stableId("other-event")] });
    await f.service.dismissProposal(kept);
    await f.service.dismissProposal(removed, { remove: true });
    let inbox = (await f.store.read("vault", "inbox/tasks.md")).text ?? "";
    assert.equal(parseMarkdown(inbox).entries.length, 1);
    assert.ok(inbox.startsWith("Human notes\r\n- [ ] handwritten note\r\n"));
    inbox = inbox.replace("- [ ] Review", "- [x] Review");
    await f.put("inbox/tasks.md", inbox);
    await f.seed("proposal", { checked: true, evidence: [stableId("other-event")] });
    await f.service.reconcile();
    await f.service.acceptProposal(kept);
    await f.service.acceptProposal(removed);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
    assert.ok((await f.service.readPlanning(date)).proposals.every((item) => item.outcome === "dismissed"));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("external checked proposals accept; external task edits, deadlines and checkbox state are authoritative", async () => {
  const f = await fixture();
  try {
    await f.seed("proposal", { checked: true });
    await f.service.reconcile();
    const before = (await f.store.read("vault", backlog)).text ?? "";
    const edited = before.replace("- [ ] Review the migration plan", "- [X] Editor wording\r\n  Deadline: 2031-01-02") + "Outside content\r\n";
    await f.put(backlog, edited);
    await f.service.reconcile();
    let planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks[0].checked, true);
    assert.equal(planning.tasks[0].text, "Editor wording");
    assert.equal(planning.tasks[0].deadline, "2031-01-02");
    assert.deepEqual(unfinishedAcceptedTasks(planning), []);
    assert.equal((await f.store.read("vault", backlog)).text, edited);
    await f.put(backlog, edited.replace("[X]", "[ ]"));
    await f.service.reconcile();
    planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks[0].checked, false);
    await f.service.completeTask(projectId, planning.tasks[0].id);
    assert.equal((await f.service.readPlanning(date)).tasks[0].checked, true);
    assert.match((await f.store.read("vault", backlog)).text ?? "", /Outside content\r\n$/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("reconciliation rereads a checked inbox decision and respects an intervening external uncheck", async () => {
  for (const kind of ["proposal", "completion"] as const) {
    const f = await fixture();
    try {
      const target = kind === "completion" ? await f.service.addTask({ requestId: "target", projectId, text: "Still unfinished" }) : undefined;
      await f.seed(kind, { target, checked: true });
      const path = kind === "proposal" ? "inbox/tasks.md" : "inbox/completions.md";
      class EditorStore extends PrivateStore {
        edited = false;
        override async read(area: "vault" | "state", name: string): Promise<Snapshot> {
          const snapshot = await super.read(area, name);
          if (!this.edited && area === "vault" && name === path) {
            this.edited = true;
            await writeFile(join(f.config.vaultDir, path), (snapshot.text ?? "").replace("[x] Review", "[ ] Review"));
          }
          return snapshot;
        }
      }
      await new TaskService(f.config, new EditorStore(f.config)).reconcile();
      const planning = await f.service.readPlanning(date);
      assert.equal(planning.tasks.length, kind === "proposal" ? 0 : 1);
      assert.ok(planning.tasks.every((item) => !item.checked));
      assert.equal((kind === "proposal" ? planning.proposals : planning.completions)[0].outcome, null);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("completion confirmation checks only its same-project accepted target; dismissed/replayed completions cannot reset edits", async () => {
  const f = await fixture();
  try {
    const first = await f.service.addTask({ requestId: "one", projectId, text: "First commitment" });
    const second = await f.service.addTask({ requestId: "two", projectId, text: "Second commitment" });
    const completion = await f.seed("completion", { target: first });
    assert.ok((await f.service.readPlanning(date)).tasks.every((item) => !item.checked));
    await f.service.confirmCompletion(completion);
    let planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks.find((item) => item.id === first)?.checked, true);
    assert.equal(planning.tasks.find((item) => item.id === second)?.checked, false);
    const edited = ((await f.store.read("vault", backlog)).text ?? "").replace("[x] First", "[ ] Edited first");
    await f.put(backlog, edited);
    await f.service.confirmCompletion(completion);
    await f.service.reconcile();
    assert.equal((await f.store.read("vault", backlog)).text, edited);
    const discarded = await f.seed("completion", { target: second, evidence: [stableId("discarded")] });
    await f.service.dismissCompletion(discarded, { remove: true });
    await f.seed("completion", { target: second, checked: true, evidence: [stableId("discarded")] });
    await f.service.reconcile();
    assert.equal((await f.service.readPlanning(date)).tasks.find((item) => item.id === second)?.checked, false);
    const external = await f.seed("completion", { target: second, checked: true, evidence: [stableId("external")] });
    await f.service.reconcile();
    planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks.find((item) => item.id === second)?.checked, true);
    assert.equal(planning.completions.find((item) => item.id === external)?.outcome, "confirmed");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("completion trust boundary rejects malformed metadata, changed links, unknown targets and cross-project targets", async () => {
  const f = await fixture();
  try {
    const target = await f.service.addTask({ requestId: "one", projectId, text: "Known task" });
    const wrongProject = await f.seed("completion", { project: otherProject, target });
    await assert.rejects(f.service.confirmCompletion(wrongProject), ConflictError);
    const missing = await f.seed("completion", { target: stableId("missing") });
    await assert.rejects(f.service.confirmCompletion(missing), ConflictError);
    await f.put("inbox/completions.md", "");
    const valid = await f.seed("completion", { target });
    const text = (await f.store.read("vault", "inbox/completions.md")).text ?? "";
    await f.put("inbox/completions.md", text.replace(`target=${target};`, `target=${stableId("forged")};`));
    await assert.rejects(f.service.confirmCompletion(valid), /Invalid proposal identity/);
    await f.put("inbox/completions.md", text.replace(`tasks.md#${target}`, `tasks.md#${stableId("forged")}`));
    await assert.rejects(f.service.confirmCompletion(valid), /Invalid proposal project or target link/);
    await f.put("inbox/completions.md", text.replace("pi-flowd-meta:", "pi-flowd-broken:"));
    await assert.rejects(f.service.reconcile(), /Invalid proposal metadata/);
    assert.equal((await f.store.read("vault", backlog)).text?.includes("[x]"), false);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("editor changes before the first task write conflict without inserting a stale commitment", async () => {
  const f = await fixture();
  try {
    const id = await f.seed("proposal");
    f.store.after = async (area, path) => {
      if (area === "state" && path === "tasks/decisions.json") {
        f.store.after = null;
        const inbox = join(f.config.vaultDir, "inbox/tasks.md");
        const text = await readFile(inbox, "utf8");
        await writeFile(inbox, text.replace("Review the migration plan", "User changed their plan"));
      }
    };
    await assert.rejects(f.service.acceptProposal(id), ConflictError);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
    assert.equal((await f.service.readPlanning(date)).proposals[0].text, "User changed their plan");
    await f.service.abandonOperation(id);
    await f.service.reconcile();
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("crash after accepted insertion recovers without duplicating or resetting externally edited task status", async () => {
  const f = await fixture();
  try {
    const id = await f.seed("proposal");
    f.store.after = async (area, path) => {
      if (area === "vault" && path === backlog) {
        f.store.after = null;
        throw new Error("simulated crash");
      }
    };
    await assert.rejects(f.service.acceptProposal(id), /simulated crash/);
    const edited = ((await f.store.read("vault", backlog)).text ?? "").replace("- [ ] Review the migration plan", "- [x] User finished edited task\n  Deadline: 2030-04-01");
    await f.put(backlog, edited);
    const restarted = new TaskService(f.config);
    await restarted.reconcile();
    assert.equal((await f.store.read("vault", backlog)).text, edited);
    const planning = await restarted.readPlanning(date);
    assert.equal(planning.tasks.length, 1);
    assert.equal(planning.tasks[0].checked, true);
    assert.equal(planning.proposals[0].outcome, "accepted");
    assert.deepEqual(planning.pending, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("uncertain deleted output is never resurrected and explicit abandonment durably ends recovery", async () => {
  const f = await fixture();
  try {
    const id = await f.seed("proposal");
    f.store.after = async (area, path) => {
      if (area === "vault" && path === backlog) {
        f.store.after = null;
        throw new Error("simulated crash");
      }
    };
    await assert.rejects(f.service.acceptProposal(id), /simulated crash/);
    await f.put(backlog, "User removed inserted task\n");
    await assert.rejects(f.service.reconcile(), /Uncertain missing task output/);
    assert.equal((await f.store.read("vault", backlog)).text, "User removed inserted task\n");
    await f.service.abandonOperation(id);
    await f.service.reconcile();
    assert.equal((await f.service.readPlanning(date)).tasks.length, 0);
    assert.equal((await f.service.readPlanning(date)).proposals[0].outcome, "abandoned");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("crash during completion recovery preserves editor wording and explicit later unchecks", async () => {
  const f = await fixture();
  try {
    const target = await f.service.addTask({ requestId: "one", projectId, text: "Complete this task" });
    const id = await f.seed("completion", { target });
    f.store.after = async (area, path) => {
      if (area === "vault" && path === backlog) {
        f.store.after = null;
        throw new Error("simulated crash");
      }
    };
    await assert.rejects(f.service.confirmCompletion(id), /simulated crash/);
    const edited = ((await f.store.read("vault", backlog)).text ?? "").replace("[x] Complete this task", "[ ] User revised task");
    await f.put(backlog, edited);
    await f.service.reconcile();
    assert.equal((await f.store.read("vault", backlog)).text, edited);
    assert.deepEqual((await f.service.readPlanning(date)).pending, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("focus is explicit, capped at three including checked references, removable, and never rolls over", async () => {
  const f = await fixture();
  try {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await f.service.addTask({ requestId: String(i), projectId, text: `Task ${i}` }));
    const before = (await f.store.read("vault", backlog)).text;
    for (const id of ids.slice(0, 3)) await f.service.selectFocus(date, projectId, id);
    await f.service.selectFocus(date, projectId, ids[0]);
    await assert.rejects(f.service.selectFocus(date, projectId, ids[3]), /limited to three/);
    const focusPath = `focus/${date}.md`;
    const focus = ((await f.store.read("vault", focusPath)).text ?? "").replace("[ ] Task 0", "[x] Task 0") + "My daily notes\r\n";
    await f.put(focusPath, focus);
    await assert.rejects(f.service.selectFocus(date, projectId, ids[3]), /limited to three/);
    await f.service.removeFocus(date, ids[0]);
    await f.service.selectFocus(date, projectId, ids[3]);
    assert.equal((await f.service.readPlanning(date)).focus.length, 3);
    assert.match((await f.store.read("vault", focusPath)).text ?? "", /My daily notes\r\n/);
    assert.equal((await f.service.readPlanning("2030-03-13")).focus.length, 0);
    assert.equal((await f.store.read("vault", "focus/2030-03-13.md")).text, null);
    assert.equal((await f.store.read("vault", backlog)).text, before);
    await assert.rejects(f.service.selectFocus("2030-02-30", projectId, ids[0]), /Invalid local date/);
    await assert.rejects(f.service.selectFocus(date, projectId, stableId("unknown")), ConflictError);
    await f.service.completeTask(projectId, ids[0]);
    await assert.rejects(f.service.selectFocus("2030-03-13", projectId, ids[0]), ConflictError);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("observed editor conflicts never overwrite task files; partial acceptance preserves outside proposal changes", async () => {
  const f = await fixture();
  try {
    const taskId = await f.service.addTask({ requestId: "one", projectId, text: "Original task" });
    f.store.before = async (area, path) => {
      if (area === "vault" && path === backlog) {
        f.store.before = null;
        const text = await readFile(join(f.config.vaultDir, path), "utf8");
        await writeFile(join(f.config.vaultDir, path), text.replace("Original task", "Editor wins"));
      }
    };
    await assert.rejects(f.service.completeTask(projectId, taskId), ConflictError);
    assert.equal((await f.service.readPlanning(date)).tasks[0].text, "Editor wins");
    assert.equal((await f.service.readPlanning(date)).tasks[0].checked, false);
    await f.service.completeTask(projectId, taskId);
    const id = await f.seed("proposal");
    f.store.before = async (area, path) => {
      if (area === "vault" && path === "inbox/tasks.md") {
        f.store.before = null;
        const text = await readFile(join(f.config.vaultDir, path), "utf8");
        await writeFile(join(f.config.vaultDir, path), text + "Editor added this outside note\n");
      }
    };
    await assert.rejects(f.service.acceptProposal(id), ConflictError);
    await f.service.reconcile();
    assert.equal((await f.service.readPlanning(date)).tasks.length, 2);
    assert.match((await f.store.read("vault", "inbox/tasks.md")).text ?? "", /Editor added this outside note\n$/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

function child(code: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "--eval", code, ...args], { timeout: 15_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

test("independent processes serialize task acceptance and focus cap without nested writer locks", async () => {
  const f = await fixture();
  try {
    const id = await f.seed("proposal");
    const url = new URL("./tasks.ts", import.meta.url).href;
    const accept = `
      import { TaskService } from ${JSON.stringify(url)};
      await new TaskService(JSON.parse(process.argv[1])).acceptProposal(process.argv[2]);
    `;
    await Promise.all([child(accept, [JSON.stringify(f.config), id]), child(accept, [JSON.stringify(f.config), id])]);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 1);
    const ids = [stableId("task", id)];
    for (let i = 0; i < 3; i++) ids.push(await f.service.addTask({ requestId: `parallel-${i}`, projectId, text: `Parallel task ${i}` }));
    const select = `
      import { TaskService } from ${JSON.stringify(url)};
      try { await new TaskService(JSON.parse(process.argv[1])).selectFocus(process.argv[2], process.argv[3], process.argv[4]); }
      catch (error) { if (!error.message.includes("limited to three")) throw error; }
    `;
    await Promise.all(ids.map((taskId) => child(select, [JSON.stringify(f.config), date, projectId, taskId])));
    assert.equal((await f.service.readPlanning(date)).focus.length, 3);
    assert.equal((await f.service.readPlanning(date)).tasks.length, 4);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("planning and summarizer context helper never truncate the actual accepted backlog", async () => {
  const f = await fixture();
  try {
    let text = "";
    for (let i = 0; i < 70; i++) text = appendEntry(text, "task", stableId("large-backlog", String(i)), `- [ ] ${"Task wording ".repeat(30)}${i}\n`);
    await f.put(backlog, text);
    const planning = await f.service.readPlanning(date);
    assert.equal(planning.tasks.length, 70);
    const context = unfinishedAcceptedTasks(planning);
    assert.equal(context.length, 70);
    assert.ok(context[0].text.length > 240);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
