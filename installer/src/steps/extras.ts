import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as autopull from '../lib/autopull.ts';
import { BREW } from '../lib/brew.ts';
import { exists, isSymlinkTo, link, remove } from '../lib/fs.ts';
import type { Feature } from '../lib/config.ts';
import * as launchd from '../lib/launchd.ts';
import * as swift from '../lib/swift.ts';
import type { Ctx, Step } from '../types.ts';
import { VPN_GATEWAYS } from './private.ts';

/** Helpers that belong to a feature; the rest are always linked */
const HELPER_FEATURE: Record<string, Feature> = {
  vpn: 'vpn',
  'flowd-backup': 'flowd',
  'pokemon-bg': 'pokemon',
  'pi-notify-icon': 'piNotifyIcon',
  'claude-tmux': 'claudeTmux',
};

const allHelpers = (ctx: Ctx) => readdirSync(join(ctx.repo, 'bin')).filter((f) => !f.startsWith('.'));
export const isOn = (ctx: Ctx, helper: string) => {
  const feature = HELPER_FEATURE[helper];
  return !feature || ctx.config.features[feature];
};
export const helpers = (ctx: Ctx) => allHelpers(ctx).filter((h) => isOn(ctx, h));
/** Links from an earlier run whose feature is now off */
const staleHelpers = (ctx: Ctx) => allHelpers(ctx).filter((h) => !isOn(ctx, h) && isSymlinkTo(localBin(ctx, h), join(ctx.repo, 'bin', h)));
const localBin = (ctx: Ctx, name: string) => join(ctx.home, '.local/bin', name);
const BACKGROUND = 'Pictures/pokemon_bg/current.png';
const NOTIFY_ICON = '.local/share/pi/notify-icon.png';

/** Copies and binaries the old shell setup put in ~/.local/bin */
const OBSOLETE_BINS = ['tmux-battery', 'tmux-cpu', 'nowplaying-mediaremote'];
/** LaunchAgents from the old setup, replaced by com.setthemacup.* */
const OBSOLETE_AGENT_PREFIXES = ['com.mahi.'];

interface Share {
  name: string;
  url: string;
}

const shares = (ctx: Ctx): Share[] =>
  Object.entries(ctx.config.smb)
    .map(([name, url]) => ({ name, url }))
    .filter((s) => /^[\w.-]+$/.test(s.name) && /^smb:\/\/[\w.@:/-]+$/.test(s.url));

/** Menu bar items: VPN toggle (when vpn-gateways exists) and caffeinate cup */
const menubar = (ctx: Ctx): launchd.Agent => ({
  name: 'menubar',
  program: [swift.binPath(ctx, 'menubar'), ctx.repo],
  runAtLoad: true,
  restartOnCrash: true,
  log: '/tmp/setthemacup-menubar.log',
});

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** Weekly jobs; Sunday = 0 */
const jobs = (ctx: Ctx): launchd.Agent[] => [
  autopull.agent(ctx),
  {
    name: 'pi-prune',
    program: [join(ctx.repo, 'bin/pi-prune')],
    weekly: { weekday: 0, hour: 3 },
    log: '/tmp/setthemacup-pi-prune.log',
  },
  {
    name: 'fnm-clean',
    program: ['/usr/bin/find', join(ctx.home, '.local/state/fnm_multishells'), '-mindepth', '1', '-maxdepth', '1', '-mtime', '+7', '-exec', 'rm', '-rf', '{}', '+'],
    weekly: { weekday: 0, hour: 4 },
  },
  {
    name: 'sync',
    // Daily: fold manual installs/removals into the manifests, then notify
    program: [join(ctx.home, '.local/share/fnm/aliases/default/bin/node'), join(ctx.repo, 'installer/src/index.ts'), '--sync'],
    daily: { hour: 12 },
    log: '/tmp/setthemacup-sync.log',
  },
  {
    name: 'maintenance',
    // Cleanup only: no unattended upgrades. launchd has no shell PATH, hence absolute paths.
    program: [
      '/bin/bash',
      '-c',
      `${BREW} cleanup --prune=all -s; ${BREW} autoremove; "${join(ctx.home, '.local/share/fnm/aliases/default/bin/pnpm')}" store prune`,
    ],
    weekly: { weekday: 0, hour: 5 },
    log: '/tmp/setthemacup-maintenance.log',
  },
];

export const extras: Step = {
  id: 'extras',
  platforms: ['darwin'],
  title: 'Extras',
  summary: 'Helper commands, scheduled cleanup jobs; optional: Pokemon background, pi icon, SMB auto-mount',
  details: [
    'Links bin/ into ~/.local/bin (dev, note, theme, setup, tmux widgets, …); helpers of disabled features are skipped or unlinked',
    'features.pokemon: downloads a starter Pokemon for the Ghostty background (Alt+Q cycles)',
    'features.piNotifyIcon: builds the pi notification icon',
    'One LaunchAgent per entry in smb (config.json), mounting on login via Finder + Keychain',
    'Menu bar app (login item): a shield with a FortiClient-style menu for `vpn` (status, connect or switch gateways, disconnect, regional sites panel, log); the cup keeps the Mac awake while Pi works and for 15 minutes after, with Always On and Always Off overrides',
    'Every 15 minutes: fast-forwards this repo to GitHub main and links new files; never commits or pushes',
    'Weekly LaunchAgents: pi-prune, fnm multishell cleanup, brew/pnpm cache cleanup (replaces crontab)',
    'Daily `setup --sync`: anything you brew install, pnpm add -g or skills add by hand lands in the manifest (category Inbox); removals drop out; you get a notification and commit when ready',
  ],

  async check(ctx) {
    const todo: string[] = [];
    const unlinked = helpers(ctx).filter((h) => !isSymlinkTo(localBin(ctx, h), join(ctx.repo, 'bin', h)));
    if (unlinked.length) todo.push(`${unlinked.length} helpers`);
    if (staleHelpers(ctx).length) todo.push('unlink disabled helpers');
    if (ctx.config.features.pokemon && !exists(join(ctx.home, BACKGROUND))) todo.push('background');
    if (ctx.config.features.piNotifyIcon && !exists(join(ctx.home, NOTIFY_ICON))) todo.push('pi icon');
    for (const job of [...jobs(ctx), menubar(ctx)]) if (!launchd.isInstalled(ctx, job.name)) todo.push(job.name);
    for (const s of shares(ctx)) if (!launchd.isInstalled(ctx, `mount.${slug(s.name)}`)) todo.push(`mount ${s.name}`);
    if (!todo.length) return { state: 'done', detail: 'all set' };
    return { state: unlinked.length === helpers(ctx).length ? 'missing' : 'partial', detail: `to do: ${todo.join(', ')}` };
  },

  async run(ctx) {
    await ctx.task('Link helpers into ~/.local/bin', async () => {
      const changed = helpers(ctx).filter((h) => link(ctx, join(ctx.repo, 'bin', h), localBin(ctx, h)));
      const removed = [...OBSOLETE_BINS, ...staleHelpers(ctx)].filter((b) => remove(ctx, localBin(ctx, b)));
      return [changed.length ? `linked ${changed.join(', ')}` : 'all linked', removed.length ? `removed ${removed.join(', ')}` : '']
        .filter(Boolean)
        .join('; ');
    });

    if (ctx.config.features.pokemon) {
      await ctx.task('Ghostty background', async () => {
        if (exists(join(ctx.home, BACKGROUND))) return 'already set (Alt+Q cycles)';
        const starter = [1, 4, 7, 152, 155, 158, 252, 255, 258][Math.floor(Math.random() * 9)]!;
        await ctx.sh.run(join(ctx.repo, 'bin/pokemon-bg'), [String(starter)]);
      });
    }

    if (ctx.config.features.piNotifyIcon) {
      await ctx.task('pi notification icon', async () => {
        if (exists(join(ctx.home, NOTIFY_ICON))) return 'exists';
        await ctx.sh.run(join(ctx.repo, 'bin/pi-notify-icon'));
      });
    }

    await ctx.task('Menu bar (VPN, caffeinate)', async () => {
      const compiled = await swift.compile(ctx, 'menubar', 'PiActivity', 'VPNMenu');
      // A new binary: reload so the running copy restarts (kickstart -k left it stopped)
      return (await launchd.install(ctx, menubar(ctx), compiled)) ? 'updated' : 'up to date';
    });

    await ctx.task('SMB auto-mount', async () => {
      const list = shares(ctx);
      for (const s of list) {
        const host = s.url.replace('smb://', '').split('/')[0]!;
        await launchd.install(ctx, {
          name: `mount.${slug(s.name)}`,
          program: ['/bin/bash', '-c', mountScript(s.url, host)],
          runAtLoad: true,
          log: `/tmp/setthemacup-mount-${slug(s.name)}.log`,
        });
      }
      return list.length ? list.map((s) => s.name).join(', ') : 'none in config.json';
    });

    await ctx.task('Scheduled jobs', async () => {
      for (const job of jobs(ctx)) await launchd.install(ctx, job);
      // Old crontab entries and LaunchAgents from the shell setup
      const cron = await ctx.sh.capture('crontab', ['-l']);
      const kept = cron.stdout.split('\n').filter((l) => !/pi-prune|fnm_multishells|fnm-clean/.test(l));
      if (cron.ok && kept.length !== cron.stdout.split('\n').length) {
        await ctx.sh.run('crontab', ['-'], { input: kept.join('\n') });
      }
      const agents = join(ctx.home, 'Library/LaunchAgents');
      for (const f of exists(agents) ? readdirSync(agents) : []) {
        if (OBSOLETE_AGENT_PREFIXES.some((p) => f.startsWith(p)) && f.endsWith('.plist')) {
          await launchd.uninstall(ctx, f.replace(/\.plist$/, ''));
          remove(ctx, join(agents, f.replace(/\.plist$/, '.sh')));
        }
      }
      return jobs(ctx).map((j) => j.name).join(', ');
    });
  },

  nextSteps: (ctx) => [
    ...(shares(ctx).length ? ['SMB: the first mount asks for the password — tick "Remember in Keychain"'] : []),
    ...(!ctx.config.features.vpn
      ? []
      : exists(VPN_GATEWAYS)
        ? ['VPN: `vpn` → pick a gateway → finish SSO in the browser; then check `scutil --dns`']
        : ['VPN: add gateways to ~/.config/setthemacup/vpn-gateways (`<name> <host:port> [routes=<cidr>,…] [domains=<domain>,…]`), then run `vpn`']),
  ],
};

/** Wait for the host, then mount through Finder so credentials come from the Keychain. */
const mountScript = (url: string, host: string) =>
  [
    `mount | grep -qF '${host}' && exit 0`,
    `for i in 1 2 3 4 5 6; do ping -c1 -W2 '${host}' >/dev/null 2>&1 && break; sleep 5; done`,
    `osascript -e 'mount volume "${url}"'`,
  ].join('; ');
