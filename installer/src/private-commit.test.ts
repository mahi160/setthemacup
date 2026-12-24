import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Logger } from './lib/log.ts';
import { Shell } from './lib/sh.ts';
import { commitPrivate } from './lib/sync.ts';

test('private commit: works without a git identity and writes no git config', async () => {
  const home = mkdtempSync(join(tmpdir(), 'commit-'));
  // No global or system identity, none guessed from the host name, and a fake gh
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tuseConfigOnly = true\n');
  writeFileSync(join(home, 'gh'), '#!/bin/sh\necho octocat\n');
  chmodSync(join(home, 'gh'), 0o755);
  for (const key of Object.keys(process.env)) if (/^(GIT_|EMAIL$|XDG_CONFIG_HOME$)/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: home, GIT_CONFIG_NOSYSTEM: '1', PATH: `${home}:${process.env.PATH}` });
  const sh = new Shell(new Logger(join(home, 'logs')), false);

  for (const [env, author] of [
    ['GIT_NAME="Some One"\nGIT_EMAIL="one@example.com"\n', 'Some One <one@example.com>'],
    ['', 'octocat <octocat@users.noreply.github.com>'],
  ] as const) {
    const dir = mkdtempSync(join(home, 'repo-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    writeFileSync(join(dir, 'private.env'), env);
    git('add', '-A');
    await commitPrivate(sh, dir, 'first', 'linux');
    assert.equal(git('log', '-1', '--format=%an <%ae>'), author);
    assert.ok(!git('config', '--list').includes('user.email'));
  }
});
