import { userInfo } from 'node:os';
import { basename } from 'node:path';
import { readText } from '../lib/fs.ts';
import { ensurePackages } from '../lib/pkg.ts';
import type { Ctx, Step } from '../types.ts';
import { rootFile } from './stack.ts';

export const SMB_CONF = '/etc/samba/smb.conf';
const HEADER = '# Written by setthemacup';
const COCKPIT = ['cockpit', 'cockpit-files', 'cockpit-machines', 'cockpit-sensors', 'cockpit-storaged', 'packagekit', 'libvirt', 'qemu-desktop', 'edk2-ovmf', 'swtpm', 'dnsmasq'];
const SOCKETS = ['cockpit.socket', 'libvirtd.socket'];

/** One share, the data folder, named after it, for this user alone */
export const smbConf = (dataDir: string, user: string) => `${HEADER}
[global]
server min protocol = SMB2

[${basename(dataDir)}]
path = ${dataDir}
valid users = ${user}
read only = no
`;

async function samba(ctx: Ctx): Promise<string> {
  await ensurePackages(ctx, ['samba']);
  const current = readText(SMB_CONF);
  // A hand-written file is kept beside the new one
  if (current && !current.startsWith(HEADER)) await ctx.sh.run('sudo', ['-A', 'cp', '-n', SMB_CONF, `${SMB_CONF}.orig`]);
  const changed = await rootFile(ctx, SMB_CONF, smbConf(ctx.config.server.dataDir, userInfo().username));
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', 'smb']);
  if (changed) await ctx.sh.run('sudo', ['-A', 'systemctl', 'restart', 'smb']);
  return `shares ${ctx.config.server.dataDir}`;
}

async function cockpit(ctx: Ctx): Promise<string> {
  await ensurePackages(ctx, COCKPIT);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', ...SOCKETS]);
  return 'port 9090';
}

export const host: Step = {
  id: 'host',
  platforms: ['linux'],
  title: 'Samba + Cockpit',
  summary: 'Optional file share of the data folder, and the Cockpit web page with virtual machines',
  details: [
    'With `server.samba`: installs Samba and shares `server.dataDir` with your user; an existing `smb.conf` is kept as `smb.conf.orig`',
    'With `server.cockpit`: installs Cockpit and the VM tools (libvirt, QEMU) and enables them on port 9090',
    'Both are off by default; turning one off later removes nothing',
  ],

  async check(ctx) {
    const { server } = ctx.config;
    const todo: string[] = [];
    if (server.samba && (readText(SMB_CONF) !== smbConf(server.dataDir, userInfo().username) || !(await ctx.sh.ok('systemctl', ['is-enabled', 'smb'])))) todo.push('samba');
    if (server.cockpit && !(await ctx.sh.ok('systemctl', ['is-enabled', ...SOCKETS]))) todo.push('cockpit');
    if (todo.length) return { state: 'missing', detail: todo.join(', ') };
    return { state: 'done', detail: server.samba || server.cockpit ? 'set up' : 'off' };
  },

  async run(ctx) {
    if (ctx.config.server.samba) await ctx.task('Samba share', () => samba(ctx));
    if (ctx.config.server.cockpit) await ctx.task('Cockpit', () => cockpit(ctx));
  },

  async nextSteps(ctx) {
    const { server } = ctx.config;
    return [
      ...(server.samba ? [`Samba: set the share password once with \`sudo smbpasswd -a ${userInfo().username}\``] : []),
      ...(server.cockpit ? ['Cockpit: https://<server ip>:9090'] : []),
    ];
  },
};
