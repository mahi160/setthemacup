import { type Dirent, readdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { exists } from '../lib/fs.ts';
import { serverPaths } from '../lib/server-env.ts';
import type { Ctx, Step } from '../types.ts';
import { mountedUuid } from './disk.ts';

/** The answer to prepare's question, and whether this run's restore failed */
let wanted = true;
let failed = false;
/** The stack step must not start fresh over a backup that could not be restored */
export const restoreFailed = () => failed;

const ARCHIVE = /^configs_.*\.tar\.gz$/;

function configDir(ctx: Ctx): string {
  const { configDir: dir } = ctx.config.server;
  if (!isAbsolute(dir)) throw new Error('server.configDir must be an absolute or ~/ path');
  return exists(dir) ? realpathSync(dir) : resolve(dir);
}

/**
 * Whether there is anything but empty folders (setup creates some) to lose.
 * What can't be read counts as content.
 */
function hasContent(dir: string, top = true): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return entries.some((e) => !(top && e.name === 'lost+found') && (!e.isDirectory() || hasContent(join(dir, e.name), false)));
}

async function diskMounted(ctx: Ctx): Promise<boolean> {
  const { dataDisk, dataDir } = ctx.config.server;
  return !dataDisk || (await mountedUuid(ctx, dataDir))?.toLowerCase() === dataDisk.toLowerCase();
}

const newestFirst = (names: string[]) => names.filter((n) => ARCHIVE.test(n)).sort().reverse();

/** Archive names, newest first; undefined when only root can list them and `sudo` is not wanted */
async function backups(ctx: Ctx, sudo: boolean): Promise<string[] | undefined> {
  const dir = serverPaths(ctx.config).backup_dir;
  try {
    return newestFirst(readdirSync(dir));
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT') return [];
    if (code !== 'EACCES') throw err;
  }
  if (!sudo) return undefined;
  const list = await ctx.sh.capture('sudo', ['-A', 'ls', '-1', dir]);
  if (!list.ok) throw new Error(`could not list ${dir}`);
  return newestFirst(list.stdout.split('\n'));
}

/** Why an archive must not be restored; undefined when it can. Listing it reads all of it. */
async function archiveProblem(ctx: Ctx, path: string): Promise<string | undefined> {
  // -P lists the names as they are stored
  const list = await ctx.sh.capture('sudo', ['-A', 'tar', '-tzPf', path]);
  if (!list.ok) return 'is corrupt';
  const names = list.stdout.split('\n').filter(Boolean);
  if (names.some((n) => n.startsWith('/') || n.split('/').includes('..'))) return 'has absolute or .. paths';
  return names.some((n) => !n.endsWith('/')) ? undefined : 'holds no files';
}

/** Unpack next to `target` and rename into place, so `target` is never half restored */
async function extract(ctx: Ctx, archive: string, target: string): Promise<void> {
  const staging = `${target}.setthemacup-restore`;
  const { uid, gid } = userInfo();
  const sudo = (...args: string[]) => ctx.sh.run('sudo', ['-A', ...args]);
  await sudo('rm', '-rf', staging);
  await sudo('mkdir', '-p', dirname(target));
  await sudo('install', '-d', '-o', String(uid), '-g', String(gid), staging);
  try {
    // Numeric: container users have other names, or none, on a new machine
    await sudo('tar', '--same-owner', '--numeric-owner', '-p', '-xzf', archive, '-C', staging);
    if (exists(target)) await sudo('find', target, '-mindepth', '1', '-depth', '-type', 'd', '-empty', '-delete');
    // Fails, rather than merging or copying, unless `target` is absent or an empty folder on the same filesystem
    await sudo('mv', '-T', '--no-copy', staging, target);
  } catch (err) {
    await ctx.sh.run('sudo', ['-A', 'rm', '-rf', staging], { allowFail: true });
    throw err;
  }
}

async function restoreNewest(ctx: Ctx): Promise<string> {
  const target = configDir(ctx);
  if (!(await diskMounted(ctx))) {
    const problem = 'the data disk (server.dataDisk) is not mounted; run `setup --only disk`';
    if (!ctx.dryRun) throw new Error(problem);
    ctx.warn(`A real run would stop here: ${problem}`);
    return 'not looked for';
  }
  const found = await backups(ctx, !ctx.dryRun);
  if (!found) return 'only root can list the backups; a real run looks with sudo';
  if (!found.length) return 'no backup, starting fresh';
  const dir = serverPaths(ctx.config).backup_dir;
  for (const name of found) {
    const problem = ctx.dryRun ? undefined : await archiveProblem(ctx, join(dir, name));
    if (problem) {
      ctx.warn(`${name} ${problem}; trying the one before it.`);
      continue;
    }
    await extract(ctx, join(dir, name), target);
    return `${name} → ${target}`;
  }
  throw new Error(`no usable backup in ${dir}`);
}

export const restore: Step = {
  id: 'restore',
  platforms: ['linux'],
  title: 'Restore',
  summary: 'Restore the newest backup into an empty server config folder',
  details: [
    'Only when `server.configDir` is missing or holds nothing but empty folders; otherwise nothing is touched',
    'Takes the newest `configs_*.tar.gz`, asking first; a corrupt or unsafe one is skipped for the one before it',
    'Keeps owners and permissions; a failed extraction leaves the config folder as it was',
    'If the restore fails, the Server stack step does not start a fresh one',
  ],

  async check(ctx) {
    if (hasContent(configDir(ctx))) return { state: 'done', detail: 'config folder in use' };
    if (!(await diskMounted(ctx))) return { state: 'missing', detail: 'data disk not mounted' };
    const found = await backups(ctx, false);
    if (found && !found.length) return { state: 'done', detail: 'no backup' };
    return { state: 'missing', detail: found ? found[0] : 'config folder empty' };
  },

  // Asked up front: on a new machine the data disk may only be mounted later, by the disk step
  async prepare(ctx) {
    wanted = true;
    const target = configDir(ctx);
    if (hasContent(target)) return;
    const found = (await diskMounted(ctx)) ? await backups(ctx, !ctx.dryRun) : undefined;
    if (found && !found.length) return;
    wanted = await ctx.confirm(found ? `Restore ${found[0]} into ${target}?` : `Restore the newest backup on the data disk, if there is one, into ${target}?`);
  },

  async run(ctx) {
    failed = false;
    failed = !(await ctx.task('Restore the config folder', async () => {
      if (hasContent(configDir(ctx))) return 'it has files; left alone';
      return wanted ? restoreNewest(ctx) : 'declined';
    }));
  },
};
