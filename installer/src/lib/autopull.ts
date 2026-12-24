/** The timer that runs ../pull.ts every 15 minutes: a LaunchAgent on macOS, a systemd user timer on Linux. */
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { Ctx } from '../types.ts';
import { readText, writeFile } from './fs.ts';
import type { Agent } from './launchd.ts';

const MINUTES = 15;
const TIMER = 'setthemacup-pull.timer';

/** launchd and systemd have no shell PATH. fnm's default alias survives Node upgrades; without fnm, use this Node */
function command(ctx: Ctx): string[] {
  const fnm = join(ctx.home, '.local/share/fnm/aliases/default/bin/node');
  return [existsSync(fnm) ? fnm : process.execPath, join(ctx.repo, 'installer/src/pull.ts')];
}

export const agent = (ctx: Ctx): Agent => ({
  name: 'pull',
  program: command(ctx),
  runAtLoad: true,
  everySeconds: MINUTES * 60,
  log: '/tmp/setthemacup-pull.log',
});

export function units(ctx: Ctx): Record<string, string> {
  const exec = command(ctx).map((a) => `"${a}"`).join(' ');
  return {
    'setthemacup-pull.service': `[Unit]
Description=setthemacup: update dotfiles from GitHub

[Service]
Type=oneshot
ExecStart=${exec}
`,
    [TIMER]: `[Unit]
Description=setthemacup: update dotfiles every ${MINUTES} minutes

[Timer]
OnStartupSec=1min
OnUnitActiveSec=${MINUTES}min

[Install]
WantedBy=timers.target
`,
  };
}

/** False in containers, where there is nothing to schedule with */
export const hasSystemd = () => existsSync('/run/systemd/system');

const unitDir = (ctx: Ctx) => join(ctx.home, '.config/systemd/user');

export const timerInstalled = (ctx: Ctx) =>
  Object.entries(units(ctx)).every(([name, body]) => readText(join(unitDir(ctx), name)) === body) &&
  existsSync(join(unitDir(ctx), 'timers.target.wants', TIMER));

export async function installTimer(ctx: Ctx): Promise<string> {
  if (!hasSystemd()) return 'skipped: no systemd';
  for (const [name, body] of Object.entries(units(ctx))) writeFile(ctx, join(unitDir(ctx), name), body);
  await ctx.sh.run('systemctl', ['--user', 'daemon-reload']);
  await ctx.sh.run('systemctl', ['--user', 'enable', '--now', TIMER]);
  // Lingering: user timers run on a server nobody is logged in to
  const user = userInfo().username;
  const linger = await ctx.sh.capture('loginctl', ['show-user', user, '--property=Linger', '--value']);
  if (linger.stdout.trim() !== 'yes') await ctx.sh.run('sudo', ['-A', 'loginctl', 'enable-linger', user]);
  return `every ${MINUTES} minutes`;
}
