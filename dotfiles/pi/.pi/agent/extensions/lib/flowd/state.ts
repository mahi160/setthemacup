import { record } from "./config.ts";
import { stableId } from "./identity.ts";
import { ConflictError, type PrivateStore, type Snapshot } from "./storage.ts";

export interface Watermark {
  offset: number;
  prefixHash: string;
}

export interface Provenance {
  projectId: string;
  sessionId: string;
  entryId: string;
  cwd: string;
  branch: string | null;
  timestamp: string;
}

export interface PrivateState {
  version: 1;
  startedAt: string;
  watermarks: Record<string, Watermark>;
  receipts: Record<string, Provenance[]>;
}

export const sourceId = (sessionId: string): string => stableId("pi-session", sessionId);
export const eventId = (sessionId: string, entryId: string): string => stableId("pi-entry", sessionId, entryId);

function hash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function provenance(value: unknown): Provenance {
  if (!record(value) || !hash(value.projectId) || typeof value.sessionId !== "string" || !value.sessionId ||
    typeof value.entryId !== "string" || !value.entryId || typeof value.cwd !== "string" ||
    !(value.branch === null || typeof value.branch === "string") || !timestamp(value.timestamp)) {
    throw new Error("Invalid pi-flowd provenance");
  }
  return {
    projectId: value.projectId, sessionId: value.sessionId, entryId: value.entryId,
    cwd: value.cwd, branch: value.branch, timestamp: value.timestamp,
  };
}

export function parseState(value: unknown): PrivateState {
  if (!record(value) || value.version !== 1 || !timestamp(value.startedAt) || !record(value.watermarks) || !record(value.receipts)) {
    throw new Error("Invalid pi-flowd state");
  }
  const watermarks: Record<string, Watermark> = {};
  for (const [id, mark] of Object.entries(value.watermarks)) {
    if (!hash(id) || !record(mark) || typeof mark.offset !== "number" || !Number.isSafeInteger(mark.offset) ||
      mark.offset < 0 || !hash(mark.prefixHash)) throw new Error("Invalid pi-flowd watermark");
    watermarks[id] = { offset: mark.offset, prefixHash: mark.prefixHash };
  }
  const receipts: Record<string, Provenance[]> = {};
  for (const [id, sources] of Object.entries(value.receipts)) {
    if (!hash(id) || !Array.isArray(sources) || !sources.length) throw new Error("Invalid pi-flowd receipt");
    receipts[id] = sources.map(provenance);
  }
  return { version: 1, startedAt: value.startedAt, watermarks, receipts };
}

export async function openState(
  store: PrivateStore,
  now = new Date(),
): Promise<{ state: PrivateState; snapshot: Snapshot }> {
  let snapshot = await store.read("state", "state.json");
  if (snapshot.text === null) {
    const state: PrivateState = { version: 1, startedAt: now.toISOString(), watermarks: {}, receipts: {} };
    try {
      snapshot = await store.replace("state", "state.json", snapshot, JSON.stringify(state, null, 2) + "\n");
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      snapshot = await store.read("state", "state.json");
    }
  }
  if (snapshot.text === null) throw new ConflictError("pi-flowd state disappeared during initialization");
  const value: unknown = JSON.parse(snapshot.text);
  return { state: parseState(value), snapshot };
}
