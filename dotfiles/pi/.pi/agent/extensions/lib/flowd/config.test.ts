import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalPath, loadConfig, parseConfig } from "./config.ts";

test("requires an explicit vault, validates JSON, expands home, and honors config/publication overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-flowd-config-"));
  try {
    const home = await realpath(root);
    for (const value of [null, [], {}, { vaultDir: 1 }, { vaultDir: "relative" }, { vaultDir: "~/vault", stateDir: null },
      { vaultDir: "~/vault", unexpected: true }]) {
      await assert.rejects(parseConfig(value, {}, home));
    }
    const path = join(root, "config.json");
    await writeFile(path, JSON.stringify({ vaultDir: "~/private-vault" }));
    const config = await loadConfig({ PI_FLOWD_CONFIG: path, PI_FLOWD_PUBLISH_DIR: "~/published" }, home);
    assert.deepEqual(config, {
      vaultDir: join(home, "private-vault"), stateDir: join(home, ".local/state/pi-flowd"),
      sessionsDir: join(home, ".pi/agent/sessions"), publishedJournalDir: join(home, "published"),
    });
    await writeFile(path, "{");
    await assert.rejects(loadConfig({ PI_FLOWD_CONFIG: path }, home), SyntaxError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects publication overlaps in either direction and state inside vault, not sibling prefixes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-flowd-boundary-"));
  try {
    const home = await realpath(root);
    const base = { vaultDir: join(home, "vault"), stateDir: join(home, "state"), publishedJournalDir: join(home, "published") };
    for (const overrides of [
      { vaultDir: base.publishedJournalDir }, { stateDir: base.publishedJournalDir },
      { vaultDir: join(base.publishedJournalDir, "private") }, { stateDir: join(base.publishedJournalDir, "state") },
      { vaultDir: home }, { stateDir: home }, { stateDir: join(base.vaultDir, "state") },
      { stateDir: base.vaultDir },
    ]) await assert.rejects(parseConfig({ ...base, ...overrides }, {}, home));
    await parseConfig({ ...base, vaultDir: base.publishedJournalDir + "-private" }, {}, home);
    await assert.rejects(parseConfig(base, { PI_FLOWD_PUBLISH_DIR: base.vaultDir }, home));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("canonicalizes symlink parents including missing leaves and symlink/.. semantics", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-flowd-symlink-"));
  try {
    const home = await realpath(root);
    await mkdir(join(home, "published"), { recursive: true });
    await symlink(join(home, "published"), join(home, "alias"));
    await assert.rejects(parseConfig({
      vaultDir: join(home, "alias/new-vault"), stateDir: join(home, "state"),
      publishedJournalDir: join(home, "published"),
    }, {}, home));
    await assert.rejects(parseConfig({
      vaultDir: join(home, "vault"), stateDir: join(home, "alias/state"),
      publishedJournalDir: join(home, "published"),
    }, {}, home));
    await mkdir(join(home, "other/deep"), { recursive: true });
    await symlink(join(home, "other/deep"), join(home, "deep-alias"));
    assert.equal(await canonicalPath(home + "/deep-alias/../new"), join(home, "other/new"));
    await symlink(join(home, "missing"), join(home, "dangling"));
    await assert.rejects(canonicalPath(join(home, "dangling/new")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
