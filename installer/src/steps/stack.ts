import { chmodSync, mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { exists, plural, readText, writeFile } from '../lib/fs.ts';
import { SERVER_SECRETS, SHARER_SRC, serverEnv, serverPaths, serverProfiles, serverSecrets } from '../lib/server-env.ts';
import { pushPrivate } from '../lib/sync.ts';
import type { Ctx, Step } from '../types.ts';
import { missingDirs, mountedUuid } from './disk.ts';
import { PRIVATE_DIR, git } from './private.ts';
import { restoreFailed } from './restore.ts';

const PROJECT = 'homelab-stack';
const SYSCTL = '/etc/sysctl.d/99-setthemacup.conf';
const NONLOCAL_BIND = '# Written by setthemacup: AdGuard binds the LAN IP before DHCP finishes\nnet.ipv4.ip_nonlocal_bind=1\n';
const RESOLVED = '/etc/systemd/resolved.conf.d/50-setthemacup.conf';
const NO_STUB = '# Written by setthemacup: port 53 belongs to AdGuard\n[Resolve]\nDNSStubListener=no\n';
const PRUNE = 'setthemacup-docker-prune';
const PRUNE_UNITS: Record<string, string> = {
  [`${PRUNE}.service`]: `[Unit]
Description=setthemacup: remove unused Docker images

[Service]
Type=oneshot
ExecStart=/usr/bin/docker image prune -af --filter "until=168h"
`,
  [`${PRUNE}.timer`]: `[Unit]
Description=setthemacup: weekly Docker image prune

[Timer]
OnCalendar=Sun 05:00
Persistent=true

[Install]
WantedBy=timers.target
`,
};

/** Folders each profile's containers mount from configDir */
const CONFIG_DIRS: Record<string, string[]> = {
  media: ['jellyfin/config', 'jellyfin/cache', 'jellyfin/fonts'],
  arr: ['Transmission/config', 'prowlarr/config', 'radarr/config', 'sonarr/config', 'bazarr/config'],
  books: ['calibre/config', 'calibre_web/config'],
  ai: ['ollama', 'ollama-webui'],
  infra: ['adguard/work', 'adguard/conf', 'portainer'],
  files: ['sftpgo'],
  sharer: ['sharer'],
};
/** The sftpgo image runs as this user whatever puid is */
const SFTPGO_UID = 1000;

/** First-run pages: profile, name, scheme, port and path */
const URLS: [string, string, string, string][] = [
  ['infra', 'AdGuard (setup wizard)', 'http', '3000'],
  ['infra', 'Portainer (create the admin user)', 'https', '9443'],
  ['media', 'Jellyfin', 'http', '8096'],
  ['arr', 'Transmission', 'http', '9091'],
  ['arr', 'Prowlarr', 'http', '9696'],
  ['arr', 'Radarr', 'http', '7878'],
  ['arr', 'Sonarr', 'http', '8989'],
  ['arr', 'Bazarr', 'http', '6767'],
  ['books', 'Calibre', 'http', '8082'],
  ['books', 'Calibre-Web', 'http', '8083'],
  ['ai', 'Open WebUI', 'http', '1234'],
  ['files', 'SFTPGo', 'http', '38427'],
];

const composeFile = (ctx: Ctx) => join(ctx.repo, 'server/compose.yml');
const envFile = (ctx: Ctx) => join(ctx.home, '.local/state/setthemacup/server.env');

/** Container names compose.yml would create for these profiles */
export function containerNames(compose: string, enabled: string[]): string[] {
  return compose.split(/^ {2}(?=\S)/m).flatMap((block) => {
    const name = /^ {4}container_name: (\S+)/m.exec(block)?.[1];
    const profile = /^ {4}profiles: \[(\S+)\]/m.exec(block)?.[1];
    return name && profile && enabled.includes(profile) ? [name] : [];
  });
}

/** Docker as the user once the group membership is active; through sudo until the next login */
const docker = async (ctx: Ctx): Promise<[string, string[]]> =>
  (await ctx.sh.ok('docker', ['info'])) ? ['docker', []] : ['sudo', ['-A', 'docker']];

/** Under --dry-run the disk step mounted and created nothing, so what is absent is only reported */
function refuse(ctx: Ctx, problem: string): void {
  if (!ctx.dryRun) throw new Error(problem);
  ctx.warn(`A real run would stop here: ${problem}`);
}

async function checkData(ctx: Ctx): Promise<void> {
  const { dataDisk, dataDir, configDir } = ctx.config.server;
  const paths = serverPaths(ctx.config);
  if (restoreFailed()) throw new Error('the restore failed; fix it, or start fresh with `setup --skip restore`');
  const relative = [dataDir, configDir, ...Object.values(paths)].find((d) => !isAbsolute(d));
  if (relative) throw new Error(`server folders must be absolute or ~/ paths: ${relative}`);
  if (dataDisk && (await mountedUuid(ctx, dataDir))?.toLowerCase() !== dataDisk.toLowerCase()) {
    refuse(ctx, `the data disk (server.dataDisk) is not mounted on ${dataDir}; run \`setup --only disk\``);
  }
  const { movies, series, books, music, downloads, new: incoming, share_dir } = paths;
  const needed = [movies, series, books, music, downloads, incoming, ...(serverProfiles(ctx.config).includes('sharer') ? [share_dir] : [])];
  const missing = needed.filter((d) => !exists(d));
  if (missing.length) refuse(ctx, `missing folders: ${missing.join(', ')}; run \`setup --only disk\``);
}

async function enableDocker(ctx: Ctx): Promise<string> {
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', 'docker']);
  const user = userInfo().username;
  const groups = await ctx.sh.capture('id', ['-nG', user]);
  if (groups.stdout.trim().split(/\s+/).includes('docker')) return 'enabled';
  await ctx.sh.run('sudo', ['-A', 'usermod', '-aG', 'docker', user]);
  return `${user} added to the docker group (active at the next login)`;
}

/** `up` would recreate, or fail on, a container of the same name that another stack owns. Nothing is removed. */
async function checkContainers(ctx: Ctx, enabled: string[]): Promise<void> {
  const [cmd, prefix] = await docker(ctx);
  const label = (name: string) => `{{.Label "com.docker.compose.${name}"}}`;
  const list = await ctx.sh.capture(cmd, [...prefix, 'ps', '-a', '--format', `{{.Names}}\t${label('project')}\t${label('project.config_files')}`]);
  if (!list.ok) return refuse(ctx, 'could not list the existing containers');
  const names = new Set(containerNames(readText(composeFile(ctx)) ?? '', enabled));
  const foreign = list.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([name, project, file]) => names.has(name!) && (project !== PROJECT || file !== composeFile(ctx)))
    .map(([name, project, file]) => `${name} (${project ? `project ${project}, ${file}` : 'not from compose'})`);
  if (foreign.length) {
    throw new Error(`containers with these names already exist, from another stack: ${foreign.join('; ')}. Stop and remove them yourself, then run \`setup --only stack\``);
  }
}

/** `owner/name` and GitHub SSH addresses over HTTPS, where gh can authenticate */
export const cloneUrl = (repo: string) =>
  /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}.git` : repo.replace(/^(ssh:\/\/)?git@github\.com[:/]/, 'https://github.com/');

async function sharerSource(ctx: Ctx, progress: (m: string) => void): Promise<string> {
  if (!exists(join(SHARER_SRC, '.git'))) {
    await git(ctx, ['clone', '--progress', cloneUrl(ctx.config.server.sharerRepo), SHARER_SRC], progress);
    return 'cloned';
  }
  try {
    await git(ctx, ['-C', SHARER_SRC, 'pull', '--ff-only', '--quiet'], progress);
    return 'up to date';
  } catch {
    ctx.warn(`Could not fast-forward ${SHARER_SRC}; building it as it is.`);
    return 'left as it is';
  }
}

async function lanIp(ctx: Ctx): Promise<string | undefined> {
  const r = await ctx.sh.capture('ip', ['-4', '-j', 'route', 'get', '1.1.1.1']);
  return r.ok ? (JSON.parse(r.stdout || '[]') as { prefsrc?: string }[])[0]?.prefsrc : undefined;
}

async function writeEnv(ctx: Ctx, enabled: string[]): Promise<string> {
  const { uid, gid } = userInfo();
  const ip = await lanIp(ctx);
  if (!ip) refuse(ctx, 'no LAN address found (`ip route get 1.1.1.1`)');
  const render = await ctx.sh.capture('getent', ['group', 'render']);
  const device = '/dev/dri/renderD128';
  const host = {
    uid,
    gid,
    lanIp: ip ?? '',
    // group_add needs a number: without a render group, the user's own adds nothing
    renderGid: Number(render.stdout.split(':')[2] || gid),
    // Compose fails on an absent device; /dev/null stands in on machines without a GPU
    renderDevice: exists(device) ? device : '/dev/null',
  };

  const secrets = serverSecrets(ctx);
  const changed = await ctx.sh.capture('git', ['status', '--porcelain', '--', SERVER_SECRETS], { cwd: PRIVATE_DIR });
  if (changed.ok && changed.stdout.trim()) {
    // Commits the whole private repo, as the daily sync does
    await pushPrivate(ctx.sh, { dryRun: ctx.dryRun });
    const unpushed = await ctx.sh.capture('git', ['rev-list', '--count', '@{u}..HEAD'], { cwd: PRIVATE_DIR });
    if (!ctx.dryRun && unpushed.stdout.trim() !== '0') ctx.warn(`The new server secrets are not pushed yet: push ${PRIVATE_DIR}.`);
  }

  const path = envFile(ctx);
  if (!ctx.dryRun) {
    // It holds secrets: 0600 before anything is written to it
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '', { flag: 'a', mode: 0o600 });
    chmodSync(path, 0o600);
  }
  const server = { ...ctx.config.server, profiles: enabled.join(',') };
  return writeFile(ctx, path, serverEnv({ ...ctx.config, server }, host, secrets), 0o600);
}

async function configFolders(ctx: Ctx, enabled: string[]): Promise<string> {
  const { configDir } = ctx.config.server;
  const sftpgo = join(configDir, 'sftpgo');
  const missing = missingDirs(enabled.flatMap((p) => CONFIG_DIRS[p] ?? []).map((d) => join(configDir, d)));
  if (!missing.length) return 'all there';
  const { uid, gid } = userInfo();
  // Only missing paths are listed: `install -d` would change the owner and mode of an existing one
  const own = missing.filter((d) => d !== sftpgo);
  if (own.length) await ctx.sh.run('sudo', ['-A', 'install', '-d', '-o', String(uid), '-g', String(gid), ...own]);
  if (missing.includes(sftpgo)) await ctx.sh.run('sudo', ['-A', 'install', '-d', '-o', String(SFTPGO_UID), '-g', String(SFTPGO_UID), sftpgo]);
  return `${plural(missing.length, 'folder')} created`;
}

/** A root-owned generated file; returns whether it had to be written */
export async function rootFile(ctx: Ctx, path: string, content: string, mode = '644'): Promise<boolean> {
  if (readText(path) === content) return false;
  await ctx.sh.run('sudo', ['-A', 'mkdir', '-p', dirname(path)]);
  await ctx.sh.run('sudo', ['-A', 'dd', `of=${path}`, 'status=none'], { input: content });
  await ctx.sh.run('sudo', ['-A', 'chmod', mode, path]);
  return true;
}

async function nonlocalBind(ctx: Ctx): Promise<string> {
  await rootFile(ctx, SYSCTL, NONLOCAL_BIND);
  // Always applied: an earlier run may have written the file and failed here
  await ctx.sh.run('sudo', ['-A', 'sysctl', '-q', '-p', SYSCTL]);
  return 'net.ipv4.ip_nonlocal_bind=1';
}

const resolvConf = () => {
  try {
    return readlinkSync('/etc/resolv.conf');
  } catch {
    return '';
  }
};

/** Turn off systemd-resolved's listener on port 53, keeping the host's own DNS working */
async function freePort53(ctx: Ctx): Promise<string> {
  if (!(await ctx.sh.ok('systemctl', ['is-active', 'systemd-resolved']))) return 'systemd-resolved not running';
  const listening = (await ctx.sh.capture('ss', ['-Hlntu', 'sport = :53'])).stdout.includes('127.0.0.53');
  const usesStub = resolvConf().endsWith('stub-resolv.conf') || /^nameserver 127\.0\.0\.53$/m.test(readText('/etc/resolv.conf') ?? '');
  if (!listening && !usesStub) return 'port 53 is free';
  await rootFile(ctx, RESOLVED, NO_STUB);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'restart', 'systemd-resolved']);
  if (usesStub) {
    await ctx.sh.run('sudo', ['-A', 'cp', '-P', '--remove-destination', '/etc/resolv.conf', '/etc/resolv.conf.setthemacup']);
    await ctx.sh.run('sudo', ['-A', 'ln', '-sfn', '/run/systemd/resolve/resolv.conf', '/etc/resolv.conf']);
  }
  return 'stub listener off';
}

/** ghcr.io (behind lscr.io too) throttles a burst of pulls for an instant, and compose gives up at once */
export async function retryThrottled<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let left = tries - 1; ; left--) {
    try {
      return await fn();
    } catch (err) {
      if (!left || !/retry-after|toomanyrequests/i.test((err as Error).message)) throw err;
    }
  }
}

async function up(ctx: Ctx, enabled: string[], progress: (m: string) => void): Promise<string> {
  const [cmd, prefix] = await docker(ctx);
  // --build: a pulled sharer checkout would otherwise keep running the old image
  const build = enabled.includes('sharer') ? ['--build'] : [];
  await retryThrottled(() =>
    ctx.sh.run(cmd, [...prefix, 'compose', '-p', PROJECT, '--env-file', envFile(ctx), '-f', composeFile(ctx), 'up', '-d', ...build], {
      // The shell's variables beat the env file's
      env: { COMPOSE_PROFILES: undefined },
      onLine: progress,
    }),
  );
  return enabled.join(', ');
}

async function pruneTimer(ctx: Ctx): Promise<string> {
  let changed = false;
  for (const [name, content] of Object.entries(PRUNE_UNITS)) changed = (await rootFile(ctx, `/etc/systemd/system/${name}`, content)) || changed;
  if (changed) await ctx.sh.run('sudo', ['-A', 'systemctl', 'daemon-reload']);
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', `${PRUNE}.timer`]);
  return 'weekly';
}

export const stack: Step = {
  id: 'stack',
  platforms: ['linux'],
  title: 'Server stack',
  summary: 'Docker and the home server containers from server/compose.yml',
  details: [
    'Stops if the data disk is not mounted, the media folders are missing, or another stack owns a container of the same name',
    'Enables Docker and adds you to the `docker` group',
    'Writes `~/.local/state/setthemacup/server.env` (0600); new secrets are saved and pushed to the private repo',
    'Clones or fast-forwards `server.sharerRepo` (without it, the `sharer` profile is left out) and creates missing config folders',
    'Sets `ip_nonlocal_bind`; with `infra`, frees port 53 from systemd-resolved',
    '`docker compose up -d` for the profiles in `server.profiles`, and a weekly prune of unused images',
  ],

  async check(ctx) {
    const todo: string[] = [];
    if (!(await ctx.sh.ok('systemctl', ['is-enabled', 'docker']))) todo.push('docker');
    if (!exists(envFile(ctx))) todo.push('env file');
    // Without the docker group there is no asking without sudo
    const running = await ctx.sh.capture('docker', ['ps', '-q', '--filter', `label=com.docker.compose.project.config_files=${composeFile(ctx)}`]);
    if (running.ok && !running.stdout.trim()) todo.push('stack not running');
    if (!(await ctx.sh.ok('systemctl', ['is-enabled', `${PRUNE}.timer`]))) todo.push('prune timer');
    if (!todo.length) return { state: 'done', detail: running.ok ? 'running' : 'set up' };
    return { state: todo.includes('env file') ? 'missing' : 'partial', detail: todo.join(', ') };
  },

  async run(ctx) {
    const enabled = serverProfiles(ctx.config);
    if (!(await ctx.task('Data disk and folders', () => checkData(ctx)))) return;
    if (!(await ctx.task('Docker', () => enableDocker(ctx)))) return;
    if (!ctx.config.server.sharerRepo && ctx.config.server.profiles.split(',').some((p) => p.trim() === 'sharer')) {
      ctx.warn('server.sharerRepo is empty: leaving out the sharer profile.');
    }
    if (!(await ctx.task('Existing containers', () => checkContainers(ctx, enabled)))) return;
    if (enabled.includes('sharer') && !(await ctx.task('Sharer source', (progress) => sharerSource(ctx, progress)))) return;
    if (!(await ctx.task('Env file', () => writeEnv(ctx, enabled)))) return;
    if (!(await ctx.task('Config folders', () => configFolders(ctx, enabled)))) return;
    if (!(await ctx.task('Allow binding the LAN IP early', () => nonlocalBind(ctx)))) return;
    if (enabled.includes('infra') && !(await ctx.task('Free port 53', () => freePort53(ctx)))) return;
    if (!(await ctx.task('Start the stack', (progress) => up(ctx, enabled, progress)))) return;
    await ctx.task('Weekly image prune', () => pruneTimer(ctx));
  },

  async nextSteps(ctx) {
    const host = (await lanIp(ctx)) ?? '<server ip>';
    const enabled = serverProfiles(ctx.config);
    const steps = URLS.filter(([profile]) => enabled.includes(profile)).map(([, name, scheme, port]) => `${name}: ${scheme}://${host}:${port}`);
    if (enabled.includes('sharer')) {
      steps.push(`Sharer: the tailnet address from \`tailscale serve status\`; user admin, password in ${SERVER_SECRETS}`);
    }
    steps.push('Log in again so `docker` works without sudo');
    return steps;
  },
};
