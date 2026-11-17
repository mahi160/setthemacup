import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { FlowdConfig } from "./config.ts";
import { identifyProject, type ProjectIdentity } from "./identity.ts";
import { readJournalStatus, syncJournal, type JournalStatus } from "./journal.ts";
import { createPiRecommender, recommendationContext, validateRecommendation, type Recommendation, type Recommender } from "./recommendation.ts";
import { PrivateStore } from "./storage.ts";
import { selectTaskContext, type Summarizer } from "./summarizer.ts";
import { TaskService, unfinishedAcceptedTasks, type PlanningState } from "./tasks.ts";
import { readProjectViews, type ProjectView } from "./views.ts";

export interface FlowdSnapshot {
  planning: PlanningState;
  projects: ProjectView[];
  journal: JournalStatus;
  taskContext: { projectId: string; omitted: number; excerpted: number }[];
  recommendation: Recommendation | null;
  recommendationOmitted: number;
  recommendationExcerpted: number;
  warnings: string[];
}
export interface FlowdCommandOptions {
  config: FlowdConfig;
  cwd?: string;
  date?: string;
  summarize?: Summarizer;
  recommend?: Recommender;
  requestId?: string;
  now?: Date;
}
export interface FlowdCommandResult { text: string; exitCode: number; snapshot: FlowdSnapshot | null }

export const FLOWD_HELP = `today | resume [projectId] | inbox | now | sync | status
 task add [--project projectId] [--deadline YYYY-MM-DD] -- text
 task done taskId
 proposal accept|dismiss proposalId
 completion confirm|dismiss completionId
 focus add taskId | focus remove focusId
 operation abandon operationId
IDs may be full IDs or unique hex prefixes. Explicit commands confirm decisions.`;

export function resolveId(prefix: string | undefined, ids: string[]): string {
  if (typeof prefix !== "string" || !/^[a-f0-9]{1,64}$/.test(prefix)) throw new Error("Expected a full ID or unique hex prefix");
  const unique = [...new Set(ids)];
  if (unique.includes(prefix)) return prefix;
  const matches = unique.filter((id) => id.startsWith(prefix));
  const [match] = matches;
  if (match === undefined || matches.length !== 1) throw new Error(matches.length ? "Ambiguous ID prefix; use a longer ID" : "Unknown ID");
  return match;
}

function localDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export async function runFlowdCommand(args: readonly string[], options: FlowdCommandOptions): Promise<FlowdCommandResult> {
  let snapshot: FlowdSnapshot | null = null;
  try {
    const { config } = options;
    const date = options.date ?? localDate(options.now ?? new Date());
    const service = new TaskService(config);
    let conflict: string | null = null;
    try { await service.reconcile(); } catch (error) { conflict = error instanceof Error ? error.message : "Task reconciliation failed"; }
    let planning = await service.readPlanning(date);
    let current: ProjectIdentity | null = null;
    try { current = await identifyProject(options.cwd ?? process.cwd(), "flowd-command"); } catch {}
    const refresh = async () => {
      planning = await service.readPlanning(date);
      const journal = await readJournalStatus(config);
      const projectIds = [...planning.tasks, ...planning.proposals, ...planning.completions, ...planning.focus, ...journal.pending].map((item) => item.projectId);
      const projects = await readProjectViews(config, projectIds, current);
      const accepted = unfinishedAcceptedTasks(planning);
      const focusIds = planning.focus.map((focus) => focus.taskId);
      return {
        planning, projects, journal,
        taskContext: projects.map((project) => { const context = selectTaskContext(accepted, project.id, focusIds);
          return { projectId: project.id, omitted: context.omitted, excerpted: context.excerpted }; }),
        recommendation: null, recommendationOmitted: 0, recommendationExcerpted: 0, warnings: conflict ? [`Task conflict: ${conflict}`] : [],
      };
    };
    snapshot = await refresh();
    const [command = "today", action, ...rest] = args;
    let response = "";
    const requireLength = (length: number) => { if (args.length !== length) throw new Error(FLOWD_HELP); };
    const taskById = (prefix: string | undefined) => {
      const id = resolveId(prefix, planning.tasks.map((task) => task.id));
      const task = planning.tasks.find((task) => task.id === id);
      if (!task) throw new Error("Unknown task");
      return task;
    };
    if (!["today", "resume", "inbox", "now", "sync", "status", "help"].includes(command)) {
      if (conflict && !(command === "operation" && action === "abandon")) throw new Error(`Task conflict: ${conflict}`);
      if (command === "task" && action === "add") {
        let project = current?.id;
        let deadline: string | undefined;
        let index = 0;
        while (index < rest.length && rest[index] !== "--") {
          const flag = rest[index++];
          const value = rest[index++];
          if (!value) throw new Error(FLOWD_HELP);
          if (flag === "--project") project = resolveId(value, snapshot.projects.map((item) => item.id));
          else if (flag === "--deadline") deadline = value;
          else throw new Error(FLOWD_HELP);
        }
        if (!project) throw new Error("Cannot identify current project; supply --project");
        if (rest[index] !== "--" || !rest.slice(index + 1).length) throw new Error(FLOWD_HELP);
        response = `Added task ${await service.addTask({ requestId: options.requestId ?? randomUUID(), projectId: project, text: rest.slice(index + 1).join(" "), deadline })}`;
      } else if (command === "task" && action === "done") {
        requireLength(3);
        const task = taskById(rest[0]);
        await service.completeTask(task.projectId, task.id);
        response = `Completed task ${task.id}`;
      } else if (command === "proposal" && (action === "accept" || action === "dismiss")) {
        requireLength(3);
        const id = resolveId(rest[0], planning.proposals.map((item) => item.id));
        if (planning.proposals.some((item) => item.id === id && item.outcome !== null && item.outcome !== (action === "accept" ? "accepted" : "dismissed"))) throw new Error("Proposal already resolved differently");
        if (action === "accept") await service.acceptProposal(id); else await service.dismissProposal(id);
        response = `${action} proposal ${id}`;
      } else if (command === "completion" && (action === "confirm" || action === "dismiss")) {
        requireLength(3);
        const id = resolveId(rest[0], planning.completions.map((item) => item.id));
        if (planning.completions.some((item) => item.id === id && item.outcome !== null && item.outcome !== (action === "confirm" ? "confirmed" : "dismissed"))) throw new Error("Completion already resolved differently");
        if (action === "confirm") await service.confirmCompletion(id); else await service.dismissCompletion(id);
        response = `${action} completion ${id}`;
      } else if (command === "focus" && action === "add") {
        requireLength(3);
        const task = taskById(rest[0]);
        await service.selectFocus(date, task.projectId, task.id);
        response = `Selected focus ${task.id} for ${date}`;
      } else if (command === "focus" && action === "remove") {
        requireLength(3);
        const id = resolveId(rest[0], planning.focus.map((item) => item.id));
        const focus = planning.focus.find((item) => item.id === id);
        if (!focus) throw new Error("Unknown focus");
        await service.removeFocus(date, focus.taskId);
        response = `Removed focus ${id} for ${date}`;
      } else if (command === "operation" && action === "abandon") {
        requireLength(3);
        await service.abandonOperation(resolveId(rest[0], planning.pending));
        conflict = null;
        response = "Abandoned task operation; installed Markdown left unchanged";
      } else throw new Error(FLOWD_HELP);
      snapshot = await refresh();
    } else if (command === "sync") {
      requireLength(1);
      if (conflict) throw new Error(`Task conflict: ${conflict}`);
      await syncJournal(config, { acceptedTasks: unfinishedAcceptedTasks(planning), summarize: options.summarize, now: options.now,
        focusIds: planning.focus.map((focus) => focus.taskId) });
      snapshot = await refresh();
      response = "Journal synchronization finished";
    } else if (command === "now") {
      requireLength(1);
      if (conflict) throw new Error(`Task conflict: ${conflict}`);
      const context = recommendationContext(planning, snapshot.projects);
      snapshot.recommendationOmitted = context.omitted;
      snapshot.recommendationExcerpted = context.excerpted;
      let recommendation: Recommendation;
      if (!context.input.tasks.length && !context.input.evidence.length) {
        recommendation = { kind: "question", text: "Which unfinished task should be today's focus, or what is the current blocker?",
          reason: "No selected focus, explicit deadline, task notes or journal left-off evidence is available.", taskIds: [], evidence: [] };
      } else {
        const store = new PrivateStore(config);
        const worker = await store.read("state", "worker/.keep");
        if (worker.text === null) await store.replace("state", "worker/.keep", worker, "");
        const recommend = options.recommend ?? createPiRecommender({ cwd: join(config.stateDir, "worker") });
        recommendation = validateRecommendation(await recommend(context.input), context.input);
      }
      snapshot.recommendation = recommendation;
      const taskLinks = planning.tasks.filter((task) => recommendation.taskIds.includes(task.id)).map((task) =>
        `[${task.id}](${pathToFileURL(join(config.vaultDir, "projects", task.projectId, "tasks.md")).href}#^${task.id})`);
      const evidenceLinks = snapshot.projects.flatMap((project) => project.sources.filter((source) => recommendation.evidence.includes(source.id)).map((source) =>
        `${source.id} · source ${source.sourceId} · ${source.sessionId}:${source.entryId} · ${source.branch ?? "branch unknown"} · ${source.timestamp} · [journal](${pathToFileURL(join(config.vaultDir, "projects", project.id, "resume.md")).href})`));
      response = `${recommendation.kind}: ${recommendation.text}\nReason: ${recommendation.reason}\nTasks: ${taskLinks.join(", ") || "none"}\nEvidence: ${evidenceLinks.join("\n") || "none"}`;
    } else if (command === "resume") {
      if (args.length > 2) throw new Error(FLOWD_HELP);
      const selected = action ? resolveId(action, snapshot.projects.map((project) => project.id)) : null;
      response = snapshot.projects.filter((project) => !selected || project.id === selected).map((project) =>
        `${project.label} [${project.id}] · observed ${project.observedAt ?? "never"}\n${project.resume ?? "No resumption snapshot available."}\n` +
        project.sources.map((source) => `Evidence ${source.id} · source ${source.sourceId} · ${source.sessionId}:${source.entryId} · ${source.branch ?? "branch unknown"} · ${source.timestamp}`).join("\n")).join("\n\n") || "No projects or resumption snapshots available.";
    } else if (command === "inbox") {
      requireLength(1);
      response = [...planning.proposals.map((item) => ({ ...item, kind: "proposal" })), ...planning.completions.map((item) => ({ ...item, kind: "completion" }))]
        .filter((item) => item.outcome === null).map((item) => `${item.kind} ${item.id} · ${snapshot?.projects.find((project) => project.id === item.projectId)?.label}\n${item.body}`).join("\n") || "Inbox empty; see journal pending/failures below.";
    } else if (command === "today") {
      requireLength(args.length === 0 ? 0 : 1);
      response = `Today ${date}\nFocus:\n` + (planning.focus.map((focus) => {
        const task = planning.tasks.find((task) => task.id === focus.taskId && task.projectId === focus.projectId);
        return `${focus.id} → ${focus.taskId} · ${task ? `${task.checked ? "completed" : "unfinished"}: ${task.text}` : "target missing"}`;
      }).join("\n") || "None selected (no automatic rollover).") + "\nBacklog:\n" + snapshot.projects.map((project) =>
        `${project.label} [${project.id}]\n` + planning.tasks.filter((task) => task.projectId === project.id).map((task) => `${task.id} ${task.body}`).join("\n")).join("\n");
    } else if (command === "status") {
      requireLength(1);
      response = snapshot.projects.map((project) => `${project.label} [${project.id}] · observed ${project.observedAt ?? "never"}${project.resume === null ? " · no snapshot" : ""}`).join("\n");
    } else { requireLength(1); response = FLOWD_HELP; }
    const issues = [...snapshot.warnings, ...snapshot.planning.pending.map((id) => `Pending task operation: ${id}`),
      ...snapshot.journal.pending.map((item) => `Pending journal: ${item.id} · project ${item.projectId}`),
      ...snapshot.journal.failures.map((item) => `Journal failure: ${item.code}${item.reason ? ` (${item.reason})` : ""} · ${item.id} · ${item.at} · attempts ${item.attempts}`)];
    const omissions = snapshot.taskContext.filter((item) => item.omitted || item.excerpted).map((item) =>
      `AI task context ${item.projectId}: ${item.omitted} omitted, ${item.excerpted} excerpted (Markdown unchanged)`);
    if (snapshot.recommendationOmitted || snapshot.recommendationExcerpted) omissions.push(`Next-action context: ${snapshot.recommendationOmitted} records omitted, ${snapshot.recommendationExcerpted} excerpted (lists unchanged)`);
    const status = `Tracking since ${snapshot.journal.startedAt ?? "not initialized"} · ${snapshot.journal.sources} sources · ${snapshot.journal.pending.length} pending · ${snapshot.journal.failures.length} failures`;
    return { text: [response, status, ...issues, ...omissions].filter(Boolean).join("\n"), exitCode: issues.length ? 1 : 0, snapshot };
  } catch (error) {
    return { text: `pi-flowd: ${error instanceof Error ? error.message : "Command failed"}`, exitCode: 1, snapshot };
  }
}
