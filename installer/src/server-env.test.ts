import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from './lib/config.ts';
import { SHARER_SRC, serverEnv, serverSecrets } from './lib/server-env.ts';
import type { Ctx } from './types.ts';

const REPO = join(import.meta.dirname, '../..');
const HOST = { uid: 1001, gid: 1002, lanIp: '192.0.2.10', renderGid: 989 };
const SECRETS = { ADMIN_PASSWORD: 'pw', SESSION_SECRET: 'session' };
const noDocker = spawnSync('docker', ['compose', 'version']).status === 0 ? false : 'docker compose not available';

const config = (server?: Record<string, string>) => {
  const file = join(mkdtempSync(join(tmpdir(), 'srv-')), 'c.json');
  writeFileSync(file, JSON.stringify(server ? { server } : {}));
  return loadConfig(REPO, [file], '/h');
};
const parse = (text: string) => Object.fromEntries([...text.matchAll(/^(\w+)="(.*)"$/gm)].map((m) => [m[1], m[2]]));

test('server env: defaults', () => {
  assert.deepEqual(parse(serverEnv(config(), HOST, SECRETS)), {
    config: '/h/docker',
    movies: '/mnt/data/Media/Movies',
    series: '/mnt/data/Media/Series',
    books: '/mnt/data/Media/Books',
    music: '/mnt/data/Media/Music',
    downloads: '/mnt/data/Downloads/Downloads',
    new: '/mnt/data/Downloads/New',
    media: '/mnt/data/Media',
    share_dir: '/mnt/data/Share',
    backup_dir: '/mnt/data/Backup/homelab',
    server_ip: '192.0.2.10',
    tz: 'UTC',
    puid: '1001',
    pgid: '1002',
    gpu_render_device: '/dev/dri/renderD128',
    gpu_render_group: '989',
    sharer_src: SHARER_SRC,
    COMPOSE_PROFILES: 'media,arr,books,ai,infra,files,sharer',
    ...SECRETS,
  });
});

test('server env: overrides', () => {
  const env = parse(serverEnv(config({ dataDir: '/d', configDir: '~/c', shareDir: '/s', timezone: 'Europe/Paris', profiles: 'arr' }), HOST, SECRETS));
  assert.equal(env.config, '/h/c');
  assert.equal(env.movies, '/d/Media/Movies');
  assert.equal(env.backup_dir, '/d/Backup/homelab');
  assert.equal(env.share_dir, '/s');
  assert.equal(env.tz, 'Europe/Paris');
  assert.equal(env.COMPOSE_PROFILES, 'arr');
  assert.equal(parse(serverEnv(config({ backupDir: '/b' }), HOST, SECRETS)).backup_dir, '/b');
});

test('server config: unknown keys are rejected', () => {
  assert.throws(() => config({ dataDirectory: '/d' }), /unknown key server\.dataDirectory/);
});

const secretsCtx = (dryRun: boolean) => {
  const logged: string[] = [];
  return { logged, ctx: { dryRun, log: { write: (s: string) => logged.push(s) } } as unknown as Ctx };
};

test('server secrets: generated once, kept, 0600 and never logged', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'srv-')), 'private/server-secrets.env');
  const { ctx, logged } = secretsCtx(false);
  const first = serverSecrets(ctx, path);
  assert.ok(first.ADMIN_PASSWORD.length >= 20 && first.SESSION_SECRET.length === 64);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const written = readFileSync(path, 'utf8');
  chmodSync(path, 0o644);
  assert.deepEqual(serverSecrets(ctx, path), first);
  assert.equal(readFileSync(path, 'utf8'), written);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  for (const value of Object.values(first)) assert.ok(!logged.join('\n').includes(value));
});

test('server secrets: only the missing one is added', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'srv-')), 'server-secrets.env');
  writeFileSync(path, "ADMIN_PASSWORD='mine $1'");
  const secrets = serverSecrets(secretsCtx(false).ctx, path);
  assert.equal(secrets.ADMIN_PASSWORD, 'mine $1');
  assert.deepEqual(serverSecrets(secretsCtx(false).ctx, path), secrets);
});

test('server secrets: dry run writes nothing', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'srv-')), 'server-secrets.env');
  serverSecrets(secretsCtx(true).ctx, path);
  assert.ok(!existsSync(path));
});

const compose = (envFile: string, file: string, args: string[], profiles?: string) =>
  execFileSync('docker', ['compose', '--env-file', envFile, '-f', file, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // The shell's variables beat the env file's, so none are inherited
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...(profiles ? { COMPOSE_PROFILES: profiles } : {}) },
  });

test('compose: valid as a whole and with each profile alone', { skip: noDocker }, () => {
  const file = join(REPO, 'server/compose.yml');
  const example = join(REPO, 'server/env.example');
  const services: Record<string, string> = {
    media: 'jellyfin',
    arr: 'bazarr flaresolverr prowlarr radarr sonarr transmission',
    books: 'calibre calibre-web',
    ai: 'ollama ollama-webui',
    infra: 'adguardhome portainer watchtower',
    files: 'sftpgo',
    sharer: 'sharer',
  };
  compose(example, file, ['config', '-q']);
  for (const [profile, names] of Object.entries(services)) {
    compose(example, file, ['config', '-q'], profile);
    assert.equal(compose(example, file, ['config', '--services'], profile).trim().split('\n').sort().join(' '), names);
  }
});

test('compose: each service sees only the data folders its job needs', { skip: noDocker }, () => {
  const file = join(REPO, 'server/compose.yml');
  const out = JSON.parse(compose(join(REPO, 'server/env.example'), file, ['config', '--format', 'json']));
  const root = '/srv/example/data/';
  const seen: Record<string, string> = {};
  for (const [name, service] of Object.entries<{ volumes?: { source: string; read_only?: boolean }[] }>(out.services)) {
    const data = (service.volumes ?? []).filter((v) => `${v.source}/`.startsWith(root));
    if (data.length) seen[name] = data.map((v) => `${v.source.slice(root.length)}${v.read_only ? ':ro' : ''}`).sort().join(' ');
  }
  assert.deepEqual(seen, {
    bazarr: 'Downloads/New Media/Movies Media/Series',
    calibre: 'Media/Books',
    'calibre-web': 'Media/Books',
    // Writable: it saves metadata and subtitles next to the media
    jellyfin: 'Downloads/New Media/Movies Media/Series',
    radarr: 'Downloads/Downloads Downloads/New Media/Movies',
    sftpgo: 'Media:ro',
    sharer: 'Share:ro',
    sonarr: 'Downloads/Downloads Downloads/New Media/Series',
    transmission: 'Downloads/Downloads',
  });
});

test('compose: env values with spaces, $, # and quotes arrive unchanged', { skip: noDocker }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'srv-'));
  const value = `a b $HOME \${x} $$ # "q" 'r' \\n \\' end\\`;
  const envFile = join(dir, 'server.env');
  writeFileSync(envFile, serverEnv(config({ timezone: value, dataDir: '/d a$b #c' }), HOST, { ADMIN_PASSWORD: value, SESSION_SECRET: value }));
  const out = JSON.parse(compose(envFile, join(REPO, 'server/compose.yml'), ['config', '--format', 'json']));
  // `config` prints a literal $ as $$
  const printed = value.replaceAll('$', () => '$$');
  const { environment, volumes } = out.services.sharer;
  assert.equal(environment.ADMIN_PASSWORD, printed);
  assert.equal(environment.SESSION_SECRET, printed);
  assert.equal(out.services.sonarr.environment.TZ, printed);
  assert.equal(volumes[0].source, '/d a$$b #c/Share');
});
