import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { record, type FlowdConfig } from "./config.ts";
import { identifyProject, stableId } from "./identity.ts";
import { appendEntry, parseMarkdown, replaceResume } from "./markdown.ts";
import { extractEvidence, readSession, sessionFiles, redact, type SessionSource, type SourceEvidence } from "./sessions.ts";
import { eventId, openState, parseState, sourceId, type Provenance } from "./state.ts";
import { PrivateStore, withLock } from "./storage.ts";
import { createPiSummarizer, MAX_INPUT_BYTES, selectTaskContext, validateSummary, type AcceptedTask, type Summarizer, type Summary, type SummaryInput } from "./summarizer.ts";

interface Output {
  path: string;
  id: string;
  kind: "timeline" | "proposal" | "completion";
  body: string;
  attempted: boolean;
}

interface Resume {
  id: string;
  body: string;
  expected: string | null;
  attempted: boolean;
}

interface Job {
  id: string;
  projectId: string;
  provenance: Provenance[];
  outputs: Output[];
  resume: Resume | null;
}

type FailureReason = "record-too-large" | "invalid-source" | "source-changing" | "model-unavailable" | "invalid-model-json" |
  "invalid-summary-text" | "invalid-summary-evidence" | "proposed-deadline" | "input-too-large" | "invalid-summary";

const failureReasons = new Map<string, FailureReason>([
  ["Session record exceeds bounded scan size", "record-too-large"],
  ["Invalid v3 session header", "invalid-source"], ["Invalid session entry", "invalid-source"],
  ["Invalid session record", "invalid-source"], ["Session changed during snapshot read", "source-changing"],
  ["Fixed Haiku subprocess unavailable, failed, timed out or exceeded output bound", "model-unavailable"],
  ["Invalid model JSON response", "invalid-model-json"], ["Invalid concise summary fact", "invalid-summary-text"],
  ["Invalid summary evidence references", "invalid-summary-evidence"],
  ["Task proposals cannot set deadlines", "proposed-deadline"], ["Model input exceeds bound", "input-too-large"],
]);
function isFailureReason(value: unknown): value is FailureReason {
  return value === "invalid-summary" || [...failureReasons.values()].some((reason) => reason === value);
}

export interface JournalFailure {
  id: string;
  code: "source-unavailable" | "summary-failed" | "output-conflict";
  reason?: FailureReason;
  attempts: number;
  at: string;
}

interface JournalState {
  version: 1;
  pending: Job[];
  failures: JournalFailure[];
}

export interface JournalStatus {
  startedAt: string | null;
  sources: number;
  pending: { id: string; projectId: string }[];
  failures: JournalFailure[];
}

export interface SyncOptions {
  summarize?: Summarizer;
  acceptedTasks?: AcceptedTask[];
  excludedSessionIds?: readonly string[];
  now?: Date;
  focusIds?: readonly string[];
}

const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function parseJournal(text: string | null): JournalState {
  if (text === null) return { version: 1, pending: [], failures: [] };
  const value: unknown = JSON.parse(text);
  if (!record(value) || value.version !== 1 || !Array.isArray(value.pending) || !Array.isArray(value.failures) ||
    value.failures.length > 128) throw new Error("Invalid journal state");
  const pending = value.pending.map((item): Job => {
    if (!record(item) || !hash(item.id) || !hash(item.projectId) || !Array.isArray(item.outputs) || item.outputs.length > 7) {
      throw new Error("Invalid pending journal job");
    }
    const provenance = Object.values(parseState({ version: 1, startedAt: "2000-01-01T00:00:00Z", watermarks: {}, receipts: { [item.id]: item.provenance } }).receipts).flat();
    if (!provenance.every((entry) => entry.projectId === item.projectId)) throw new Error("Invalid job project");
    const outputs = item.outputs.map((output): Output => {
      if (!record(output) || !hash(output.id) || typeof output.body !== "string" || typeof output.attempted !== "boolean" ||
        !(output.kind === "timeline" || output.kind === "proposal" || output.kind === "completion") ||
        typeof output.path !== "string" || !(output.kind === "timeline" ? /^daily\/\d{4}-\d{2}-\d{2}\.md$/.test(output.path)
          : output.path === (output.kind === "proposal" ? "inbox/tasks.md" : "inbox/completions.md"))) {
        throw new Error("Invalid pending journal output");
      }
      appendEntry("", output.kind, output.id, output.body);
      return { path: output.path, id: output.id, kind: output.kind, body: output.body, attempted: output.attempted };
    });
    let resume: Resume | null = null;
    if (item.resume !== null) {
      const entry = item.resume;
      if (!record(entry) || !hash(entry.id) || typeof entry.body !== "string" || !entry.body.endsWith("\n") ||
        !(entry.expected === null || typeof entry.expected === "string") || typeof entry.attempted !== "boolean") {
        throw new Error("Invalid pending resume");
      }
      appendEntry("", "resume", entry.id, entry.body);
      resume = { id: entry.id, body: entry.body, expected: entry.expected, attempted: entry.attempted };
    }
    return { id: item.id, projectId: item.projectId, provenance, outputs, resume };
  });
  if (new Set(pending.map((job) => job.id)).size !== pending.length) throw new Error("Duplicate journal jobs");
  const failures = value.failures.map((item): JournalFailure => {
    if (!record(item) || !hash(item.id) || !(item.code === "source-unavailable" || item.code === "summary-failed" || item.code === "output-conflict") ||
      typeof item.attempts !== "number" || !Number.isSafeInteger(item.attempts) || item.attempts < 1 ||
      typeof item.at !== "string" || !Number.isFinite(Date.parse(item.at)) ||
      (item.reason !== undefined && !isFailureReason(item.reason))) throw new Error("Invalid journal failure");
    return { id: item.id, code: item.code, attempts: item.attempts, at: item.at,
      ...(isFailureReason(item.reason) ? { reason: item.reason } : {}) };
  });
  return { version: 1, pending, failures };
}

export async function readJournalStatus(config: FlowdConfig): Promise<JournalStatus> {
  const store = new PrivateStore(config);
  const saved = await store.read("state", "state.json");
  const state = saved.text === null ? null : parseState(JSON.parse(saved.text));
  const journal = parseJournal((await store.read("state", "journal.json")).text);
  return {
    startedAt: state?.startedAt ?? null, sources: Object.keys(state?.watermarks ?? {}).length,
    pending: journal.pending.map(({ id, projectId }) => ({ id, projectId })), failures: journal.failures,
  };
}

function localDay(timestamp: string): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function plain(text: string): string {
  return redact(text).replace(/[\\`*_{}\[\]<>#|!]/g, "\\$&").replace(/[\r\n\x00-\x1f\x7f]/g, " ");
}

function evidenceLinks(events: SourceEvidence[]): string {
  return events.map((event) => `[${plain(event.sessionId)}:${plain(event.entryId)} · ${event.branch === null ? "branch unknown" : plain(event.branch)}](${pathToFileURL(event.source).href}#${encodeURIComponent(event.entryId)})`).join(" · ");
}

async function makeJob(store: PrivateStore, input: SummaryInput, summary: Summary, provenance: Provenance[]): Promise<Job> {
  const ids = input.evidence.map((event) => event.id).sort();
  const id = stableId("journal-job", input.projectId, ...ids);
  const outputs: Output[] = [];
  let resume: Resume | null = null;
  const events = [...input.evidence].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const first = events.reduce((first) => first);
  const last = events.reduce((_, last) => last);
  const day = localDay(first.timestamp);
  const link = (references: string[]) => evidenceLinks(events.filter((event) => references.includes(event.id)));
  if (summary.facts.length) {
    const body = `### ${first.timestamp} – ${last.timestamp} · [Project](../projects/${input.projectId}/resume.md)\n` +
      summary.facts.map((fact) => `- ${fact.kind}: ${plain(fact.text)}`).join("\n") +
      `\nSources: ${evidenceLinks(events)}\n`;
    outputs.push({ path: `daily/${day}.md`, id: stableId("timeline", ...ids), kind: "timeline", body, attempted: false });
    const baseline = await store.read("state", `resume/${input.projectId}.md`);
    resume = {
      id: stableId("resume", input.projectId), expected: baseline.text, attempted: false,
      body: summary.facts.map((fact) => `- ${fact.kind}: ${plain(fact.text)}`).join("\n") +
        `\nJournal: [${day}](../../daily/${day}.md)\nSources: ${evidenceLinks(events)}\n`,
    };
  }
  for (const task of summary.tasks) {
    outputs.push({
      path: "inbox/tasks.md", id: stableId("proposal", input.projectId, ...task.evidence), kind: "proposal", attempted: false,
      body: `- [ ] ${plain(task.text)}\n  Project: [${input.projectId}](../projects/${input.projectId}/tasks.md)\n` +
        `  pi-flowd-meta: project=${input.projectId}; evidence=${task.evidence.join(",")}\n  Evidence: ${link(task.evidence)}\n`,
    });
  }
  for (const completion of summary.completions) {
    outputs.push({
      path: "inbox/completions.md", id: stableId("completion", completion.taskId, ...completion.evidence), kind: "completion", attempted: false,
      body: `- [ ] ${plain(completion.text)}\n  Target: [${completion.taskId}](../projects/${input.projectId}/tasks.md#${completion.taskId})\n` +
        `  pi-flowd-meta: project=${input.projectId}; target=${completion.taskId}; evidence=${completion.evidence.join(",")}\n  Evidence: ${link(completion.evidence)}\n`,
    });
  }
  const job = { id, projectId: input.projectId, provenance, outputs, resume };
  parseJournal(JSON.stringify({ version: 1, pending: [job], failures: [] }));
  return job;
}

export async function syncJournal(config: FlowdConfig, options: SyncOptions = {}): Promise<JournalStatus> {
  const store = new PrivateStore(config);
  const lockMarker = await store.read("state", "pipeline/.keep");
  if (lockMarker.text === null) {
    try { await store.replace("state", "pipeline/.keep", lockMarker, ""); }
    catch {
      if ((await store.read("state", "pipeline/.keep")).text === null) throw new Error("Pipeline lock directory unavailable");
    }
  }
  return withLock(join(config.stateDir, "pipeline"), async () => {
    const now = options.now ?? new Date();
    const opened = await openState(store, now);
    const startedAt = opened.state.startedAt;
    let journalSnapshot = await store.read("state", "journal.json");
    const journal = parseJournal(journalSnapshot.text);
    const saveJournal = async () => {
      journalSnapshot = await store.replace("state", "journal.json", journalSnapshot, JSON.stringify(journal, null, 2) + "\n");
    };
    const fail = async (id: string, code: JournalFailure["code"], error?: unknown) => {
      const prior = journal.failures.find((failure) => failure.id === id);
      const reason = error instanceof SyntaxError ? "invalid-source" : error instanceof Error ? failureReasons.get(error.message) : undefined;
      journal.failures = journal.failures.filter((failure) => failure.id !== id);
      journal.failures.push({ id, code, ...(reason ? { reason } : code === "summary-failed" ? { reason: "invalid-summary" } : {}),
        at: now.toISOString(), attempts: Math.min((prior?.attempts ?? 0) + 1, Number.MAX_SAFE_INTEGER) });
      journal.failures = journal.failures.slice(-128);
      await saveJournal();
    };
    const clear = (id: string) => { journal.failures = journal.failures.filter((failure) => failure.id !== id); };
    const blocked = new Set<string>();
    const apply = async (job: Job) => {
      const currentState = await openState(store);
      if (!currentState.state.receipts[job.id]) {
        for (const output of job.outputs) {
          if (currentState.state.receipts[output.id]) continue;
          const snapshot = await store.read("vault", output.path);
          const text = snapshot.text ?? "";
          const existing = parseMarkdown(text).entries.find((entry) => entry.id === output.id);
          if (existing) {
            if (existing.kind !== output.kind) throw new Error("Output marker kind changed");
            continue;
          }
          if (output.attempted) throw new Error("Uncertain missing output; reconciliation required");
          output.attempted = true;
          await saveJournal();
          await store.replace("vault", output.path, snapshot, appendEntry(text, output.kind, output.id, output.body));
        }
        const newestObservation = Object.entries(currentState.state.receipts).reduce((latest, [id, entries]) => {
          if (entries[0]?.projectId !== job.projectId ||
            id !== stableId("timeline", ...entries.map((entry) => eventId(entry.sessionId, entry.entryId)).sort())) return latest;
          return entries.reduce((timestamp, entry) => Math.max(timestamp, Date.parse(entry.timestamp)), latest);
        }, 0);
        if (job.resume && Math.max(...job.provenance.map((entry) => Date.parse(entry.timestamp))) >= newestObservation) {
          const resume = job.resume;
          const path = `projects/${job.projectId}/resume.md`;
          const baselinePath = `resume/${job.projectId}.md`;
          const snapshot = await store.read("vault", path);
          const baseline = await store.read("state", baselinePath);
          const existing = parseMarkdown(snapshot.text ?? "").entries.find((entry) => entry.id === resume.id);
          if (existing?.kind === "resume" && existing.body === resume.body) {
            if (baseline.text !== resume.expected && baseline.text !== resume.body) throw new Error("Resume baseline conflict");
          } else {
            if (baseline.text !== resume.expected || (resume.attempted && !existing)) throw new Error("Resume conflict");
            const text = replaceResume(snapshot.text ?? "", resume.id, resume.expected, resume.body);
            resume.attempted = true;
            await saveJournal();
            await store.replace("vault", path, snapshot, text);
          }
          if (baseline.text !== resume.body) await store.replace("state", baselinePath, baseline, resume.body);
        }
        const latest = await openState(store);
        for (const id of [job.id, ...job.provenance.map((entry) => eventId(entry.sessionId, entry.entryId)), ...job.outputs.map((output) => output.id)]) {
          latest.state.receipts[id] = job.provenance;
        }
        await store.replace("state", "state.json", latest.snapshot, JSON.stringify(latest.state, null, 2) + "\n");
      }
      journal.pending = journal.pending.filter((pending) => pending.id !== job.id);
      clear(job.id);
      clear(stableId("summary", job.projectId));
      await saveJournal();
    };
    for (const job of [...journal.pending]) {
      if (blocked.has(job.projectId)) continue;
      try { await apply(job); }
      catch { blocked.add(job.projectId); await fail(job.id, "output-conflict"); }
    }
    const worker = await store.read("state", "worker/.keep");
    if (worker.text === null) await store.replace("state", "worker/.keep", worker, "");
    const summarize = options.summarize ?? createPiSummarizer({ cwd: join(config.stateDir, "worker") });
    const acceptedTasks = options.acceptedTasks ?? [];
    if (acceptedTasks.some((task) => !hash(task.id) || !hash(task.projectId) ||
      typeof task.text !== "string" || !task.text.trim())) throw new Error("Invalid accepted task context");
    const sources = new Map<string, SessionSource>();
    let paths: string[];
    try { paths = await sessionFiles(config.sessionsDir); }
    catch (error) { await fail(stableId("sessions-scan"), "source-unavailable", error); return readJournalStatus(config); }
    clear(stableId("sessions-scan"));
    for (const path of paths) {
      const id = stableId("source-path", path);
      try { sources.set(path, await readSession(path, { startedAt })); clear(id); }
      catch (error) { await fail(id, "source-unavailable", error); }
    }
    const state = (await openState(store)).state;
    const groups = new Map<string, { projectId: string; timestamp: string; evidence: SourceEvidence[]; provenance: Provenance[] }>();
    const eligible = new Map<string, SourceEvidence[]>();
    const grouped = new Set<string>();
    for (const source of sources.values()) {
      const sourceKey = sourceId(source.id);
      try {
        const events = options.excludedSessionIds?.includes(source.id) ? [] : extractEvidence(source, sources, startedAt, state.watermarks[sourceKey]);
        const fresh = events.filter((event) => !state.receipts[event.id]);
        eligible.set(source.path, fresh);
        if (!fresh.length) { clear(sourceKey); continue; }
        const project = await identifyProject(source.cwd, source.id);
        for (const event of fresh) {
          if (grouped.has(event.id)) continue;
          grouped.add(event.id);
          const key = `${project.id}:${localDay(event.timestamp)}:${Math.floor(Date.parse(event.timestamp) / 1_800_000)}`;
          let group = groups.get(key);
          if (!group) {
            group = { projectId: project.id, timestamp: event.timestamp, evidence: [], provenance: [] };
            groups.set(key, group);
          }
          group.evidence.push(event);
          group.provenance.push({ projectId: project.id, sessionId: event.sessionId, entryId: event.entryId, cwd: project.cwd, branch: event.branch, timestamp: event.timestamp });
        }
        clear(sourceKey);
      } catch (error) {
        eligible.delete(source.path);
        await fail(sourceKey, "source-unavailable", error);
      }
    }
    for (const group of [...groups.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
      if (blocked.has(group.projectId)) continue;
      const tasks = selectTaskContext(acceptedTasks, group.projectId, options.focusIds).tasks;
      const sorted = group.evidence.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
      let index = 0;
      while (index < sorted.length && !blocked.has(group.projectId)) {
        const input: SummaryInput = { projectId: group.projectId, acceptedTasks: tasks, evidence: [] };
        for (const event of sorted.slice(index)) {
          if (input.evidence.length >= 32) break;
          input.evidence.push(event);
          if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES) { input.evidence.pop(); break; }
          index++;
        }
        if (!input.evidence.length) {
          await fail(stableId("summary", group.projectId), "summary-failed");
          blocked.add(group.projectId);
          break;
        }
        const id = stableId("journal-job", group.projectId, ...input.evidence.map((event) => event.id).sort());
        let job: Job;
        try {
          const summary = validateSummary(await summarize(input), input);
          const ids = new Set(input.evidence.map((event) => event.id));
          job = await makeJob(store, input, summary, group.provenance.filter((entry) => ids.has(eventId(entry.sessionId, entry.entryId))));
          journal.pending.push(job);
          await saveJournal();
        } catch (error) { blocked.add(group.projectId); await fail(stableId("summary", group.projectId), "summary-failed", error); break; }
        clear(stableId("summary", group.projectId));
        try { await apply(job); }
        catch { blocked.add(group.projectId); await fail(id, "output-conflict"); }
      }
    }
    const latest = await openState(store);
    for (const source of sources.values()) {
      const events = eligible.get(source.path);
      if (events && events.every((event) => latest.state.receipts[event.id])) {
        latest.state.watermarks[sourceId(source.id)] = source.watermark;
      }
    }
    await store.replace("state", "state.json", latest.snapshot, JSON.stringify(latest.state, null, 2) + "\n");
    await saveJournal();
    return readJournalStatus(config);
  }, { timeoutMs: 120_000 });
}
