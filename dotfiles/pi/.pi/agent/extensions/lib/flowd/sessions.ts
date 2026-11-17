import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { hasCode, record } from "./config.ts";
import { eventId, type Watermark } from "./state.ts";

export interface SessionRecord {
  value: Record<string, unknown>;
  end: number;
}

export interface SessionSource {
  path: string;
  id: string;
  cwd: string;
  parent: string | null;
  records: SessionRecord[];
  byteLength: number;
  watermark: Watermark;
  prefixHashes: Map<number, string>;
  excluded: boolean;
}

export interface SourceEvidence {
  id: string;
  sessionId: string;
  entryId: string;
  timestamp: string;
  branch: string | null;
  role: string;
  text: string;
  source: string;
}

export async function sessionFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(path: string): Promise<void> {
    const entries = await readdir(path, { withFileTypes: true }).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    });
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(child);
    }
  }
  await visit(root);
  return files.sort();
}

export function watermark(bytes: Buffer, offset: number): Watermark {
  return { offset, prefixHash: createHash("sha256").update(bytes.subarray(0, offset)).digest("hex") };
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

export async function readSession(path: string, options: { startedAt?: string } = {}): Promise<SessionSource> {
  const file = await open(path, "r");
  const records: SessionRecord[] = [];
  const hash = createHash("sha256");
  const prefixHashes = new Map([[0, hash.copy().digest("hex")]]);
  let header: Record<string, unknown> | undefined;
  let byteLength = 0;
  let excluded = false;
  try {
    const before = await file.stat();
    let offset = 0;
    let parts: Buffer[] = [];
    let length = 0;
    while (offset < before.size) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, before.size - offset));
      const read = await file.read(chunk, 0, chunk.length, offset);
      if (!read.bytesRead) break;
      let start = 0;
      while (start < read.bytesRead) {
        const newline = chunk.indexOf(10, start);
        const end = newline >= 0 && newline < read.bytesRead ? newline : read.bytesRead;
        length += end - start;
        // ponytail: 32 MiB JSONL records; stream JSON tokens if larger tool attachments are needed
        if (length > 32 * 1024 * 1024) throw new Error("Session record exceeds bounded scan size");
        parts.push(chunk.subarray(start, end));
        if (end === read.bytesRead) break;
        const value: unknown = JSON.parse(Buffer.concat(parts, length).toString("utf8"));
        if (!record(value)) throw new Error("Invalid session record");
        for (const part of parts) hash.update(part);
        hash.update(chunk.subarray(end, end + 1));
        byteLength = offset + end + 1;
        prefixHashes.set(byteLength, hash.copy().digest("hex"));
        if (!header) header = value;
        else {
          if (typeof value.id !== "string" || !value.id || !timestamp(value.timestamp) ||
            !(value.parentId === null || typeof value.parentId === "string")) {
            throw new Error("Invalid session entry");
          }
          const retained: Record<string, unknown> = {
            type: value.type, id: value.id, parentId: value.parentId, timestamp: value.timestamp,
          };
          if (value.type === "custom" && value.customType === "pi-flowd-session" && record(value.data)) {
            retained.customType = value.customType;
            retained.data = { branch: value.data.branch, child: value.data.child, generated: value.data.generated, job: value.data.job };
            if (value.data.child === true || value.data.generated === true || value.data.job === true) excluded = true;
          }
          if (value.type === "message" && (!options.startedAt || Date.parse(value.timestamp) >= Date.parse(options.startedAt)) &&
            record(value.message) && ["user", "assistant", "toolResult"].includes(String(value.message.role))) {
            const text = Buffer.from(messageText(value.message).slice(0, 4001), "utf16le").toString("utf16le");
            retained.message = { role: value.message.role, content: [{ type: "text", text }] };
          }
          records.push({ value: retained, end: byteLength });
        }
        parts = [];
        length = 0;
        start = end + 1;
      }
      offset += read.bytesRead;
    }
    const after = await file.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("Session changed during snapshot read");
    }
  } finally {
    await file.close();
  }
  if (!header || header.type !== "session" || header.version !== 3 || typeof header.id !== "string" || !header.id ||
    typeof header.cwd !== "string" || !isAbsolute(header.cwd) || !timestamp(header.timestamp) ||
    !(header.parentSession === undefined || (typeof header.parentSession === "string" && isAbsolute(header.parentSession)))) {
    throw new Error("Invalid v3 session header");
  }
  return {
    path: resolve(path), id: header.id, cwd: header.cwd,
    parent: typeof header.parentSession === "string" ? resolve(header.parentSession) : null,
    records, byteLength, watermark: { offset: byteLength, prefixHash: hash.digest("hex") }, prefixHashes, excluded,
  };
}

export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w_]{12,}|AKIA[A-Z0-9]{16})\b/g, "[redacted]")
    .replace(/\b(?:bearer\s+)[\w.+/=-]+/gi, "[redacted]")
    .replace(/\b(?:password|passwd|secret|token|api[_-]?key|authorization)\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "[redacted]")
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@[^\s]+/gi, "[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[redacted]");
}

function messageText(message: Record<string, unknown>): string {
  const content = message.content;
  let text = "";
  if (typeof content === "string" && message.role === "user") text = content;
  else if (Array.isArray(content)) {
    text = content.filter(record).map((block) => {
      if (block.type === "text" && typeof block.text === "string") return block.text;
      if (message.role === "assistant" && block.type === "toolCall" && typeof block.name === "string") return `Tool call: ${block.name}`;
      return "";
    }).filter(Boolean).join("\n");
  }
  return redact(text).trim();
}

export function extractEvidence(
  source: SessionSource,
  sources: Map<string, SessionSource>,
  startedAt: string,
  mark?: Watermark,
): SourceEvidence[] {
  if (source.excluded) return [];
  const offset = mark && source.prefixHashes.get(mark.offset) === mark.prefixHash
    ? mark.offset : 0;
  function inherited(current: SessionSource, id: string, seen = new Set<string>()): boolean {
    if (!current.parent) return false;
    if (seen.has(current.path)) throw new Error("Session lineage cycle");
    seen.add(current.path);
    const parent = sources.get(current.parent);
    if (!parent) throw new Error("Session lineage unavailable");
    if (parent.records.some(({ value }) => value.id === id)) return true;
    return inherited(parent, id, seen);
  }
  let branch: string | null = null;
  const result: SourceEvidence[] = [];
  for (const { value, end } of source.records) {
    if (value.type === "custom" && value.customType === "pi-flowd-session" && record(value.data)) {
      branch = typeof value.data.branch === "string" ? value.data.branch : null;
    }
    if (end <= offset || value.type !== "message" || typeof value.id !== "string" ||
      typeof value.timestamp !== "string" || Date.parse(value.timestamp) < Date.parse(startedAt)) continue;
    if (inherited(source, value.id)) continue;
    const message = value.message;
    if (!record(message) || !["user", "assistant", "toolResult"].includes(String(message.role))) continue;
    let text = messageText(message);
    if (!text) continue;
    if (text.length > 4000) text = text.slice(0, 4000) + "\n[excerpt limited]";
    result.push({
      id: eventId(source.id, value.id), sessionId: source.id, entryId: value.id, timestamp: value.timestamp,
      branch, role: String(message.role), text, source: source.path,
    });
  }
  return result;
}
