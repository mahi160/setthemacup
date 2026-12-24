import { isAbsolute, join } from 'node:path';
import { readText } from '../lib/fs.ts';
import { serverPaths } from '../lib/server-env.ts';
import type { Ctx, Step } from '../types.ts';
import { rootFile } from './stack.ts';

/** Root runs only root-owned files: the repo is user-writable and pulls itself */
const SCRIPT = '/usr/local/lib/setthemacup/backup.sh';
const NAME = 'setthemacup-backup';
const UNITS = '/etc/systemd/system';

/** A quoted unit file word, taken literally by systemd (`%` specifiers, `$` variables in ExecStart) */
const word = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
const arg = (s: string) => word(s).replace(/\$/g, '$$$$');

/** The service and timer; the folders are arguments, so root reads no settings from a user's file */
export function backupUnits({ config }: Pick<Ctx, 'config'>): Record<string, string> {
  const { configDir, dataDir, dataDisk } = config.server;
  const args = [configDir, serverPaths(config).backup_dir, dataDir, dataDisk];
  const bad = args.slice(0, 3).find((d) => !isAbsolute(d) || d.includes('\n'));
  if (bad !== undefined) throw new Error(`server folders must be absolute or ~/ paths: ${bad}`);
  // Wants: with a data disk, backup.sh checks its UUID and fails, which OnFailure= reports; a Requires failure
  // reports nothing. Without one the script cannot check, so the mount stays required.
  const mounts = dataDisk ? 'WantsMountsFor' : 'RequiresMountsFor';
  return {
    [`${NAME}.service`]: `[Unit]
Description=setthemacup: back up the server config folder
Requires=docker.service
After=docker.service
${mounts}=${word(dataDir)}

[Service]
Type=oneshot
ExecStart=${SCRIPT} ${args.map(arg).join(' ')}
`,
    [`${NAME}.timer`]: `[Unit]
Description=setthemacup: daily config backup

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
`,
  };
}

function script(ctx: Ctx): string {
  const content = readText(join(ctx.repo, 'server/backup.sh'));
  if (!content) throw new Error('server/backup.sh is missing from the repo');
  return content;
}

async function install(ctx: Ctx): Promise<string> {
  const units = backupUnits(ctx);
  await rootFile(ctx, SCRIPT, script(ctx), '755');
  let changed = false;
  for (const [name, content] of Object.entries(units)) changed = (await rootFile(ctx, `${UNITS}/${name}`, content)) || changed;
  if (changed) await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload']);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', `${NAME}.timer`]);
  return `daily at 03:30 → ${serverPaths(ctx.config).backup_dir}`;
}

export const backup: Step = {
  id: 'backup',
  platforms: ['linux'],
  title: 'Backups',
  summary: 'Daily backup of the server config folder, keeping 7',
  details: [
    'Installs a root-owned copy of `server/backup.sh` and a systemd service and timer (daily, 03:30); re-run setup to update them',
    'Stops the running containers of the stack, archives `server.configDir`, starts them again',
    'Leaves out caches, logs, posters, trickplay images and Ollama models',
    'Writes `configs_<date>.tar.gz` (0600) to the backup folder, which becomes root-only; the newest 7 are kept',
  ],

  async check(ctx) {
    if (readText(SCRIPT) === undefined) return { state: 'missing', detail: 'not installed' };
    const stale = readText(SCRIPT) !== script(ctx) || Object.entries(backupUnits(ctx)).some(([name, content]) => readText(`${UNITS}/${name}`) !== content);
    if (stale) return { state: 'partial', detail: 'out of date' };
    if (!(await ctx.sh.ok('systemctl', ['is-enabled', `${NAME}.timer`]))) return { state: 'partial', detail: 'timer off' };
    return { state: 'done', detail: 'daily' };
  },

  async run(ctx) {
    await ctx.task('Backup script and timer', () => install(ctx));
  },
};
