import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "./config.ts";
import { stableId } from "./identity.ts";
import { appendEntry, parseMarkdown } from "./markdown.ts";
import { eventId, openState, parseState, sourceId } from "./state.ts";
import { ConflictError, PrivateStore, withLock } from "./storage.ts";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-storage-")));
  const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), publishedJournalDir: join(root, "published") }, {}, root);
  return { root, config, store: new PrivateStore(config) };
}

function child(code: string, args: string[] = []): Promise<{ code: number | string; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "--eval", code, ...args], { timeout: 10_000 }, (error, stdout) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error?.code ?? 0, stdout: stdout.trim() });
    });
  });
}

const storageUrl = new URL("./storage.ts", import.meta.url).href;

test("roundtrips private Markdown and rejects external text or inode changes", async () => {
  const { root, config, store } = await fixture();
  try {
    const name = "projects/example/tasks.md";
    const id = stableId("task", "one");
    const initial = appendEntry("# Backlog\n", "task", id, "- [ ] Confirmed task");
    const saved = await store.replace("vault", name, await store.read("vault", name), initial);
    const path = join(config.vaultDir, name);
    assert.equal((await stat(path)).mode & 0o777, 0o600 & ~process.umask());
    const edited = initial.replace("[ ] Confirmed task", "[x] User-edited task") + "\nPersonal notes\n";
    await writeFile(path, edited);
    await assert.rejects(store.replace("vault", name, saved, "Overwrite"), ConflictError);
    assert.equal(await readFile(path, "utf8"), edited);
    const observed = await store.read("vault", name);
    assert.ok(observed.text !== null);
    assert.equal(parseMarkdown(observed.text).entries[0].checkbox?.checked, true);
    const appended = appendEntry(observed.text, "task", stableId("task", "two"), "- [ ] Another confirmed task");
    await store.replace("vault", name, observed, appended);
    assert.ok((await readFile(path, "utf8")).startsWith(edited));
    const beforeRename = await store.read("vault", name);
    await writeFile(path + ".editor", appended);
    await rename(path + ".editor", path);
    await assert.rejects(store.replace("vault", name, beforeRename, "Overwrite identical replacement"), ConflictError);
    assert.equal((await stat(config.stateDir)).mode & 0o777, 0o700 & ~process.umask());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("independent processes cannot both commit the same observed revision", async () => {
  const { root, config, store } = await fixture();
  try {
    const expected = await store.read("vault", "daily/day.md");
    const code = `
      import { PrivateStore, ConflictError } from ${JSON.stringify(storageUrl)};
      const store = new PrivateStore(JSON.parse(process.argv[1]));
      try {
        await store.replace("vault", "daily/day.md", JSON.parse(process.argv[2]), process.argv[3]);
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        process.exitCode = 23;
      }
    `;
    const results = await Promise.all([
      child(code, [JSON.stringify(config), JSON.stringify(expected), "first"]),
      child(code, [JSON.stringify(config), JSON.stringify(expected), "second"]),
    ]);
    assert.deepEqual(results.map((result) => result.code).sort(), [0, 23]);
    const final = await store.read("vault", "daily/day.md");
    assert.ok(final.text !== null);
    assert.ok(["first", "second"].includes(final.text));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cross-process locks serialize critical sections and recover dead owners, never live ones", async () => {
  const { root, config } = await fixture();
  try {
    await withLock(config.stateDir, async () => {
      await assert.rejects(withLock(config.stateDir, async () => {}, { timeoutMs: 30, staleMs: 0 }), /timed out/);
    });
    const exited = await child("process.stdout.write(String(process.pid))");
    assert.equal(exited.code, 0);
    await writeFile(join(config.stateDir, "writer.lock"), JSON.stringify({ pid: Number(exited.stdout), token: "abandoned" }));
    const code = `
      import { withLock } from ${JSON.stringify(storageUrl)};
      import { mkdir, rm } from "node:fs/promises";
      import { setTimeout } from "node:timers/promises";
      await withLock(process.argv[1], async () => {
        await mkdir(process.argv[2]);
        await setTimeout(40);
        await rm(process.argv[2], { recursive: true });
      }, { staleMs: 0 });
    `;
    const results = await Promise.all([
      child(code, [config.stateDir, join(root, "critical")]),
      child(code, [config.stateDir, join(root, "critical")]),
    ]);
    assert.deepEqual(results.map((result) => result.code), [0, 0]);
    await assert.rejects(readFile(join(config.stateDir, "writer.lock")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects escaping, symlinked, hardlinked and changed-root destinations", async () => {
  const { root, config, store } = await fixture();
  try {
    await mkdir(config.vaultDir);
    await mkdir(config.publishedJournalDir);
    await symlink(config.publishedJournalDir, join(config.vaultDir, "alias"));
    const missing = { text: null, revision: "missing" };
    await assert.rejects(store.replace("vault", "alias/new.md", missing, "private"));
    await assert.rejects(store.replace("vault", "../published/new.md", missing, "private"));
    await assert.rejects(store.read("vault", config.publishedJournalDir));
    const publicFile = join(config.publishedJournalDir, "public.md");
    await writeFile(publicFile, "published");
    await link(publicFile, join(config.vaultDir, "hardlink.md"));
    await assert.rejects(store.read("vault", "hardlink.md"));
    await rename(config.vaultDir, config.vaultDir + "-old");
    await symlink(config.publishedJournalDir, config.vaultDir);
    await assert.rejects(store.replace("vault", "new.md", missing, "private"));
    assert.equal(await readFile(publicFile, "utf8"), "published");
    await assert.rejects(readFile(join(config.publishedJournalDir, "new.md")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persists first-use start once and roundtrips source watermarks and provenance without transcript content", async () => {
  const { root, store } = await fixture();
  try {
    const start = new Date("2030-03-12T09:00:00.000Z");
    const first = await openState(store, start);
    assert.equal(first.state.startedAt, start.toISOString());
    assert.deepEqual(first.state.watermarks, {});
    assert.equal((await openState(store, new Date("2031-01-01T00:00:00Z"))).state.startedAt, first.state.startedAt);
    const source = sourceId("session");
    assert.equal(source, sourceId("session"));
    assert.notEqual(eventId("session", "entry"), eventId("other-session", "entry"));
    first.state.watermarks[source] = { offset: 42, prefixHash: "a".repeat(64) };
    first.state.receipts[eventId("session", "entry")] = [{
      projectId: stableId("project"), sessionId: "session", entryId: "entry", cwd: root,
      branch: "topic", timestamp: start.toISOString(),
    }];
    await store.replace("state", "state.json", first.snapshot, JSON.stringify(first.state));
    assert.deepEqual((await openState(store)).state, first.state);
    assert.throws(() => parseState({ ...first.state, watermarks: { [source]: { offset: -1, prefixHash: "a".repeat(64) } } }));
    assert.throws(() => parseState({ ...first.state, receipts: { [source]: [{ projectId: "bad" }] } }));
    const results = await Promise.all([openState(store), openState(store)]);
    assert.equal(results[0].state.startedAt, results[1].state.startedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
