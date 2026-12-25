import { dirname, isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { exists, readText } from '../lib/fs.ts';
import { RCLONE_CONF, RCLONE_SOURCE, RESTIC_CREDENTIALS, SERVER_SECRETS, resticEnv, serverPaths, usesRclone } from '../lib/server-env.ts';
import type { Ctx, Step } from '../types.ts';
import { PRIVATE_DIR } from './private.ts';
import { rootFile } from './stack.ts';

/** Root runs only root-owned files: the repo is user-writable and pulls itself */
const SCRIPT = '/usr/local/lib/setthemacup/backup.sh';
const NAME = 'setthemacup-backup';
const UNITS = '/etc/systemd/system';
const OFFSITE = 'setthemacup-offsite';
const OFFSITE_SCRIPT = '/usr/local/lib/setthemacup/offsite.sh';
/** Holds the repository address and password: 0600, sourced by the script, so neither shows in `ps`, a unit or a log */
const OFFSITE_ENV = '/etc/setthemacup/restic.env';
/** Hash of the rclone.conf last installed: the copy itself changes whenever rclone refreshes a token */
const RCLONE_STAMP = `${RCLONE_CONF}.sha256`;
const RCLONE_FILES = [RCLONE_CONF, RCLONE_STAMP];
/** The monitor step's script; without it a failure is only in the journal */
const NOTIFY = '/usr/local/lib/setthemacup/notify.sh';
const OFFSITE_NOTIFY = `${UNITS}/setthemacup-notify-offsite.service`;
/** Every file an off-site upload can leave behind */
const OFFSITE_FILES = [OFFSITE_SCRIPT, OFFSITE_ENV, OFFSITE_NOTIFY, `${UNITS}/${OFFSITE}.service`, `${UNITS}/${NAME}.service.d/60-offsite.conf`, ...RCLONE_FILES];

/** A quoted unit file word, taken literally by systemd (`%` specifiers, `$` variables in ExecStart) */
const word = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
export const arg = (s: string) => word(s).replace(/\$/g, '$$$$');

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

/** The upload service, started by a successful backup, so it can neither delay the containers nor touch the archives */
export function offsiteUnits({ config, home }: Pick<Ctx, 'config' | 'home'>): Record<string, string> {
  const { resticPaths, ntfyUrl } = config.server;
  const extra = resticPaths
    .split(',')
    .map((p) => p.trim().replace(/^~(?=\/|$)/, home))
    .filter(Boolean);
  const paths = [serverPaths(config).backup_dir, ...extra];
  const bad = paths.find((p) => !isAbsolute(p) || p.includes('\n'));
  if (bad !== undefined) throw new Error(`server.resticPaths and the backup folder must be absolute or ~/ paths: ${bad}`);
  const units: Record<string, string> = {
    [`${UNITS}/${OFFSITE}.service`]: `[Unit]
Description=setthemacup: upload the backups off-site
Wants=network-online.target
After=network-online.target
${ntfyUrl ? 'OnFailure=setthemacup-notify-offsite.service\n' : ''}
[Service]
Type=oneshot
CacheDirectory=setthemacup-restic
Environment=RESTIC_CACHE_DIR=/var/cache/setthemacup-restic
ExecStart=${OFFSITE_SCRIPT} upload ${paths.map(arg).join(' ')}
`,
    [`${UNITS}/${NAME}.service.d/60-offsite.conf`]: `# Written by setthemacup\n[Unit]\nOnSuccess=${OFFSITE}.service\n`,
  };
  if (ntfyUrl) {
    units[OFFSITE_NOTIFY] = `[Unit]
Description=setthemacup: report a failed off-site backup

[Service]
Type=oneshot
ExecStart=${NOTIFY} "The off-site backup failed: journalctl -u ${OFFSITE}"
`;
  }
  return units;
}

function script(ctx: Ctx, name = 'backup.sh'): string {
  const content = readText(join(ctx.repo, 'server', name));
  if (!content) throw new Error(`server/${name} is missing from the repo`);
  return content;
}

/** The password may exist only on this machine until the private repo is pushed */
async function warnUnpushed(ctx: Ctx): Promise<void> {
  const changed = await ctx.sh.capture('git', ['status', '--porcelain', '--', SERVER_SECRETS, RESTIC_CREDENTIALS], { cwd: PRIVATE_DIR });
  const ahead = await ctx.sh.capture('git', ['rev-list', '--count', '@{u}..HEAD'], { cwd: PRIVATE_DIR });
  if ((changed.ok && changed.stdout.trim()) || (ahead.ok && ahead.stdout.trim() !== '0')) {
    ctx.warn(`Commit and push ${PRIVATE_DIR}: without the restic password the off-site backup cannot be restored.`);
  }
}

const hash = (content: string) => `${createHash('sha256').update(content).digest('hex')}\n`;

/** Whether the root copy is absent, or the user's rclone.conf changed since it was installed */
const rcloneOutdated = (content: string) => !exists(RCLONE_CONF) || readText(RCLONE_STAMP) !== hash(content);

/** An unchanged, older source never replaces the root copy: it may hold a newer refresh token */
async function installRclone(ctx: Ctx): Promise<void> {
  if (!usesRclone(ctx.config)) {
    if (RCLONE_FILES.some(exists)) await ctx.sh.run('sudo', ['-A', 'rm', '-f', ...RCLONE_FILES.filter(exists)]);
    return;
  }
  const content = readText(RCLONE_SOURCE);
  if (content === undefined || !rcloneOutdated(content)) return;
  // Stamped last: a copy that fails halfway is made again
  await ctx.sh.run('sudo', ['-A', 'rm', '-f', RCLONE_STAMP]);
  await ctx.sh.run('sudo', ['-A', 'install', '-m', '600', '/dev/null', RCLONE_CONF]);
  await ctx.sh.run('sudo', ['-A', 'dd', `of=${RCLONE_CONF}`, 'status=none'], { input: content });
  await rootFile(ctx, RCLONE_STAMP, hash(content));
}

async function installOffsite(ctx: Ctx): Promise<string> {
  const units = offsiteUnits(ctx);
  let env = resticEnv(ctx.config);
  if (env === undefined) {
    const problem = `server.resticRepo is set but there is no RESTIC_PASSWORD in ${SERVER_SECRETS}; choose one, keep a copy of it (it is the only way to restore), and add it there`;
    if (!ctx.dryRun) throw new Error(problem);
    ctx.warn(`A real run would stop here: ${problem}`);
    env = '';
  }
  if (usesRclone(ctx.config) && !exists(RCLONE_SOURCE)) {
    const problem = `server.resticRepo is an rclone remote but ${RCLONE_SOURCE} is missing; make it with \`rclone config\` and put it there`;
    if (!ctx.dryRun) throw new Error(problem);
    ctx.warn(`A real run would stop here: ${problem}`);
  }
  if (!ctx.dryRun) {
    // git does not keep 0600 across a clone
    for (const path of [SERVER_SECRETS, RESTIC_CREDENTIALS, RCLONE_SOURCE].filter(exists)) chmodSync(path, 0o600);
    await warnUnpushed(ctx);
  }
  await rootFile(ctx, OFFSITE_SCRIPT, script(ctx, 'offsite.sh'), '755');
  await ctx.sh.run('sudo', ['-A', 'mkdir', '-p', dirname(OFFSITE_ENV)]);
  // Always written: the user cannot read it back to compare. 0600 before the secrets go in
  await ctx.sh.run('sudo', ['-A', 'install', '-m', '600', '/dev/null', OFFSITE_ENV]);
  await ctx.sh.run('sudo', ['-A', 'dd', `of=${OFFSITE_ENV}`, 'status=none'], { input: env });
  await installRclone(ctx);
  // Before the units: nothing is scheduled against a repository that does not open
  await ctx.sh.run('sudo', ['-A', OFFSITE_SCRIPT, 'init']);
  if (!units[OFFSITE_NOTIFY] && exists(OFFSITE_NOTIFY)) await ctx.sh.run('sudo', ['-A', 'rm', '-f', OFFSITE_NOTIFY]);
  for (const [path, content] of Object.entries(units)) await rootFile(ctx, path, content);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload']);
  return 'uploaded after each backup';
}

async function removeOffsite(ctx: Ctx): Promise<string> {
  await ctx.sh.run('sudo', ['-A', 'rm', '-f', ...OFFSITE_FILES.filter(exists)]);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload']);
  return 'removed';
}

/** Whether the installed off-site files differ from what the settings ask for */
function offsiteStale(ctx: Ctx): boolean {
  if (!ctx.config.server.resticRepo) return OFFSITE_FILES.some(exists);
  const units = offsiteUnits(ctx);
  const rclone = readText(RCLONE_SOURCE);
  return (
    (usesRclone(ctx.config) ? rclone === undefined || rcloneOutdated(rclone) : RCLONE_FILES.some(exists)) ||
    !exists(OFFSITE_ENV) ||
    readText(OFFSITE_SCRIPT) !== script(ctx, 'offsite.sh') ||
    Object.entries(units).some(([path, content]) => readText(path) !== content) ||
    (!units[OFFSITE_NOTIFY] && exists(OFFSITE_NOTIFY))
  );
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
  summary: 'Daily backup of the server config folder, keeping 7, optionally uploaded off-site',
  details: [
    'Installs a root-owned copy of `server/backup.sh` and a systemd service and timer (daily, 03:30); re-run setup to update them',
    'Stops the running containers of the stack, archives `server.configDir`, starts them again',
    'Leaves out caches, logs, posters, trickplay images, Jellyfin subtitles, attachments and people metadata, the AdGuard query log and Ollama models; compressed with `gzip --rsyncable`',
    'Writes `configs_<date>.tar.gz` (0600) to the backup folder, which becomes root-only; the newest 7 are kept',
    'With `server.resticRepo` set: after each successful backup, restic uploads the newest archive and `server.resticPaths`, keeping 7 daily and 4 weekly snapshots; the password is `RESTIC_PASSWORD` in `server-secrets.env`, chosen by you',
    'An `rclone:` repository (Google Drive, OneDrive, Dropbox): `rclone.conf`, next to `server-secrets.env`, is installed as `/etc/setthemacup/rclone.conf` (0600), and replaced only when that source changes',
    'With it empty: nothing off-site is installed, and an earlier upload is removed (the repository is left alone)',
  ],

  async check(ctx) {
    if (readText(SCRIPT) === undefined) return { state: 'missing', detail: 'not installed' };
    const stale = readText(SCRIPT) !== script(ctx) || Object.entries(backupUnits(ctx)).some(([name, content]) => readText(`${UNITS}/${name}`) !== content);
    if (stale) return { state: 'partial', detail: 'out of date' };
    if (!(await ctx.sh.ok('systemctl', ['is-enabled', `${NAME}.timer`]))) return { state: 'partial', detail: 'timer off' };
    if (offsiteStale(ctx)) return { state: 'partial', detail: 'off-site out of date' };
    return { state: 'done', detail: ctx.config.server.resticRepo ? 'daily, off-site' : 'daily' };
  },

  async run(ctx) {
    await ctx.task('Backup script and timer', () => install(ctx));
    if (ctx.config.server.resticRepo) await ctx.task('Off-site upload', () => installOffsite(ctx));
    else if (OFFSITE_FILES.some(exists)) await ctx.task('Remove the off-site upload', () => removeOffsite(ctx));
  },
};
