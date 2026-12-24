import { existsSync } from 'node:fs';
import { release, userInfo } from 'node:os';
import { join } from 'node:path';
import { pnpmGlobals } from '../data/apps.ts';
import { loadArch } from '../data/manifest.ts';
import * as pacman from '../lib/pacman.ts';
import type { Shell } from '../lib/sh.ts';
import type { Step } from '../types.ts';
import { missingGlobals } from './packages.ts';

const ZSH = '/usr/bin/zsh';

const arch = loadArch();
const repo = arch.pacman.map((p) => p.name);
const aur = arch.aur.map((p) => p.name);
const globals = pnpmGlobals.map((p) => p.name);

async function zshIsLoginShell(sh: Shell): Promise<boolean> {
  const r = await sh.capture('getent', ['passwd', userInfo().username]);
  return r.stdout.trim().endsWith('/zsh');
}

/** A kernel upgrade removes the running kernel's modules: what is not loaded yet (Docker's firewall) fails until a reboot */
export const rebootNeeded = (running = release(), modules = '/usr/lib/modules') => existsSync(modules) && !existsSync(join(modules, running));

export const system: Step = {
  id: 'system',
  platforms: ['linux'],
  title: 'System packages',
  summary: 'Full upgrade, pacman and AUR packages, pnpm globals, zsh as login shell',
  details: [
    'Upgrades the system (`pacman -Syu`)',
    `pacman: ${repo.join(', ')}`,
    `AUR (with yay, built from yay-bin if absent): ${aur.join(', ')}`,
    `pnpm globals (latest, \`pnpm add -g\`): ${globals.join(', ')}`,
    'Makes zsh the login shell',
  ],
  required: true,

  async check(ctx) {
    const [repoTodo, aurTodo, globalsTodo, zsh] = await Promise.all([
      pacman.missing(ctx.sh, repo),
      pacman.missing(ctx.sh, aur),
      missingGlobals(ctx.sh),
      zshIsLoginShell(ctx.sh),
    ]);
    const packages = repoTodo.length + aurTodo.length;
    const todo = [
      packages ? `${packages} of ${repo.length + aur.length} packages missing` : '',
      globalsTodo.length ? `${globalsTodo.length} pnpm globals missing` : '',
      zsh ? '' : 'login shell is not zsh',
    ].filter(Boolean);
    if (!todo.length) return { state: 'done', detail: `${repo.length + aur.length} installed` };
    const nothing = packages === repo.length + aur.length && globalsTodo.length === globals.length && !zsh;
    return { state: nothing ? 'missing' : 'partial', detail: todo.join(', ') };
  },

  async run(ctx) {
    await ctx.task('Upgrade the system', async (progress) => {
      await ctx.sh.run('sudo', ['-A', 'pacman', '-Syu', '--noconfirm'], { onLine: progress });
    });
    await pacman.install(ctx, repo, 'Install packages');
    await pacman.installAur(ctx, aur, 'Install AUR packages');
    await ctx.task('pnpm globals', async (progress) => {
      // Always `add`: unpinned globals (pi) should move to the latest on every run
      await ctx.sh.run('pnpm', ['add', '--global', ...globals], { onLine: progress });
      return globals.join(', ');
    });
    await ctx.task('zsh as login shell', async () => {
      if (await zshIsLoginShell(ctx.sh)) return 'already zsh';
      // Through sudo: chsh asks for the password when run as the user
      await ctx.sh.run('sudo', ['-A', 'chsh', '-s', ZSH, userInfo().username]);
    });
    // After the installs, so the next run has nothing left to download
    if (!ctx.dryRun && rebootNeeded()) {
      await ctx.task('Running kernel', async () => {
        // A server with Docker up has its modules loaded: no reason to stop its run
        if (await ctx.sh.ok('systemctl', ['is-active', 'docker'])) {
          ctx.warn('The kernel was upgraded: reboot when convenient.');
          return;
        }
        throw new Error('the kernel was upgraded: reboot, then run `bash ~/.setup/bootstrap.sh` again');
      });
    }
  },
};
