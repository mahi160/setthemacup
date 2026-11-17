export type EntryKind = "timeline" | "resume" | "task" | "proposal" | "completion" | "focus";

export interface MarkdownEntry {
  kind: EntryKind;
  id: string;
  body: string;
  start: number;
  end: number;
  checkbox: { checked: boolean; text: string } | null;
}

export interface MarkdownDocument {
  text: string;
  entries: MarkdownEntry[];
}

function kind(value: string): value is EntryKind {
  return ["timeline", "resume", "task", "proposal", "completion", "focus"].includes(value);
}

export function parseMarkdown(text: string): MarkdownDocument {
  const entries: MarkdownEntry[] = [];
  const pattern = /^<!-- pi-flowd (\w+) ([a-f0-9]{64}) -->\r?\n([\s\S]*?)^<!-- \/pi-flowd -->[ \t]*(?:\r?\n|$)/gm;
  for (const match of text.matchAll(pattern)) {
    const [raw, type, id, body] = match;
    if (type === undefined || id === undefined || body === undefined || !kind(type) || entries.some((entry) => entry.id === id)) throw new Error("Invalid or duplicate pi-flowd entry");
    const task = /^- \[([ xX])\] ([^\r\n]+)/.exec(body);
    const checked = task?.[1];
    const taskText = task?.[2];
    const checkbox = checked !== undefined && taskText !== undefined ? { checked: checked.toLowerCase() === "x", text: taskText } : null;
    if (["task", "proposal", "completion", "focus"].includes(type) && !checkbox) {
      throw new Error("pi-flowd task entries require a Markdown checkbox");
    }
    entries.push({
      kind: type, id, body, start: match.index, end: match.index + raw.length,
      checkbox,
    });
  }
  const markers = text.match(/^<!-- (?:pi-flowd\b|\/pi-flowd\b).*$/gm) ?? [];
  if (markers.length !== entries.length * 2) throw new Error("Malformed pi-flowd markers");
  if (entries.filter((entry) => entry.kind === "focus").length > 3) throw new Error("Daily focus is limited to three items");
  return { text, entries };
}

function block(type: EntryKind, id: string, body: string): string {
  if (!/^[a-f0-9]{64}$/.test(id) || /^<!-- (?:pi-flowd\b|\/pi-flowd\b)/m.test(body)) {
    throw new Error("Invalid pi-flowd entry identifier or body");
  }
  return `<!-- pi-flowd ${type} ${id} -->\n${body}${body.endsWith("\n") ? "" : "\n"}<!-- /pi-flowd -->\n`;
}

export function appendEntry(text: string, type: EntryKind, id: string, body: string): string {
  const document = parseMarkdown(text);
  const existing = document.entries.find((entry) => entry.id === id);
  if (existing) {
    if (existing.kind !== type) throw new Error("pi-flowd identifier kind changed");
    return text;
  }
  const result = text + (text && !text.endsWith("\n") ? "\n" : "") + block(type, id, body);
  parseMarkdown(result);
  return result;
}

export function replaceResume(text: string, id: string, expectedBody: string | null, body: string): string {
  const entry = parseMarkdown(text).entries.find((item) => item.id === id);
  if (!entry) {
    if (expectedBody !== null) throw new Error("Resume block was removed; preserve the user edit");
    return appendEntry(text, "resume", id, body);
  }
  if (entry.kind !== "resume" || entry.body !== expectedBody) throw new Error("Resume block was edited; preserve the user edit");
  const result = text.slice(0, entry.start) + block("resume", id, body) + text.slice(entry.end);
  parseMarkdown(result);
  return result;
}
