import * as p from '@clack/prompts';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PRIVATE_CONFIG, type Config } from '../lib/config.ts';
import { exists, readText } from '../lib/fs.ts';
import { commitPrivate } from '../lib/sync.ts';
import type { Ctx, Step } from '../types.ts';
import { catchUpPersonal } from './system.ts';

/** The keys of config.json's `server` section that are asked for */
export type Answers = Pick<Config['server'], 'dataDir' | 'dataDisk' | 'profiles' | 'sharerRepo' | 'timezone' | 'ntfyUrl' | 'personal'>;

const PROFILES: Record<string, string> = {
  media: 'Jellyfin',
  arr: 'Transmission, Prowlarr, Radarr, Sonarr, Bazarr',
  books: 'Calibre, Calibre-Web',
  ai: 'Ollama, Open WebUI',
  infra: 'AdGuard, Portainer',
  files: 'SFTPGo',
  sharer: 'file sharing over Tailscale, built from your own repo',
};

/** Why an answer is refused; empty when it is fine */
export const problems = {
  dataDir: (v: string) => (/^~?\/[^\n]*[^/\n][^\n]*$/.test(v) ? undefined : 'An absolute or ~/ path, not /'),
  sharerRepo: (v: string) => (!v || /^([\w.-]+\/[\w.-]+|(https:\/\/|ssh:\/\/|git@)\S+)$/.test(v) ? undefined : 'owner/name or a git URL, or empty'),
  timezone: (v: string) => {
    const zone = join('/usr/share/zoneinfo', v);
    return /^[\w+/-]+$/.test(v) && exists(zone) && statSync(zone).isFile() ? undefined : 'A zone such as Europe/London or UTC';
  },
  // As strict as the Monitoring step
  ntfyUrl: (v: string) => (!v || /^https?:\/\/[^\s"\\]+$/.test(v) ? undefined : 'An http(s) URL, or empty'),
};

interface Device {
  uuid: string | null;
  fstype: string | null;
  size: string;
  label: string | null;
  parttype: string | null;
  mountpoints: (string | null)[];
}

const SYSTEM_MOUNT = /^(\/|\[SWAP\]|\/(boot|efi|home|var|usr)(\/.*)?)$/;
/** GPT and MBR types of an EFI system partition */
const EFI = ['c12a7328-f81f-11d2-ba4b-00a0c93ec93b', '0xef'];
const NOT_MOUNTABLE = /^(swap|crypto_LUKS|LVM2_member|linux_raid_member|zfs_member|squashfs|iso9660)$/;

/** Filesystems that can hold the data, from `lsblk -Jl`: never the system's, the boot or swap ones */
export function dataDisks(json: string): { uuid: string; hint: string }[] {
  const devices = (JSON.parse(json || '{}') as { blockdevices?: Device[] }).blockdevices ?? [];
  // By UUID: a filesystem over several devices shows its mount points on one of them only
  const system = new Set(devices.filter((d) => d.mountpoints.some((m) => m && SYSTEM_MOUNT.test(m)) || EFI.includes(d.parttype ?? '')).map((d) => d.uuid));
  const found = new Map<string, string>();
  for (const { uuid, fstype, size, label } of devices) {
    if (uuid && fstype && !NOT_MOUNTABLE.test(fstype) && !system.has(uuid)) found.set(uuid, [size, label, fstype].filter(Boolean).join(' · '));
  }
  return [...found].map(([uuid, hint]) => ({ uuid, hint }));
}

async function answered<T>(prompt: Promise<T>): Promise<Exclude<T, symbol>> {
  const value = await prompt;
  // Stop the whole run: carrying on would set up every service with the defaults
  if (p.isCancel(value)) {
    p.cancel('Setup stopped at the server questions.');
    process.exit(130);
  }
  return value as Exclude<T, symbol>;
}

async function text(message: string, initial: string, problem: (v: string) => string | undefined): Promise<string> {
  const value = await answered(p.text({ message, initialValue: initial, validate: (v) => problem((v ?? '').trim()) }));
  return (value ?? '').trim();
}

async function prompt(ctx: Ctx): Promise<Answers> {
  const dataDir = await text('Data folder (media, downloads, shares, backups)', '/mnt/data', problems.dataDir);
  const lsblk = await ctx.sh.capture('lsblk', ['-Jl', '-o', 'UUID,FSTYPE,SIZE,LABEL,PARTTYPE,MOUNTPOINTS']);
  const dataDisk = await answered(
    p.select({
      message: `Data disk to mount on ${dataDir} (nothing is ever formatted)`,
      options: [
        { value: '', label: 'None', hint: 'the folders stay on the system disk' },
        ...dataDisks(lsblk.stdout).map(({ uuid, hint }) => ({ value: uuid, label: `${hint} · ${uuid}` })),
      ],
      initialValue: '',
    }),
  );
  const names = Object.keys(PROFILES);
  const profiles = await answered(
    p.multiselect({
      message: 'Which services',
      options: names.map((value) => ({ value, label: value, hint: PROFILES[value] })),
      initialValues: names,
      required: true,
    }),
  );
  const sharerRepo = profiles.includes('sharer') ? await text('Sharer source repo, owner/name (empty leaves sharer out)', '', problems.sharerRepo) : '';
  const detected = (await ctx.sh.capture('timedatectl', ['show', '-p', 'Timezone', '--value'])).stdout.trim();
  const timezone = await text('Timezone', detected || 'UTC', problems.timezone);
  const ntfyUrl = await text('ntfy URL for failed backups and disk warnings (optional)', '', problems.ntfyUrl);
  const personal = await ctx.confirm("Also install the author's shell, editor and AI tool settings?", false);
  return { dataDir, dataDisk, profiles: profiles.join(','), sharerRepo, timezone, ntfyUrl, personal };
}

const read = (file: string): Record<string, unknown> => JSON.parse(readText(file) ?? '{}');

/**
 * Ask for the `server` section when the private config.json has none, save it (other keys are kept)
 * and use it for the rest of this run. --dry-run writes nothing.
 */
export async function serverQuestions(ctx: Ctx, file = PRIVATE_CONFIG, ask: (ctx: Ctx) => Promise<Answers> = prompt): Promise<void> {
  if (ctx.yes || 'server' in read(file)) return;
  const answers = await ask(ctx);
  ctx.config.server = { ...ctx.config.server, ...answers, dataDir: answers.dataDir.replace(/^~(?=\/|$)/, ctx.home) };
  if (ctx.dryRun) return;
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...read(file), server: answers }, null, 2)}\n`);
  if (!exists(join(dir, '.git'))) return ctx.warn(`Saved on this machine only: ${dir} is not a git repo.`);
  await ctx.task('Save the server settings to your private repo', async () => {
    await ctx.sh.run('git', ['add', basename(file)], { cwd: dir });
    await commitPrivate(ctx.sh, dir, 'Server settings');
    await ctx.sh.run('git', ['push', '-q'], { cwd: dir });
  });
}

export const serverSettings: Step = {
  id: 'server',
  platforms: ['linux'],
  title: 'Server settings',
  summary: 'Asks for the data folder and disk, services, timezone, ntfy URL and whether to add the author’s settings',
  details: [
    'Only when the private `config.json` has no `server` section, and not under `--yes`; to be asked again, remove the section and run `setup --only server`',
    'Asks: data folder, data disk (an existing filesystem or none; never formatted), services, sharer repo, timezone, ntfy URL, and the author’s shell, editor and AI tool settings (default no, `server.personal`)',
    'Saves the answers to `~/.config/setthemacup/config.json`, keeping other keys, then commits and pushes the private repo',
  ],
  requires: ['git'],

  async check() {
    return 'server' in read(PRIVATE_CONFIG) ? { state: 'done', detail: 'answered' } : { state: 'missing', detail: 'not answered' };
  },

  prepare: (ctx) => serverQuestions(ctx),

  async run(ctx) {
    await ctx.task('Server settings', async () => ('server' in read(PRIVATE_CONFIG) ? 'in the private config.json' : 'none saved: defaults apply'));
    await catchUpPersonal(ctx);
  },
};
