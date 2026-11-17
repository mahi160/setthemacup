import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { identifyProject, stableId } from "./identity.ts";

function git(cwd: string, args: string[]): Promise<void> {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  return new Promise((resolve, reject) => {
    execFile("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

test("groups linked worktrees and nested cwd while retaining branch and session provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-flowd-git-"));
  try {
    const repo = join(root, "repo");
    await mkdir(repo);
    await git(repo, ["init", "--initial-branch=main"]);
    const unborn = await identifyProject(repo, "unborn");
    assert.equal(unborn.branch, "main");
    await git(repo, ["commit", "--allow-empty", "-m", "fixture"]);
    const worktree = join(root, "linked");
    await git(repo, ["worktree", "add", "-b", "topic", worktree]);
    await mkdir(join(worktree, "nested"));
    const main = await identifyProject(repo, "main-session");
    const linked = await identifyProject(join(worktree, "nested"), "linked-session");
    assert.equal(main.id, linked.id);
    assert.equal(main.canonicalDir, await realpath(join(repo, ".git")));
    assert.equal(main.branch, "main");
    assert.equal(linked.branch, "topic");
    assert.equal(linked.sessionId, "linked-session");
    assert.equal(linked.cwd, await realpath(join(worktree, "nested")));
    const detached = join(root, "detached");
    await git(repo, ["worktree", "add", "--detach", detached]);
    assert.deepEqual(await identifyProject(detached, "detached-session"), {
      ...main, cwd: await realpath(detached), branch: null, sessionId: "detached-session",
    });
    await symlink(worktree, join(root, "alias"));
    assert.equal((await identifyProject(join(root, "alias"), "alias-session")).id, main.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses separate canonical directory identities for non-Git projects", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-flowd-directory-"));
  try {
    const one = join(root, "one");
    const two = join(root, "two");
    await mkdir(one);
    await mkdir(two);
    await symlink(one, join(root, "alias"));
    const first = await identifyProject(one, "s1");
    assert.equal(first.kind, "directory");
    assert.equal(first.branch, null);
    assert.equal(first.id, stableId("directory", await realpath(one)));
    assert.notEqual(first.id, (await identifyProject(two, "s2")).id);
    assert.equal(first.id, (await identifyProject(join(root, "alias"), "s3")).id);
    await assert.rejects(identifyProject(join(root, "missing"), "s4"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
