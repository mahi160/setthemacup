import { join } from 'node:path';
import { hasSystemd, installTimer, timerInstalled } from '../lib/autopull.ts';
import { exists, isSymlinkTo, link, readText } from '../lib/fs.ts';
import { plan, stow, type StowOptions } from '../lib/stow.ts';
import type { Ctx, Step } from '../types.ts';
import { isOn } from './extras.ts';

/** dotfiles/<pkg> → $HOME. ssh is linked by the Git + SSH step. */
const PACKAGES: [string, StowOptions?][] = [
  ['zsh', { noFolding: true }], // ~/.config/zsh stays real: OMZ plugins are cloned into it
  ['git'],
  ['ghostty'],
  ['tmux'],
  ['nvim'],
  ['lazygit'],
  ['fastfetch'],
  ['pi'],
  ['stow'],
];

/** Ghostty runs on the Mac you connect from, not on the server */
export const packages = (platform: NodeJS.Platform) => PACKAGES.filter(([pkg]) => platform !== 'linux' || pkg !== 'ghostty');

/** bin/ commands that work on Linux; on macOS the Extras step links all of bin/ */
const LINUX_HELPERS = ['dev', 'note', 'quick-note', 'quick-learn', 'theme', 'tmux-git', 'tmux-pi', 'claude-tmux', 'tmux-tokensbal', 'pi-qna', 'pi-prune'];
export const helpers = (ctx: Ctx, platform: NodeJS.Platform) =>
  platform === 'linux' ? LINUX_HELPERS.filter((h) => isOn(ctx, h) && exists(join(ctx.repo, 'bin', h))) : [];
const localBin = (ctx: Ctx, name: string) => join(ctx.home, '.local/bin', name);

const OMZ_PLUGINS = ['zsh-users/zsh-autosuggestions', 'zsh-users/zsh-syntax-highlighting', 'zsh-users/zsh-completions'];
const DEFAULT_THEME = 'kanagawa-wave';

const omzDir = (ctx: Ctx) => join(ctx.home, '.oh-my-zsh');
const pluginDir = (ctx: Ctx, repo: string) => join(ctx.home, '.config/zsh/plugins', repo.split('/')[1]!);
const clone = (ctx: Ctx, repo: string, dir: string, progress?: (m: string) => void) =>
  ctx.sh.run('git', ['clone', '--progress', '--depth=1', `https://github.com/${repo}.git`, dir], { onLine: progress });

export const dotfiles: Step = {
  id: 'dotfiles',
  title: 'Dotfiles + theme',
  summary: 'oh-my-zsh, then link zsh, git, tmux, nvim, lazygit, fastfetch, pi (and on macOS ghostty) configs',
  details: [
    'Clones oh-my-zsh to ~/.oh-my-zsh and zsh-autosuggestions, zsh-syntax-highlighting, zsh-completions into ~/.config/zsh/plugins',
    `Links dotfiles/{${PACKAGES.map(([p]) => p).join(',')}} into $HOME with GNU stow (ghostty on macOS only)`,
    'Linux: also links the portable bin/ commands (dev, note, theme, tmux widgets, …) into ~/.local/bin; macOS links them in Extras',
    'Real files in the way are moved to ~/.setup-backup/<date>/ (paths kept), never overwritten',
    'Linux: a systemd user timer fast-forwards this repo to GitHub main every 15 minutes (macOS: Extras)',
    `Creates the theme links (\`theme\` state in ~/.config/theme, default ${DEFAULT_THEME})`,
  ],
  requires: ['stow', 'git'],

  async check(ctx) {
    const missing: string[] = [];
    if (!exists(omzDir(ctx))) missing.push('oh-my-zsh');
    for (const repo of OMZ_PLUGINS) if (!exists(pluginDir(ctx, repo))) missing.push(repo.split('/')[1]!);
    if (!(await ctx.sh.has('stow'))) return { state: 'missing', detail: 'stow not installed' };
    const pkgs = packages(process.platform);
    for (const [pkg, opts] of pkgs) {
      const p = await plan(ctx, pkg, opts);
      if (p.links || p.conflicts.length) missing.push(pkg);
    }
    if (!exists(join(ctx.home, '.config/theme'))) missing.push('theme');
    const unlinked = helpers(ctx, process.platform).filter((h) => !isSymlinkTo(localBin(ctx, h), join(ctx.repo, 'bin', h)));
    if (unlinked.length) missing.push(`${unlinked.length} helpers`);
    if (process.platform === 'linux' && hasSystemd() && !timerInstalled(ctx)) missing.push('auto-update');
    if (!missing.length) return { state: 'done', detail: 'all linked' };
    return { state: missing.length > pkgs.length ? 'missing' : 'partial', detail: `to do: ${missing.join(', ')}` };
  },

  async run(ctx) {
    await ctx.task('oh-my-zsh', async (progress) => {
      if (exists(omzDir(ctx))) return 'already installed (updates itself every 14 days)';
      await clone(ctx, 'ohmyzsh/ohmyzsh', omzDir(ctx), progress);
    });

    await ctx.task('oh-my-zsh plugins', async () => {
      const todo = OMZ_PLUGINS.filter((r) => !exists(pluginDir(ctx, r)));
      for (const repo of todo) await clone(ctx, repo, pluginDir(ctx, repo));
      return todo.length ? `cloned ${todo.length}` : 'all present';
    });

    for (const [pkg, opts] of packages(process.platform)) {
      await ctx.task(`Link ${pkg}`, () => stow(ctx, pkg, opts));
    }

    await ctx.task('Theme links', async () => {
      const current = readText(join(ctx.home, '.config/theme'))?.trim() || DEFAULT_THEME;
      await ctx.sh.run(join(ctx.repo, 'bin/theme'), [current, '--no-reload']);
      return current;
    });

    // `setup` itself, so it works before Extras links the rest of bin/
    link(ctx, join(ctx.repo, 'bin/setup'), localBin(ctx, 'setup'));

    if (process.platform === 'linux') {
      await ctx.task('Link helpers into ~/.local/bin', async () => {
        const changed = helpers(ctx, 'linux').filter((h) => link(ctx, join(ctx.repo, 'bin', h), localBin(ctx, h)));
        return changed.length ? `linked ${changed.join(', ')}` : 'all linked';
      });
      await ctx.task('Auto-update from GitHub', () => installTimer(ctx));
    }
  },

  nextSteps: () =>
    process.platform === 'linux'
      ? ['Log in again (or run `exec zsh`) to load oh-my-zsh and the prompt']
      : [
          'Open a new Ghostty window to load oh-my-zsh and the prompt',
          'Allow Ghostty in System Settings → Privacy & Security → Accessibility, so `theme` can live-reload it',
        ],
};
