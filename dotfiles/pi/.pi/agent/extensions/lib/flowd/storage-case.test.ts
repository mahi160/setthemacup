import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hasCode, parseConfig } from "./config.ts";
import { stableId } from "./identity.ts";
import { appendEntry } from "./markdown.ts";
import { ConflictError, PrivateStore } from "./storage.ts";

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-storage-case-")));
  const config = await parseConfig({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), publishedJournalDir: join(root, "published") }, {}, root);
  return { root, config, store: new PrivateStore(config) };
}

test("case aliases read, append and write without bypassing snapshot conflicts or creating parallel directories", async (t) => {
  const { root, config, store } = await fixture();
  try {
    const projects = join(config.vaultDir, "Projects");
    await mkdir(projects, { recursive: true });
    const alias = await realpath(join(config.vaultDir, "projects")).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
      return null;
    });
    if (alias === null) {
      t.skip("Temporary filesystem is case-sensitive and does not support directory case aliases");
      return;
    }
    assert.equal(alias, projects);
    const id = stableId("project", "example");
    await mkdir(join(projects, id));
    const path = join(projects, id, "tasks.md");
    const name = `projects/${id}/tasks.md`;
    await writeFile(path, "# Backlog\n");
    assert.deepEqual(await store.read("vault", "projects/.keep"), { text: null, revision: "missing" });
    const observed = await store.read("vault", name);
    assert.ok(observed.text !== null);
    assert.equal(observed.text, "# Backlog\n");
    const appended = appendEntry(observed.text, "task", stableId("task", "one"), "- [ ] Confirmed task");
    const saved = await store.replace("vault", name, observed, appended);
    assert.equal(saved.text, appended);
    assert.equal(await readFile(path, "utf8"), appended);
    const edited = appended + "\nUser edit\n";
    await writeFile(path, edited);
    await assert.rejects(store.replace("vault", name, saved, "Overwrite"), ConflictError);
    assert.equal((await store.read("vault", name)).text, edited);
    const newName = `projects/${id}/notes/new.md`;
    await store.replace("vault", newName, await store.read("vault", newName), "New note\n");
    assert.equal(await readFile(join(projects, id, "notes/new.md"), "utf8"), "New note\n");
    assert.deepEqual(await readdir(config.vaultDir), ["Projects"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects actual descendant symlinks, lexical escapes and non-directory parents", async () => {
  const { root, config, store } = await fixture();
  try {
    const inside = join(config.vaultDir, "projects");
    const outside = join(root, "outside");
    for (const path of [inside, outside, config.publishedJournalDir]) await mkdir(path, { recursive: true });
    await writeFile(join(inside, "existing.md"), "Private\n");
    await symlink(inside, join(config.vaultDir, "inside-alias"));
    await symlink(outside, join(config.vaultDir, "outside-alias"));
    await symlink(config.publishedJournalDir, join(config.vaultDir, "publication-alias"));
    await symlink(join(inside, "existing.md"), join(inside, "file-alias.md"));
    await symlink(join(inside, "missing"), join(config.vaultDir, "dangling-alias"));
    const missing = { text: null, revision: "missing" };
    for (const name of [
      "inside-alias/new.md", "outside-alias/new.md", "publication-alias/new.md",
      "projects/file-alias.md", "dangling-alias/new.md", "../outside/new.md",
      "projects/../../published/new.md", "", ".", "projects/..", join(inside, "existing.md"),
    ]) {
      await assert.rejects(store.read("vault", name), /escapes its root or uses a symlink/);
      await assert.rejects(store.replace("vault", name, missing, "Overwrite"), /escapes its root or uses a symlink/);
    }
    await assert.rejects(store.read("vault", "projects/existing.md/child.md"), /parent must be a directory/);
    await assert.rejects(store.replace("vault", "projects/existing.md/child.md", missing, "Overwrite"), /parent must be a directory/);
    await store.replace("vault", "projects/../valid.md", missing, "Valid\n");
    assert.equal((await store.read("vault", "valid.md")).text, "Valid\n");
    assert.equal(await readFile(join(inside, "existing.md"), "utf8"), "Private\n");
    assert.deepEqual(await readdir(outside), []);
    assert.deepEqual(await readdir(config.publishedJournalDir), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
