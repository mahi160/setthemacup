import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Logger } from './lib/log.ts';
import { Shell } from './lib/sh.ts';
import { update } from './pull.ts';

const sh = new Shell({ write: () => {} } as unknown as Logger, false);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
const commit = (repo: string, file: string, body: string) => {
  writeFileSync(join(repo, file), body);
  git(repo, 'add', file);
  git(repo, 'commit', '-qm', file);
};

/** Two clones of one origin: `here` runs the update, `there` is the other machine */
function machines(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'pull-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(root, 'clone', '-q', 'origin.git', 'there');
  const there = join(root, 'there');
  git(there, 'switch', '-qc', 'main');
  commit(there, 'a', '1\n');
  commit(there, 'b', '1\n');
  git(there, 'push', '-qu', 'origin', 'main');
  git(root, 'clone', '-q', 'origin.git', 'here');
  return { here: join(root, 'here'), there };
}

const push = (there: string, file: string, body: string) => {
  commit(there, file, body);
  git(there, 'push', '-q');
};
const read = (repo: string, file: string) => readFileSync(join(repo, file), 'utf8');

test('pull fast-forwards and keeps unrelated local edits', async (t) => {
  const { here, there } = machines(t);
  push(there, 'a', '2\n');
  writeFileSync(join(here, 'b'), 'local\n');
  const notes = await update(sh, here);
  assert.equal(read(here, 'a'), '2\n');
  assert.equal(read(here, 'b'), 'local\n');
  assert.match(notes!.join(), /^1 uncommitted change/);
});

test('pull leaves a locally edited file alone when the update touches it', async (t) => {
  const { here, there } = machines(t);
  push(there, 'a', '2\n');
  writeFileSync(join(here, 'a'), 'local\n');
  const notes = await update(sh, here);
  assert.equal(read(here, 'a'), 'local\n');
  assert.match(notes!.join(), /blocked by local edits/);
});

test('pull never merges diverged histories', async (t) => {
  const { here, there } = machines(t);
  push(there, 'a', '2\n');
  commit(here, 'b', 'local\n');
  const head = git(here, 'rev-parse', 'HEAD');
  const notes = await update(sh, here);
  assert.equal(git(here, 'rev-parse', 'HEAD'), head);
  assert.match(notes!.join(), /both have new commits/);
});

test('pull reports unpushed commits, other branches and an unreachable origin', async (t) => {
  const { here } = machines(t);
  assert.deepEqual(await update(sh, here), []);
  commit(here, 'b', 'local\n');
  assert.match((await update(sh, here))!.join(), /1 commit\(s\) not pushed/);
  git(here, 'remote', 'set-url', 'origin', join(here, 'nowhere'));
  assert.equal(await update(sh, here), undefined);
  git(here, 'switch', '-qc', 'side');
  assert.match((await update(sh, here))!.join(), /on side, not main/);
});
