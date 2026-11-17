import { basename, dirname } from "node:path";
import type { FlowdConfig } from "./config.ts";
import { identifyProject, stableId, type ProjectIdentity } from "./identity.ts";
import { parseMarkdown } from "./markdown.ts";
import { eventId, parseState, sourceId, type Provenance } from "./state.ts";
import { PrivateStore } from "./storage.ts";

export interface ProjectView {
  id: string;
  label: string;
  cwd: string | null;
  observedAt: string | null;
  resume: string | null;
  sources: (Provenance & { id: string; sourceId: string })[];
}

export async function readProjectViews(config: FlowdConfig, ids: string[], current: ProjectIdentity | null): Promise<ProjectView[]> {
  const store = new PrivateStore(config);
  const saved = await store.read("state", "state.json");
  const receipts: Record<string, Provenance[]> = saved.text === null ? {} : parseState(JSON.parse(saved.text)).receipts;
  const grouped = new Map<string, Map<string, Provenance>>();
  const latest = new Map<string, string>();
  for (const [id, entries] of Object.entries(receipts)) {
    for (const entry of entries) {
      let project = grouped.get(entry.projectId);
      if (!project) { project = new Map(); grouped.set(entry.projectId, project); }
      project.set(eventId(entry.sessionId, entry.entryId), entry);
    }
    if (id === stableId("timeline", ...entries.map((entry) => eventId(entry.sessionId, entry.entryId)).sort())) {
      for (const entry of entries) {
        if (Date.parse(entry.timestamp) > Date.parse(latest.get(entry.projectId) ?? "1970-01-01")) latest.set(entry.projectId, entry.timestamp);
      }
    }
  }
  const projects: ProjectView[] = [];
  for (const id of [...new Set([...ids, ...grouped.keys(), ...(current ? [current.id] : [])])].sort()) {
    const sources = [...(grouped.get(id)?.values() ?? [])].sort((a, b) =>
      Date.parse(b.timestamp) - Date.parse(a.timestamp) || eventId(a.sessionId, a.entryId).localeCompare(eventId(b.sessionId, b.entryId)));
    const cwd = current?.id === id ? current.cwd : sources[0]?.cwd ?? null;
    let identity = current?.id === id ? current : null;
    if (!identity && cwd) {
      try { const found = await identifyProject(cwd, "flowd-view"); if (found.id === id) identity = found; } catch {}
    }
    const label = identity ? basename(identity.kind === "git" ? dirname(identity.canonicalDir) : identity.canonicalDir)
      : cwd ? basename(cwd) : `Unknown project ${id.slice(0, 12)}`;
    const snapshot = await store.read("vault", `projects/${id}/resume.md`);
    const resume = parseMarkdown(snapshot.text ?? "").entries.find((entry) => entry.kind === "resume")?.body ?? null;
    projects.push({ id, label, cwd, resume, observedAt: latest.get(id) ?? null,
      sources: sources.map((entry) => ({ ...entry, id: eventId(entry.sessionId, entry.entryId), sourceId: sourceId(entry.sessionId) })) });
  }
  return projects;
}
