/**
 * Keep this checkout on origin/main. Run every 15 minutes (lib/autopull.ts); `--install` sets that up.
 * It only fast-forwards: it never commits, pushes or rewrites local work, so it can't put conflict
 * markers into a live dotfile. Anything that needs you goes to the status file, which zsh prints.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { agent, installTimer } from './lib/autopull.ts';
import { isPersonal, loadConfig } from './lib/config.ts';
import { link, readText, isSymlinkTo, exists } from './lib/fs.ts';
import * as launchd from './lib/launchd.ts';
import type { Logger } from './lib/log.ts';
import { Shell } from './lib/sh.ts';
import { plan, stow } from './lib/stow.ts';
import { helpers as linuxHelpers, packages } from './steps/dotfiles.ts';
import { helpers as macHelpers } from './steps/extras.ts';
import type { Ctx } from './types.ts';

const BRANCH = 'main';
const REPO = resolve(import.meta.dirname, '../..');

/** Fetch and fast-forward. Returns what still needs a person; undefined when GitHub can't be reached. */
export async function update(sh: Shell, repo: string): Promise<string[] | undefined> {
  const git = (...args: string[]) => sh.capture('git', args, { cwd: repo });
  const branch = (await git('branch', '--show-current')).stdout.trim();
  if (branch !== BRANCH) return [`on ${branch || 'a detached HEAD'}, not ${BRANCH}: auto-update is paused`];
  if (!(await git('fetch', '--quiet', 'origin', BRANCH)).ok) return undefined;

  const count = async (range: string) => Number((await git('rev-list', '--count', range)).stdout.trim());
  const ahead = await count(`origin/${BRANCH}..HEAD`);
  const behind = await count(`HEAD..origin/${BRANCH}`);
  const notes: string[] = [];
  if (behind && ahead) {
    notes.push(`this machine and GitHub both have new commits: run \`git -C ${repo} pull --rebase\`, then push`);
  } else if (behind && !(await git('merge', '--ff-only', '--quiet', `origin/${BRANCH}`)).ok) {
    notes.push(`${behind} update(s) blocked by local edits to the same files: commit or stash them in ${repo}`);
  } else if (ahead) {
    notes.push(`${ahead} commit(s) not pushed from ${repo}`);
  }
  const dirty = (await git('status', '--porcelain')).stdout.split('\n').filter(Boolean).length;
  if (dirty) notes.push(`${dirty} uncommitted change(s) in ${repo}: commit and push to share them`);
  return notes;
}

/** Link files that arrived since the last successful run. Real files in the way are reported, not moved. */
export async function relink(ctx: Ctx, marker: string, platform: NodeJS.Platform): Promise<string[]> {
  const git = async (...args: string[]) => (await ctx.sh.capture('git', args, { cwd: ctx.repo })).stdout.trim();
  const head = await git('rev-parse', 'HEAD');
  const seen = readText(marker)?.trim();
  if (seen === head) return [];
  const blocked: string[] = [];
  if (seen && isPersonal(ctx.config, platform) && (await git('diff', '--name-only', '--diff-filter=AR', seen, head, '--', 'dotfiles', 'bin'))) {
    for (const [pkg, opts] of packages(platform)) {
      const { conflicts } = await plan(ctx, pkg, opts);
      if (conflicts.length) blocked.push(...conflicts);
      else await stow(ctx, pkg, opts);
    }
    for (const h of platform === 'darwin' ? macHelpers(ctx) : linuxHelpers(ctx, platform)) {
      const [target, path] = [join(ctx.repo, 'bin', h), join(ctx.home, '.local/bin', h)];
      if (!exists(path) || isSymlinkTo(path, target)) link(ctx, target, path);
    }
  }
  if (blocked.length) return [`not linked, real files in the way (run \`setup --only dotfiles\`): ${blocked.join(', ')}`];
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `${head}\n`);
  return [];
}

async function main(): Promise<void> {
  const home = homedir();
  const state = join(home, '.local/state/setthemacup');
  const status = join(state, 'sync-status');
  // launchd's PATH has no Homebrew (stow, terminal-notifier); never wait on a git or ssh prompt
  process.env.PATH = `${process.env.PATH ?? '/usr/bin:/bin'}:/opt/homebrew/bin`;
  process.env.GIT_TERMINAL_PROMPT = '0';
  process.env.GIT_SSH_COMMAND ??= 'ssh -o BatchMode=yes';

  const log = { write: () => {} } as unknown as Logger;
  const sh = new Shell(log, false);
  const ctx = { repo: REPO, home, dryRun: false, sh, log, backups: [] as string[], config: loadConfig(REPO) } as unknown as Ctx;

  if (process.argv.includes('--install')) {
    const done = process.platform === 'darwin' ? await launchd.install(ctx, agent(ctx)).then(() => 'every 15 minutes') : await installTimer(ctx);
    console.log(`auto-update: ${done}`);
  }

  const notes = await update(sh, REPO);
  if (!notes) return console.log('auto-update: GitHub not reachable');
  notes.push(...(await relink(ctx, join(state, 'linked-head'), process.platform)));

  const message = notes.map((n) => `dotfiles: ${n}\n`).join('');
  const changed = message !== (readText(status) ?? '');
  mkdirSync(state, { recursive: true });
  writeFileSync(status, message);
  console.log(message.trim() || 'auto-update: up to date');
  if (changed && message && process.platform === 'darwin') {
    await sh.capture('terminal-notifier', ['-title', 'setthemacup', '-message', notes.join(' · '), '-group', 'setthemacup-pull']);
  }
}

if (process.argv[1] === import.meta.filename) await main();
