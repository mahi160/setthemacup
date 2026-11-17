import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { hasCode, record, type FlowdConfig } from "./config.ts";
import { stableId } from "./identity.ts";
import { appendEntry, parseMarkdown, type MarkdownEntry } from "./markdown.ts";
import { ConflictError, PrivateStore, withLock, type Snapshot } from "./storage.ts";
import type { AcceptedTask } from "./summarizer.ts";

export interface Task extends AcceptedTask {
  checked: boolean;
  body: string;
  deadline: string | null;
}

export type TaskOutcome = "accepted" | "dismissed" | "confirmed" | "manual" | "abandoned";

export interface TaskProposal {
  id: string;
  projectId: string;
  target: string | null;
  evidence: string[];
  text: string;
  body: string;
  checked: boolean;
  outcome: TaskOutcome | null;
}

export interface FocusItem {
  id: string;
  projectId: string;
  taskId: string;
  body: string;
  checked: boolean;
}

export interface PlanningState {
  date: string;
  tasks: Task[];
  proposals: TaskProposal[];
  completions: TaskProposal[];
  focus: FocusItem[];
  pending: string[];
}

export interface ManualTask {
  requestId: string;
  projectId: string;
  text: string;
  deadline?: string;
}

interface Action {
  path: string;
  id: string;
  kind: "task" | "proposal" | "completion";
  mode: "append" | "check" | "remove";
  body: string;
  expected: Snapshot;
  stage: "ready" | "attempted" | "done";
}

interface Decision {
  outcome: TaskOutcome;
  projectId: string;
  taskId: string | null;
  evidence: string[];
  done: boolean;
  actions: Action[];
}

interface Decisions {
  version: 1;
  decisions: Record<string, Decision>;
}

const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function identifier(value: string): string {
  if (!hash(value)) throw new Error("Invalid task identifier");
  return value;
}

function day(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Invalid local date");
  const parsed = new Date(`${value}T12:00:00`);
  if (!Number.isFinite(parsed.getTime()) || parsed.getFullYear() !== Number(value.slice(0, 4)) ||
    parsed.getMonth() + 1 !== Number(value.slice(5, 7)) || parsed.getDate() !== Number(value.slice(8))) {
    throw new Error("Invalid local date");
  }
  return value;
}

const taskPath = (projectId: string) => `projects/${identifier(projectId)}/tasks.md`;
const inboxPath = (kind: "proposal" | "completion") => kind === "proposal" ? "inbox/tasks.md" : "inbox/completions.md";

function parseDecisions(text: string | null): Decisions {
  if (text === null) return { version: 1, decisions: {} };
  const value: unknown = JSON.parse(text);
  if (!record(value) || value.version !== 1 || !record(value.decisions)) throw new Error("Invalid task decisions");
  const decisions: Record<string, Decision> = {};
  for (const [id, item] of Object.entries(value.decisions)) {
    if (!hash(id) || !record(item) || !hash(item.projectId) || !(item.taskId === null || hash(item.taskId)) ||
      typeof item.done !== "boolean" || !Array.isArray(item.evidence) || !item.evidence.every(hash) || !Array.isArray(item.actions)) {
      throw new Error("Invalid task decision");
    }
    const outcome = item.outcome;
    if (!(outcome === "accepted" || outcome === "dismissed" || outcome === "confirmed" || outcome === "manual" || outcome === "abandoned")) {
      throw new Error("Invalid task outcome");
    }
    const projectId = item.projectId;
    const actions = item.actions.map((action): Action => {
      if (!record(action) || !hash(action.id) || !(action.kind === "task" || action.kind === "proposal" || action.kind === "completion") ||
        !(action.mode === "append" || action.mode === "check" || action.mode === "remove") ||
        !(action.stage === "ready" || action.stage === "attempted" || action.stage === "done") || typeof action.body !== "string" ||
        !record(action.expected) || !(action.expected.text === null || typeof action.expected.text === "string") ||
        typeof action.expected.revision !== "string" || typeof action.path !== "string" ||
        action.path !== (action.kind === "task" ? taskPath(projectId) : inboxPath(action.kind))) {
        throw new Error("Invalid task action");
      }
      if (action.mode === "append") appendEntry("", action.kind, action.id, action.body);
      return {
        path: action.path, id: action.id, kind: action.kind, mode: action.mode, stage: action.stage, body: action.body,
        expected: { text: action.expected.text, revision: action.expected.revision },
      };
    });
    decisions[id] = { outcome, projectId: item.projectId, taskId: item.taskId, evidence: item.evidence, done: item.done, actions };
  }
  return { version: 1, decisions };
}

function proposal(entry: MarkdownEntry, kind: "proposal" | "completion", decisions: Decisions): TaskProposal {
  if (entry.kind !== kind || !entry.checkbox) throw new Error("Unexpected inbox entry");
  const lines = entry.body.split(/\r?\n/).filter((line) => line.trimStart().startsWith("pi-flowd-meta:"));
  const pattern = kind === "proposal"
    ? /^  pi-flowd-meta: project=([a-f0-9]{64}); evidence=([a-f0-9]{64}(?:,[a-f0-9]{64})*)$/
    : /^  pi-flowd-meta: project=([a-f0-9]{64}); target=([a-f0-9]{64}); evidence=([a-f0-9]{64}(?:,[a-f0-9]{64})*)$/;
  const [line] = lines;
  const match = lines.length === 1 && line !== undefined ? pattern.exec(line) : null;
  const projectId = match?.[1];
  const target = kind === "completion" ? match?.[2] : null;
  const references = match?.[kind === "completion" ? 3 : 2];
  if (projectId === undefined || target === undefined || references === undefined) throw new Error("Invalid proposal metadata");
  const evidence = references.split(",").sort();
  if (new Set(evidence).size !== evidence.length || entry.id !== stableId(kind, target ?? projectId, ...evidence)) {
    throw new Error("Invalid proposal identity");
  }
  const link = target === null
    ? `  Project: [${projectId}](../projects/${projectId}/tasks.md)`
    : `  Target: [${target}](../projects/${projectId}/tasks.md#${target})`;
  const links = entry.body.split(/\r?\n/).filter((line) => line.startsWith(target === null ? "  Project:" : "  Target:"));
  if (links.length !== 1 || links[0] !== link) throw new Error("Invalid proposal project or target link");
  return {
    id: entry.id, projectId, target, evidence, text: entry.checkbox.text, body: entry.body,
    checked: entry.checkbox.checked, outcome: decisions.decisions[entry.id]?.outcome ?? null,
  };
}

function task(entry: MarkdownEntry, projectId: string): Task {
  if (entry.kind !== "task" || !entry.checkbox) throw new Error("Unexpected project task entry");
  const deadline = /^  Deadline: ([^\r\n]+)\r?$/m.exec(entry.body)?.[1] ?? null;
  return { id: entry.id, projectId, text: entry.checkbox.text, checked: entry.checkbox.checked, body: entry.body, deadline };
}

function changed(left: Snapshot, right: Snapshot): boolean {
  return left.text !== right.text || left.revision !== right.revision;
}

function checked(text: string, entry: MarkdownEntry): string {
  const raw = text.slice(entry.start, entry.end);
  const bodyOffset = raw.indexOf("\n") + 1;
  return text.slice(0, entry.start) + raw.slice(0, bodyOffset) + raw.slice(bodyOffset).replace(/^- \[[ xX]\]/, "- [x]") + text.slice(entry.end);
}

export function unfinishedAcceptedTasks(planning: PlanningState): AcceptedTask[] {
  return planning.tasks.filter((item) => !item.checked).map(({ id, projectId, text }) => ({ id, projectId, text }));
}

export class TaskService {
  private readonly config: FlowdConfig;
  private readonly store: PrivateStore;

  constructor(config: FlowdConfig, store = new PrivateStore(config)) {
    this.config = { ...config };
    this.store = store;
  }

  private async locked<T>(action: () => Promise<T>): Promise<T> {
    const marker = await this.store.read("state", "tasks/.keep");
    if (marker.text === null) {
      try { await this.store.replace("state", "tasks/.keep", marker, ""); }
      catch (error) {
        if (!(error instanceof ConflictError) || (await this.store.read("state", "tasks/.keep")).text === null) throw error;
      }
    }
    await this.store.read("state", "tasks/.keep");
    return withLock(join(this.config.stateDir, "tasks"), action);
  }

  private async ledger() {
    const snapshot = await this.store.read("state", "tasks/decisions.json");
    return { snapshot, state: parseDecisions(snapshot.text) };
  }

  private async apply(id: string, decision: Decision, state: Decisions, initial: Snapshot): Promise<void> {
    let snapshot = initial;
    const save = async () => {
      snapshot = await this.store.replace("state", "tasks/decisions.json", snapshot, JSON.stringify(state, null, 2) + "\n");
    };
    if (decision.actions.every((action) => action.stage === "ready")) {
      for (const action of decision.actions) {
        if (changed(action.expected, await this.store.read("vault", action.path))) {
          throw new ConflictError("Task inputs changed before commitment");
        }
      }
    }
    for (const action of decision.actions) {
      if (action.stage === "done") continue;
      const current = await this.store.read("vault", action.path);
      const text = current.text ?? "";
      const entry = parseMarkdown(text).entries.find((item) => item.id === action.id);
      if (entry && entry.kind !== action.kind) throw new ConflictError("Task marker kind changed");
      if (action.stage === "attempted") {
        if (action.mode === "append") {
          if (!entry) throw new ConflictError(`Uncertain missing task output; abandon operation ${id} explicitly`);
          action.stage = "done";
          await save();
          continue;
        }
        if (changed(current, action.expected)) {
          action.stage = "done";
          await save();
          continue;
        }
      }
      if (changed(current, action.expected)) throw new ConflictError("Task input changed; reconcile before retrying");
      let candidate = text;
      if (action.mode === "append") candidate = appendEntry(text, action.kind, action.id, action.body);
      else if (!entry) throw new ConflictError("Task input was removed");
      else if (action.mode === "check") candidate = checked(text, entry);
      else candidate = text.slice(0, entry.start) + text.slice(entry.end);
      action.stage = "attempted";
      await save();
      if (candidate !== text) await this.store.replace("vault", action.path, current, candidate);
      action.stage = "done";
      await save();
    }
    decision.done = true;
    decision.actions = [];
    await save();
  }

  private async decide(id: string, build: (state: Decisions) => Promise<Decision | null>): Promise<void> {
    const ledger = await this.ledger();
    let decision = ledger.state.decisions[id];
    if (!decision) {
      const built = await build(ledger.state);
      if (built === null) return;
      decision = built;
      ledger.state.decisions[id] = decision;
      ledger.snapshot = await this.store.replace("state", "tasks/decisions.json", ledger.snapshot, JSON.stringify(ledger.state, null, 2) + "\n");
    }
    if (!decision.done) await this.apply(id, decision, ledger.state, ledger.snapshot);
  }

  async readPlanning(date: string): Promise<PlanningState> {
    day(date);
    const { state } = await this.ledger();
    const tasks: Task[] = [];
    await this.store.read("vault", "projects/.keep");
    const projects = await readdir(join(this.config.vaultDir, "projects")).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    });
    for (const projectId of projects.sort().filter(hash)) {
      const snapshot = await this.store.read("vault", taskPath(projectId));
      tasks.push(...parseMarkdown(snapshot.text ?? "").entries.map((entry) => task(entry, projectId)));
    }
    const readInbox = async (kind: "proposal" | "completion") => {
      const snapshot = await this.store.read("vault", inboxPath(kind));
      return parseMarkdown(snapshot.text ?? "").entries.map((entry) => proposal(entry, kind, state));
    };
    const focusSnapshot = await this.store.read("vault", `focus/${date}.md`);
    const focus = parseMarkdown(focusSnapshot.text ?? "").entries.map((entry): FocusItem => {
      const match = /^  Target: \[([a-f0-9]{64})\]\(\.\.\/projects\/([a-f0-9]{64})\/tasks\.md#\^\1\)\r?$/m.exec(entry.body);
      const taskId = match?.[1];
      const projectId = match?.[2];
      if (entry.kind !== "focus" || !entry.checkbox || taskId === undefined || projectId === undefined || entry.id !== stableId("focus", date, taskId)) {
        throw new Error("Invalid focus reference");
      }
      return { id: entry.id, taskId, projectId, body: entry.body, checked: entry.checkbox.checked };
    });
    return {
      date, tasks, proposals: await readInbox("proposal"), completions: await readInbox("completion"), focus,
      pending: Object.entries(state.decisions).filter(([, value]) => !value.done).map(([id]) => id),
    };
  }

  async addTask(input: ManualTask): Promise<string> {
    identifier(input.projectId);
    if (typeof input.requestId !== "string" || !input.requestId.trim() || typeof input.text !== "string" ||
      !input.text.trim() || /[\r\n\x00-\x1f\x7f]/.test(input.text)) throw new Error("Invalid manual task");
    if (input.deadline !== undefined) day(input.deadline);
    const id = stableId("manual", input.requestId);
    const taskId = stableId("task", id);
    await this.locked(async () => {
      const prior = (await this.ledger()).state.decisions[id];
      if (prior && prior.projectId !== input.projectId) throw new ConflictError("Manual request belongs to another project");
      await this.decide(id, async () => {
        const path = taskPath(input.projectId);
        const expected = await this.store.read("vault", path);
        const body = `- [ ] ${input.text}\n${input.deadline === undefined ? "" : `  Deadline: ${input.deadline}\n`}^${taskId}\n`;
        appendEntry(expected.text ?? "", "task", taskId, body);
        return {
          outcome: "manual", projectId: input.projectId, taskId, evidence: [], done: false,
          actions: [{ path, id: taskId, kind: "task", mode: "append", body, expected, stage: "ready" }],
        };
      });
    });
    return taskId;
  }

  private async inboxDecision(kind: "proposal" | "completion", id: string, dismiss: boolean, remove: boolean, requireChecked = false): Promise<void> {
    identifier(id);
    await this.decide(id, async (state) => {
      const path = inboxPath(kind);
      const expected = await this.store.read("vault", path);
      const entry = parseMarkdown(expected.text ?? "").entries.find((item) => item.id === id);
      if (!entry) throw new ConflictError("Proposal is missing");
      const item = proposal(entry, kind, state);
      if (requireChecked && !item.checked) return null;
      const actions: Action[] = [];
      const taskId = item.target ?? stableId("task", id);
      if (!dismiss) {
        const targetPath = taskPath(item.projectId);
        const targetSnapshot = await this.store.read("vault", targetPath);
        const target = parseMarkdown(targetSnapshot.text ?? "").entries.find((value) => value.id === taskId);
        if (kind === "completion") {
          if (!target || target.kind !== "task") throw new ConflictError("Completion target is not an accepted task in this project");
          actions.push({ path: targetPath, id: taskId, kind: "task", mode: "check", body: "", expected: targetSnapshot, stage: "ready" });
        } else {
          const body = item.body.replace(/^- \[[ xX]\]/, "- [ ]").split(/\r?\n/)
            .filter((line) => !/^  (?:Project: |pi-flowd-meta: |Evidence: )/.test(line)).join("\n") + `^${taskId}\n`;
          appendEntry(targetSnapshot.text ?? "", "task", taskId, body);
          actions.push({ path: targetPath, id: taskId, kind: "task", mode: "append", body, expected: targetSnapshot, stage: "ready" });
        }
        if (changed(expected, await this.store.read("vault", path))) throw new ConflictError("Proposal changed during acceptance");
      }
      if (!dismiss || remove) actions.push({ path, id, kind, mode: remove ? "remove" : "check", body: "", expected, stage: "ready" });
      return { outcome: dismiss ? "dismissed" : kind === "proposal" ? "accepted" : "confirmed", projectId: item.projectId, taskId, evidence: item.evidence, done: false, actions };
    });
  }

  async acceptProposal(id: string): Promise<void> {
    return this.locked(() => this.inboxDecision("proposal", id, false, false));
  }

  async dismissProposal(id: string, options: { remove?: boolean } = {}): Promise<void> {
    return this.locked(() => this.inboxDecision("proposal", id, true, options.remove ?? false));
  }

  async confirmCompletion(id: string): Promise<void> {
    return this.locked(() => this.inboxDecision("completion", id, false, false));
  }

  async dismissCompletion(id: string, options: { remove?: boolean } = {}): Promise<void> {
    return this.locked(() => this.inboxDecision("completion", id, true, options.remove ?? false));
  }

  async completeTask(projectId: string, id: string): Promise<void> {
    identifier(id);
    await this.locked(async () => {
      const path = taskPath(projectId);
      const snapshot = await this.store.read("vault", path);
      const text = snapshot.text ?? "";
      const entry = parseMarkdown(text).entries.find((item) => item.id === id && item.kind === "task");
      if (!entry) throw new ConflictError("Accepted task is missing");
      const candidate = checked(text, entry);
      if (candidate !== text) await this.store.replace("vault", path, snapshot, candidate);
    });
  }

  async selectFocus(date: string, projectId: string, id: string): Promise<void> {
    day(date);
    identifier(id);
    await this.locked(async () => {
      const snapshot = await this.store.read("vault", taskPath(projectId));
      const entry = parseMarkdown(snapshot.text ?? "").entries.find((item) => item.id === id && item.kind === "task");
      if (!entry?.checkbox || entry.checkbox.checked) throw new ConflictError("Focus requires an unfinished accepted task");
      const path = `focus/${date}.md`;
      const focus = await this.store.read("vault", path);
      const body = `- [ ] ${entry.checkbox.text}\n  Target: [${id}](../projects/${projectId}/tasks.md#^${id})\n`;
      const candidate = appendEntry(focus.text ?? "", "focus", stableId("focus", date, id), body);
      if (changed(snapshot, await this.store.read("vault", taskPath(projectId)))) throw new ConflictError("Focus target changed");
      if (candidate !== (focus.text ?? "")) await this.store.replace("vault", path, focus, candidate);
    });
  }

  async removeFocus(date: string, id: string): Promise<void> {
    day(date);
    identifier(id);
    await this.locked(async () => {
      const path = `focus/${date}.md`;
      const snapshot = await this.store.read("vault", path);
      const text = snapshot.text ?? "";
      const entry = parseMarkdown(text).entries.find((item) => item.id === stableId("focus", date, id) && item.kind === "focus");
      if (entry) await this.store.replace("vault", path, snapshot, text.slice(0, entry.start) + text.slice(entry.end));
    });
  }

  async reconcile(): Promise<void> {
    await this.locked(async () => {
      const ledger = await this.ledger();
      for (const [id, decision] of Object.entries(ledger.state.decisions)) {
        if (!decision.done) await this.decide(id, async () => decision);
      }
      for (const kind of ["proposal", "completion"] as const) {
        const latest = await this.ledger();
        const snapshot = await this.store.read("vault", inboxPath(kind));
        const entries = parseMarkdown(snapshot.text ?? "").entries;
        const items = entries.map((entry) => proposal(entry, kind, latest.state));
        for (const item of items) {
          if (item.checked && item.outcome === null) await this.inboxDecision(kind, item.id, false, false, true);
        }
      }
    });
  }

  async abandonOperation(id: string): Promise<void> {
    identifier(id);
    await this.locked(async () => {
      const ledger = await this.ledger();
      const decision = ledger.state.decisions[id];
      if (!decision || decision.done) throw new ConflictError("No pending task operation");
      decision.outcome = "abandoned";
      decision.done = true;
      decision.actions = [];
      await this.store.replace("state", "tasks/decisions.json", ledger.snapshot, JSON.stringify(ledger.state, null, 2) + "\n");
    });
  }
}
