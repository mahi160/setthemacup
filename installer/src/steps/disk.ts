import { lstatSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { plural, readText } from '../lib/fs.ts';
import { serverPaths } from '../lib/server-env.ts';
import type { Ctx, Step } from '../types.ts';

const FSTAB = '/etc/fstab';

/** fstab fields are space-separated; these characters are written as octal escapes */
const escapeField = (s: string) => s.replace(/[\\ \t\n]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
const unescapeField = (s: string) => s.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/**
 * The text to append to fstab so `dir` mounts at boot; empty when it is already there.
 * Throws when `dir` is mounted from anything but this UUID (another UUID, a device path, a LABEL).
 */
export function fstabAddition(fstab: string, { uuid, dir, fstype }: { uuid: string; dir: string; fstype: string }): string {
  const target = resolve(dir);
  let present = false;
  for (const line of fstab.split('\n')) {
    const [source, point] = line.trim().split(/\s+/);
    if (!source || source.startsWith('#') || !point?.startsWith('/') || resolve(unescapeField(point)) !== target) continue;
    if (source.replace(/["']/g, '').toLowerCase() !== `uuid=${uuid}`.toLowerCase()) {
      throw new Error(`${FSTAB} already mounts ${target} from ${source}; fix or remove that line first`);
    }
    present = true;
  }
  if (present) return '';
  const newline = fstab && !fstab.endsWith('\n') ? '\n' : '';
  return `${newline}UUID=${uuid} ${escapeField(target)} ${fstype} defaults,nofail 0 2\n`;
}

function dataDir(ctx: Ctx): string {
  const { dataDir } = ctx.config.server;
  if (!isAbsolute(dataDir)) throw new Error('server.dataDir must be an absolute or ~/ path');
  return resolve(dataDir);
}

function folders(ctx: Ctx): string[] {
  const dirs = [dataDir(ctx), ...Object.values(serverPaths(ctx.config))];
  const relative = dirs.find((d) => !isAbsolute(d));
  if (relative) throw new Error(`server folders must be absolute or ~/ paths: ${relative}`);
  return dirs.map((d) => resolve(d));
}

/** Anything at the path, even a broken link. Throws if that can't be told (no permission). */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Each missing folder and missing parent, parents first */
export function missingDirs(dirs: string[]): string[] {
  const missing = new Set<string>();
  for (const dir of dirs) for (let d = dir; !present(d); d = dirname(d)) missing.add(d);
  return [...missing].sort((a, b) => a.length - b.length);
}

/** UUID of what is mounted on `dir`; undefined when nothing is */
export async function mountedUuid(ctx: Ctx, dir: string): Promise<string | undefined> {
  const r = await ctx.sh.capture('findmnt', ['-n', '-o', 'UUID', '--mountpoint', dir]);
  return r.ok ? (r.stdout.trim().split('\n').pop() ?? '') : undefined;
}

async function mountDisk(ctx: Ctx): Promise<string> {
  const { dataDisk } = ctx.config.server;
  const dir = dataDir(ctx);
  const same = (uuid: string) => uuid.toLowerCase() === dataDisk.toLowerCase();
  if (!/^[0-9a-f-]+$/i.test(dataDisk)) throw new Error('server.dataDisk must be a filesystem UUID (`lsblk -f` lists them)');
  const mounted = await mountedUuid(ctx, dir);
  if (mounted !== undefined && !same(mounted)) throw new Error(`another filesystem is mounted on ${dir}`);
  const list = await ctx.sh.capture('lsblk', ['-rno', 'UUID,FSTYPE']);
  const [uuid, fstype] = list.stdout.split('\n').map((l) => l.split(' ')).find(([u]) => u && same(u)) ?? [];
  if (!uuid || !fstype) throw new Error(`no filesystem with UUID ${dataDisk} (server.dataDisk) is attached; \`lsblk -f\` lists them`);
  const addition = fstabAddition(readText(FSTAB) ?? '', { uuid, dir, fstype });

  if (!present(dir)) await ctx.sh.run('sudo', ['-A', 'mkdir', '-p', dir]);
  if (addition) {
    const backup = `${FSTAB}.setthemacup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await ctx.sh.run('sudo', ['-A', 'cp', '-p', FSTAB, backup]);
    ctx.log.write(`append to ${FSTAB}: ${addition.trim()}`);
    // Append only: the lines already there are never rewritten
    await ctx.sh.run('sudo', ['-A', 'dd', `of=${FSTAB}`, 'oflag=append', 'conv=notrunc', 'status=none'], { input: addition });
    await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload'], { allowFail: true });
  }
  if (mounted === undefined) await ctx.sh.run('sudo', ['-A', 'mount', dir]);
  return dir;
}

export const disk: Step = {
  id: 'disk',
  platforms: ['linux'],
  title: 'Data disk',
  summary: 'Mount the data disk by UUID and create the data folders',
  details: [
    'With `server.dataDisk` set: adds it to `/etc/fstab` once (`nofail`, after a backup) and mounts it on `server.dataDir`',
    'Creates the missing media, downloads, share and backup folders; existing ones are not touched',
    'Never formats, partitions or deletes anything',
  ],

  async check(ctx) {
    const { dataDisk } = ctx.config.server;
    if (dataDisk && (await mountedUuid(ctx, dataDir(ctx)))?.toLowerCase() !== dataDisk.toLowerCase()) {
      return { state: 'missing', detail: 'data disk not mounted' };
    }
    const missing = missingDirs(folders(ctx)).length;
    if (missing) return { state: 'partial', detail: `${plural(missing, 'folder')} missing` };
    return { state: 'done', detail: dataDisk ? 'mounted' : 'folders only, no data disk' };
  },

  async run(ctx) {
    // Without the disk, the folders would land on the system disk
    if (ctx.config.server.dataDisk && !(await ctx.task('Mount the data disk', () => mountDisk(ctx)))) return;
    await ctx.task('Data folders', async () => {
      const missing = missingDirs(folders(ctx));
      if (!missing.length) return 'all there';
      const { uid, gid } = userInfo();
      // Only missing paths are listed: `install -d` would change the owner and mode of an existing one
      await ctx.sh.run('sudo', ['-A', 'install', '-d', '-o', String(uid), '-g', String(gid), ...missing]);
      return `${plural(missing.length, 'folder')} created`;
    });
  },
};
