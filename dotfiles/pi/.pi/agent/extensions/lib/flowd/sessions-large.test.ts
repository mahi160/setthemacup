import assert from "node:assert/strict";
import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extractEvidence, readSession, watermark } from "./sessions.ts";

const startedAt = "2030-03-12T09:00:00.000Z";
const oldStamp = "2030-03-12T08:00:00.000Z";
const stamp = "2030-03-12T09:05:00.000Z";
const header = (cwd: string, id = "one", parentSession?: string) => ({ type: "session", version: 3, id, cwd, timestamp: oldStamp, parentSession });
const message = (id: string, text: string, timestamp = stamp) => ({
  type: "message", id, parentId: null, timestamp,
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const line = (value: unknown) => JSON.stringify(value) + "\n";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-sessions-large-")));
  return { root, path: join(root, "one.jsonl") };
}

test("streams files above 64 MiB without retaining historical payloads and accepts appended evidence", async () => {
  const f = await fixture();
  try {
    const head = line(header(f.root));
    const historical = line(message("old", "x".repeat(1024 * 1024), oldStamp));
    await writeFile(f.path, head);
    for (let i = 0; i < 65; i++) await appendFile(f.path, historical);
    const source = await readSession(f.path, { startedAt });
    assert.ok(source.byteLength > 64 * 1024 * 1024);
    assert.equal(source.records.length, 65);
    assert.ok(source.records.every(({ value }) => value.id === "old" && value.message === undefined));
    assert.deepEqual(extractEvidence(source, new Map(), startedAt), []);
    assert.equal(source.prefixHashes.size, 67);
    assert.equal(source.prefixHashes.get(0), watermark(Buffer.alloc(0), 0).prefixHash);
    assert.equal(source.prefixHashes.get(Buffer.byteLength(head)), watermark(Buffer.from(head), Buffer.byteLength(head)).prefixHash);
    await appendFile(f.path, line(message("new", "Implemented the bounded source reader")));
    const appended = await readSession(f.path, { startedAt });
    assert.deepEqual(extractEvidence(appended, new Map(), startedAt, source.watermark).map((event) => event.entryId), ["new"]);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("retains bounded evidence from records above 4 MiB without thinking, images or tool arguments", async () => {
  const f = await fixture();
  try {
    const value = message("large", "é".repeat(3 * 1024 * 1024));
    await writeFile(f.path, line(header(f.root)) + line(value) + line({
      type: "message", id: "tools", parentId: "large", timestamp: stamp,
      message: { role: "assistant", content: [
        { type: "thinking", thinking: "PRIVATE_THINKING" },
        { type: "image", data: "PRIVATE_IMAGE" },
        { type: "toolCall", name: "read", arguments: { path: "PRIVATE_ARGUMENTS" } },
      ] },
    }));
    const source = await readSession(f.path);
    const events = extractEvidence(source, new Map(), startedAt);
    assert.deepEqual(events.map((event) => event.entryId), ["large", "tools"]);
    assert.equal(events[0].text, "é".repeat(4000) + "\n[excerpt limited]");
    assert.equal(events[1].text, "Tool call: read");
    assert.ok(JSON.stringify(source.records).length < 5000);
    assert.doesNotMatch(JSON.stringify(source.records), /PRIVATE_THINKING|PRIVATE_IMAGE|PRIVATE_ARGUMENTS/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("historical large records keep lineage IDs and metadata but not transcript payloads", async () => {
  const f = await fixture();
  try {
    const parentPath = join(f.root, "parent.jsonl");
    await writeFile(parentPath, line(header(f.root, "parent")) + line(message("inherited", "x".repeat(5 * 1024 * 1024), oldStamp)));
    await writeFile(f.path, line(header(f.root, "fork", parentPath)) + line({
      type: "custom", id: "meta", parentId: null, timestamp: oldStamp,
      customType: "pi-flowd-session", data: { branch: "historical", child: false },
    }) + line(message("inherited", "Copied history")) + line({
      type: "message", id: "system", parentId: "inherited", timestamp: stamp,
      message: { role: "system", content: "PRIVATE_SYSTEM" },
    }) + line({ type: "compaction", id: "compact", parentId: "system", timestamp: stamp, summary: "PRIVATE_COMPACTION" }) + line(message("fresh", "Implemented a fresh result")));
    const parent = await readSession(parentPath, { startedAt });
    const source = await readSession(f.path, { startedAt });
    assert.deepEqual(parent.records[0].value, { type: "message", id: "inherited", parentId: null, timestamp: oldStamp });
    const events = extractEvidence(source, new Map([[parent.path, parent]]), startedAt);
    assert.deepEqual(events.map((event) => event.entryId), ["fresh"]);
    assert.equal(events[0].branch, "historical");
    assert.doesNotMatch(JSON.stringify(source.records), /PRIVATE_SYSTEM|PRIVATE_COMPACTION/);
    assert.throws(() => extractEvidence(source, new Map(), startedAt), /lineage unavailable/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("watermarks hash original complete bytes only and rewritten prefixes rescan", async () => {
  const f = await fixture();
  try {
    const complete = Buffer.from(line(header(f.root)) + line(message("first", "Observed é result")));
    const partial = JSON.stringify(message("second", "Implemented the next result"));
    await writeFile(f.path, complete);
    await appendFile(f.path, partial);
    const source = await readSession(f.path);
    assert.equal(source.byteLength, complete.length);
    assert.deepEqual(source.watermark, watermark(complete, complete.length));
    assert.equal(source.prefixHashes.get(complete.length), source.watermark.prefixHash);
    assert.deepEqual(extractEvidence(source, new Map(), startedAt, source.watermark), []);
    const interior = watermark(complete, complete.length - 1);
    assert.deepEqual(extractEvidence(source, new Map(), startedAt, interior).map((event) => event.entryId), ["first"]);
    await appendFile(f.path, "\n");
    const appended = await readSession(f.path);
    assert.deepEqual(extractEvidence(appended, new Map(), startedAt, source.watermark).map((event) => event.entryId), ["second"]);
    const rewritten = Buffer.from(complete.toString("utf8").replace("Observed", "Resolved"));
    assert.equal(rewritten.length, complete.length);
    await writeFile(f.path, rewritten);
    await appendFile(f.path, partial + "\n");
    const changed = await readSession(f.path);
    assert.deepEqual(extractEvidence(changed, new Map(), startedAt, source.watermark).map((event) => event.entryId), ["first", "second"]);
    assert.match(extractEvidence(changed, new Map(), startedAt, source.watermark)[0].text, /Resolved/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("records above 32 MiB fail explicitly for complete and incomplete UTF-8 records", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, line(header(f.root)) + '{"type":"message","id":"large","parentId":null,"timestamp":"' + stamp + '","message":{"role":"user","content":"');
    const chunk = "é".repeat(512 * 1024);
    for (let i = 0; i < 33; i++) await appendFile(f.path, chunk);
    await assert.rejects(readSession(f.path, { startedAt }), /Session record exceeds bounded scan size/);
    await appendFile(f.path, '"}}\n');
    await assert.rejects(readSession(f.path, { startedAt }), /Session record exceeds bounded scan size/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
