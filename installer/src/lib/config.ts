import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Settings: the repo's public config.json, then the private overlay (same shape) on top.
 * A forker edits config.json; values that must stay private go in the overlay.
 */
export type Config = {
  git: { name: string; email: string };
  work: { dir: string; gitName: string; gitEmail: string; sshKey: string };
  /** SMB shares to auto-mount: name "smb://host/share" */
  smb: Record<string, string>;
  flowd: { journalRemote: string; machine: string; privateJournalVaultDir: string };
  /** Personal extras, off by default: a disabled feature's step, helpers and LaunchAgents are skipped */
  features: { flowd: boolean; vpn: boolean; pokemon: boolean; display: boolean; piNotifyIcon: boolean; claudeTmux: boolean };
  /** Home server (Linux). personal: also set up the repo author's shell, editor and AI tools; dataDisk is a filesystem UUID; empty backupDir means a folder under dataDir, empty ntfyUrl means no messages, empty resticRepo no off-site backup; resticPaths is comma-separated; samba shares dataDir, cockpit adds the web page and VM tools; tailnetPasswords allows SSH passwords from Tailscale. */
  server: {
    personal: boolean;
    dataDir: string;
    dataDisk: string;
    configDir: string;
    backupDir: string;
    timezone: string;
    profiles: string;
    ntfyUrl: string;
    resticRepo: string;
    resticPaths: string;
    samba: boolean;
    cockpit: boolean;
    tailnetPasswords: boolean;
  };
};

export type Feature = keyof Config['features'];

/** Private overlay, cloned from <login>/setthemacup-private. Its values win. */
export const PRIVATE_CONFIG = join(homedir(), '.config/setthemacup/config.json');

/** Every key with its type and default; files may only set keys that exist here. */
const DEFAULTS: Config = {
  git: { name: '', email: '' },
  work: { dir: '~/Documents/Coding/Work', gitName: '', gitEmail: '', sshKey: 'work_ed25519' },
  smb: {},
  flowd: { journalRemote: '', machine: 'macbook', privateJournalVaultDir: '' },
  features: { flowd: false, vpn: false, pokemon: false, display: false, piNotifyIcon: false, claudeTmux: false },
  server: {
    personal: false,
    dataDir: '/mnt/data',
    dataDisk: '',
    configDir: '~/docker',
    backupDir: '',
    timezone: 'UTC',
    profiles: 'media,arr,books,ai,infra,files',
    ntfyUrl: '',
    resticRepo: '',
    resticPaths: '',
    samba: false,
    cockpit: false,
    tailnetPasswords: false,
  },
};

/** Whether this machine gets the author's personal setup: always on macOS, on a server only with server.personal */
export const isPersonal = ({ server }: Config, platform: NodeJS.Platform = process.platform) => platform !== 'linux' || server.personal;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Copy `over` onto `base` (both validated against base's shape); throws on unknown keys or wrong types.
 * An empty object in DEFAULTS is a free-form map of strings.
 */
function merge(base: Record<string, unknown>, over: unknown, file: string, path = ''): Record<string, unknown> {
  if (!isObject(over)) throw new Error(`${file}: ${path || 'top level'} must be an object`);
  const out = { ...base };
  const freeForm = Object.keys(base).length === 0;
  for (const [key, value] of Object.entries(over)) {
    const at = path ? `${path}.${key}` : key;
    if (freeForm) {
      if (typeof value !== 'string') throw new Error(`${file}: ${at} must be a string`);
      out[key] = value;
      continue;
    }
    if (!Object.hasOwn(base, key)) throw new Error(`${file}: unknown key ${at}`);
    const current = base[key];
    if (isObject(current)) out[key] = merge(current, value, file, at);
    else if (typeof value !== typeof current) throw new Error(`${file}: ${at} must be a ${typeof current}`);
    else out[key] = value;
  }
  return out;
}

const expandHome = (v: unknown, home: string): unknown =>
  typeof v === 'string' ? v.replace(/^~(?=\/|$)/, home) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandHome(x, home)])) : v;

/** Load and merge the given files (missing ones are skipped). `~` in values becomes the home dir. */
export function loadConfig(repo: string, files = [join(repo, 'config.json'), PRIVATE_CONFIG], home = homedir()): Config {
  let config: Record<string, unknown> = { ...DEFAULTS };
  for (const file of files) {
    if (!existsSync(file)) continue;
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`${file}: ${(err as Error).message}`);
    }
    config = merge(config, json, file);
  }
  // merge() only ever produces DEFAULTS' shape
  return expandHome(config, home) as Config;
}
