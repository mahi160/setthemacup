import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from './lib/config.ts';
import { serverEnv, serverProfiles } from './lib/server-env.ts';

const REPO = join(import.meta.dirname, '../..');
const HOST = { uid: 1001, gid: 1002, lanIp: '192.0.2.10', renderGid: 989 };
const noDocker = spawnSync('docker', ['compose', 'version']).status === 0 ? false : 'docker compose not available';

const config = (server?: Record<string, string>) => {
  const file = join(mkdtempSync(join(tmpdir(), 'srv-')), 'c.json');
  writeFileSync(file, JSON.stringify(server ? { server } : {}));
  return loadConfig(REPO, [file], '/h');
};
const parse = (text: string) => Object.fromEntries([...text.matchAll(/^(\w+)="(.*)"$/gm)].map((m) => [m[1], m[2]]));

test('server env: defaults', () => {
  assert.deepEqual(parse(serverEnv(config(), HOST)), {
    config: '/h/docker',
    movies: '/mnt/data/Media/Movies',
    series: '/mnt/data/Media/Series',
    books: '/mnt/data/Media/Books',
    music: '/mnt/data/Media/Music',
    downloads: '/mnt/data/Downloads/Downloads',
    new: '/mnt/data/Downloads/New',
    media: '/mnt/data/Media',
    backup_dir: '/mnt/data/Backup/homelab',
    server_ip: '192.0.2.10',
    tz: 'UTC',
    puid: '1001',
    pgid: '1002',
    gpu_render_device: '/dev/dri/renderD128',
    gpu_render_group: '989',
    COMPOSE_PROFILES: 'media,arr,books,ai,infra,files',
  });
});

test('server env: overrides', () => {
  const env = parse(serverEnv(config({ dataDir: '/d', configDir: '~/c', timezone: 'Europe/Paris', profiles: 'arr' }), HOST));
  assert.equal(env.config, '/h/c');
  assert.equal(env.movies, '/d/Media/Movies');
  assert.equal(env.backup_dir, '/d/Backup/homelab');
  assert.equal(env.tz, 'Europe/Paris');
  assert.equal(env.COMPOSE_PROFILES, 'arr');
  assert.equal(parse(serverEnv(config({ backupDir: '/b' }), HOST)).backup_dir, '/b');
});

test('server config: unknown keys are rejected', () => {
  assert.throws(() => config({ dataDirectory: '/d' }), /unknown key server\.dataDirectory/);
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
    sonarr: 'Downloads/Downloads Downloads/New Media/Series',
    transmission: 'Downloads/Downloads',
  });
});

test('compose: env values with spaces, $, # and quotes arrive unchanged', { skip: noDocker }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'srv-'));
  const value = `a b $HOME \${x} $$ # "q" 'r' \\n \\' end\\`;
  const envFile = join(dir, 'server.env');
  writeFileSync(envFile, serverEnv(config({ timezone: value, dataDir: '/d a$b #c' }), HOST));
  const out = JSON.parse(compose(envFile, join(REPO, 'server/compose.yml'), ['config', '--format', 'json']));
  // `config` prints a literal $ as $$
  const printed = value.replaceAll('$', () => '$$');
  assert.equal(out.services.sonarr.environment.TZ, printed);
  assert.equal(out.services.sftpgo.volumes[1].source, '/d a$$b #c/Media');
});
