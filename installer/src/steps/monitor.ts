import { exists, readText } from '../lib/fs.ts';
import type { Ctx, Step } from '../types.ts';
import { rootFile } from './stack.ts';

/** Root runs only these root-owned files */
const NOTIFY = '/usr/local/lib/setthemacup/notify.sh';
/** Holds the ntfy address: 0600, and read by curl, so it never shows in `ps` or a log */
const SECRET = '/etc/setthemacup/ntfy.curl';
const SMARTD_CONF = '/etc/setthemacup/smartd.conf';
const UNITS = '/etc/systemd/system';
const SMARTD_DROPIN = `${UNITS}/smartd.service.d/50-setthemacup.conf`;
const SCRUB = 'btrfs-scrub@-.timer';

const SCRIPT = `#!/bin/sh
# Written by setthemacup. systemd passes the message as $1, smartd as SMARTD_MESSAGE
exec /usr/bin/curl -q -fsS --max-time 30 --retry 3 --config ${SECRET} -H "Title: setthemacup on $(/usr/bin/uname -n)" --data-raw "\${SMARTD_MESSAGE:-$1}"
`;

const NOTIFIER: Record<string, { content: string; mode?: string }> = {
  [NOTIFY]: { content: SCRIPT, mode: '755' },
  [SMARTD_CONF]: { content: `# Written by setthemacup\nDEVICESCAN -a -m <nomailer> -M exec ${NOTIFY}\n` },
  [`${UNITS}/setthemacup-notify-backup.service`]: {
    content: `[Unit]
Description=setthemacup: report a failed backup

[Service]
Type=oneshot
ExecStart=${NOTIFY} "The config backup failed: journalctl -u setthemacup-backup"
`,
  },
  [`${UNITS}/setthemacup-backup.service.d/50-notify.conf`]: {
    content: '# Written by setthemacup\n[Unit]\nOnFailure=setthemacup-notify-backup.service\n',
  },
};

/** `-q never`: with no SMART disk smartd would otherwise exit and fail its unit */
const smartdDropin = (notify: boolean) => `# Written by setthemacup
[Service]
ExecStart=
ExecStart=/usr/bin/smartd -n -q never${notify ? ` -c ${SMARTD_CONF}` : ''} $SMARTD_ARGS
`;

const btrfsRoot = async (ctx: Ctx) => (await ctx.sh.capture('findmnt', ['-n', '-o', 'FSTYPE', '--mountpoint', '/'])).stdout.trim() === 'btrfs';

async function smartd(ctx: Ctx, notify: boolean): Promise<string> {
  if (await rootFile(ctx, SMARTD_DROPIN, smartdDropin(notify))) await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload']);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', 'smartd']);
  // Restarted to pick up a changed config; in a VM the unit's own condition skips it
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'restart', 'smartd']);
  return 'enabled';
}

async function notifier(ctx: Ctx): Promise<string> {
  const url = ctx.config.server.ntfyUrl;
  // The address is not repeated in the error: it is private
  if (!/^https?:\/\/[^\s"\\]+$/.test(url)) throw new Error('server.ntfyUrl must be an http(s) URL without spaces or quotes');
  for (const [path, { content, mode }] of Object.entries(NOTIFIER)) await rootFile(ctx, path, content, mode);
  await ctx.sh.run('sudo', ['-A', 'mkdir', '-p', '/etc/setthemacup']);
  // Always written: the user cannot read it back to compare. 0600 before the address goes in
  await ctx.sh.run('sudo', ['-A', 'install', '-m', '600', '/dev/null', SECRET]);
  await ctx.sh.run('sudo', ['-A', 'dd', `of=${SECRET}`, 'status=none'], { input: `url = "${url}"\n` });
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload']);
  return 'failed backups and disk warnings go to server.ntfyUrl';
}

const notifierFiles = () => [SECRET, ...Object.keys(NOTIFIER)].filter(exists);

async function removeNotifier(ctx: Ctx): Promise<string> {
  await ctx.sh.run('sudo', ['-A', 'rm', '-f', ...notifierFiles()]);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload']);
  return 'removed';
}

export const monitor: Step = {
  id: 'monitor',
  platforms: ['linux'],
  title: 'Monitoring',
  summary: 'Disk health checks, monthly btrfs scrub, optional failure messages',
  details: [
    'Enables `smartd` (disk health); a machine without a SMART disk is fine',
    'Enables the monthly scrub `btrfs-scrub@-.timer` when `/` is btrfs',
    'With `server.ntfyUrl` set: a failed backup and `smartd` warnings are sent there, by root-owned files; the address is kept in `/etc/setthemacup/ntfy.curl` (0600)',
    'With it empty: no notifier is installed, and an earlier one is removed',
  ],

  async check(ctx) {
    const notify = Boolean(ctx.config.server.ntfyUrl);
    const todo: string[] = [];
    if (!(await ctx.sh.ok('systemctl', ['is-enabled', 'smartd'])) || readText(SMARTD_DROPIN) !== smartdDropin(notify)) todo.push('smartd');
    if ((await btrfsRoot(ctx)) && !(await ctx.sh.ok('systemctl', ['is-enabled', SCRUB]))) todo.push('scrub timer');
    const stale = notify
      ? !exists(SECRET) || Object.entries(NOTIFIER).some(([path, { content }]) => readText(path) !== content)
      : notifierFiles().length > 0;
    if (stale) todo.push('notifier');
    if (!todo.length) return { state: 'done', detail: notify ? 'with messages' : 'no messages' };
    return { state: todo.includes('smartd') ? 'missing' : 'partial', detail: todo.join(', ') };
  },

  async run(ctx) {
    // Before smartd starts: its config names the script
    let notify = false;
    if (ctx.config.server.ntfyUrl) notify = await ctx.task('Failure messages', () => notifier(ctx));
    else if (notifierFiles().length) await ctx.task('Remove failure messages', () => removeNotifier(ctx));
    // Without its files, smartd keeps its own config
    await ctx.task('Disk health checks (smartd)', () => smartd(ctx, notify));
    if (await btrfsRoot(ctx)) {
      await ctx.task('Monthly btrfs scrub', async () => {
        await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', SCRUB]);
        return 'monthly';
      });
    }
  },
};
