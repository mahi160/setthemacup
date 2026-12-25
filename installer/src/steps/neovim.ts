import { join } from 'node:path';
import { isPersonal } from '../lib/config.ts';
import { exists, readText, writeFile } from '../lib/fs.ts';
import type { Ctx, Step } from '../types.ts';

export async function syncPlugins(ctx: Ctx, platform: NodeJS.Platform, progress: (m: string) => void): Promise<void> {
  const lazy = async (command: string) => {
    await ctx.sh.run('nvim', ['--headless', `+Lazy! ${command}`, '+qa'], { onLine: progress });
  };
  if (platform !== 'linux') return lazy('sync');
  // A server only follows the committed versions: a rewritten lockfile leaves the repo dirty
  const lock = join(ctx.home, '.config/nvim/lazy-lock.json');
  const committed = readText(lock);
  await lazy('install');
  // `install` rewrites it too
  if (committed !== undefined) writeFile(ctx, lock, committed);
  await lazy('restore');
}

export const neovim: Step = {
  id: 'nvim',
  title: 'Neovim',
  summary: 'LazyVim plugins synced headlessly',
  details: ['Runs `nvim --headless "+Lazy! sync"` then `"+Lazy! clean"` against the stowed LazyVim config', 'On Linux, installs the versions in `lazy-lock.json` instead of updating them', 'Linux without `server.personal`: skipped', 'Mason installs language servers on first interactive start'],
  requires: ['neovim', 'git', 'ripgrep', 'fd', 'tree-sitter-cli'],

  async check(ctx) {
    if (!isPersonal(ctx.config)) return { state: 'done', detail: 'skipped: server.personal is false' };
    return exists(join(ctx.home, '.local/share/nvim/lazy/LazyVim'))
      ? { state: 'done', detail: 'plugins installed' }
      : { state: 'missing' };
  },

  async run(ctx) {
    if (!isPersonal(ctx.config)) {
      await ctx.task('Neovim plugins', async () => 'skipped: server.personal is false');
      return;
    }
    await ctx.task('Sync plugins (first run takes a few minutes)', async (progress) => {
      await syncPlugins(ctx, process.platform, progress);
    });
    await ctx.task('Clean removed plugins', async () => {
      await ctx.sh.run('nvim', ['--headless', '+Lazy! clean', '+qa']);
    });
  },

  nextSteps: (ctx) => (isPersonal(ctx.config) ? ['Run `v` once and let Mason finish installing language servers'] : []),
};
