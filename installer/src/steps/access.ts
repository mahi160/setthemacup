import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { exists, plural, readText, writeFile } from '../lib/fs.ts';
import type { Ctx, Step } from '../types.ts';

/** sshd takes the first value it reads: this must sort before other drop-ins (cloud-init's 50-) */
const DROPIN = '/etc/ssh/sshd_config.d/00-keys-only.conf';
const KEYS_ONLY = '# Written by setthemacup\nPasswordAuthentication no\nPermitRootLogin no\n';

/** A Match block beats the global keys-only setting, for Tailscale's addresses alone */
const TAILNET = '/etc/ssh/sshd_config.d/90-tailscale-password.conf';
const TAILNET_PASSWORDS = 'Match Address 100.64.0.0/10,fd7a:115c:a1e0::/48\n    PasswordAuthentication yes\n';

/** Accepted key types and how many fields their blob has. No ssh-dss: sshd refuses it. */
const KEY_FIELDS: Record<string, number> = {
  'ssh-ed25519': 2,
  'ssh-rsa': 3,
  'ecdsa-sha2-nistp256': 3,
  'ecdsa-sha2-nistp384': 3,
  'ecdsa-sha2-nistp521': 3,
  'sk-ssh-ed25519@openssh.com': 3,
  'sk-ecdsa-sha2-nistp256@openssh.com': 4,
};

/**
 * The base64 part of a whole, well-formed public key line; undefined otherwise.
 * A line with options (`from=`, `command=`) doesn't count: it may not give a login.
 */
export function keyBlob(line: string): string | undefined {
  const [type = '', data] = line.trim().split(/\s+/);
  if (!Object.hasOwn(KEY_FIELDS, type) || !data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  const blob = Buffer.from(data, 'base64');
  const fields: string[] = [];
  let at = 0;
  while (at + 4 <= blob.length) {
    const length = blob.readUInt32BE(at);
    if (at + 4 + length > blob.length) return;
    fields.push(blob.toString('latin1', at + 4, at + 4 + length));
    at += 4 + length;
  }
  return at === blob.length && fields.length === KEY_FIELDS[type] && fields[0] === type ? data : undefined;
}

/** Why `sshd -T` output would not let a key in once passwords are off; undefined when it would */
function effectiveProblem(output: string, home: string): string | undefined {
  const settings = new Map(output.split('\n').map((l) => [l.split(' ')[0]!.toLowerCase(), l.slice(l.indexOf(' ') + 1).trim()]));
  const files = settings.get('authorizedkeysfile')?.split(' ') ?? [];
  const methods = settings.get('authenticationmethods')?.split(' ') ?? ['any'];
  if (settings.get('passwordauthentication') !== 'no') return 'another sshd config file sets PasswordAuthentication first';
  if (settings.get('pubkeyauthentication') !== 'yes') return 'sshd has public key login off';
  if (!files.some((f) => ['.ssh/authorized_keys', '%h/.ssh/authorized_keys', join(home, '.ssh/authorized_keys')].includes(f))) return 'sshd does not read ~/.ssh/authorized_keys';
  if (!methods.some((m) => m === 'any' || m === 'publickey')) return 'sshd requires more than a key (AuthenticationMethods)';
  return undefined;
}

const authorizedKeys = (ctx: Ctx) => join(ctx.home, '.ssh/authorized_keys');

/** This machine's own public keys: they can't be how you log in to it */
function ownKeys(ctx: Ctx): Set<string | undefined> {
  const dir = join(ctx.home, '.ssh');
  const files = exists(dir) ? readdirSync(dir).filter((f) => f.endsWith('.pub')) : [];
  return new Set(files.map((f) => keyBlob(readText(join(dir, f)) ?? '')));
}

/** Why password login must stay on; undefined when it is safe to turn off */
function lockoutRisk(ctx: Ctx, keys: string): string | undefined {
  const own = ownKeys(ctx);
  if (!keys.split('\n').some((line) => keyBlob(line) && !own.has(keyBlob(line)))) return 'authorized_keys has no key from another machine';
  const { uid } = userInfo();
  if (uid === 0) return 'running as root, and root login would be turned off';
  if (ctx.dryRun) return undefined;
  // sshd (StrictModes) ignores keys that others could have written
  const unsafe = [ctx.home, join(ctx.home, '.ssh'), authorizedKeys(ctx)].find((path) => {
    const s = statSync(path);
    return s.mode & 0o022 || (s.uid !== uid && s.uid !== 0);
  });
  return unsafe ? `sshd would ignore the keys: ${unsafe} is writable by others or owned by another user` : undefined;
}

/** Add the GitHub keys that are missing; returns authorized_keys as it is (or, in a dry run, would be) */
async function addGithubKeys(ctx: Ctx): Promise<{ added: number; content: string; skipped?: string }> {
  const content = readText(authorizedKeys(ctx)) ?? '';
  // Only the account you logged in to: a name from a config file could let its owner's keys in
  const login = await ctx.sh.capture('gh', ['api', 'user', '--jq', '.login']);
  const user = login.stdout.trim();
  if (!login.ok || !/^[a-z\d][a-z\d-]{0,38}$/i.test(user)) return { added: 0, content, skipped: 'not logged in to GitHub' };
  const url = `https://github.com/${user}.keys`;
  const r = await ctx.sh.capture('curl', ['-fsSL', '--max-time', '30', url]);
  if (!r.ok) throw new Error(`could not fetch ${url}`);
  const lines = r.stdout.split('\n').map((l) => l.trim());
  const added = lines.filter((line) => keyBlob(line) && !content.includes(keyBlob(line)!));
  if (!added.length) return { added: 0, content };
  const next = `${content}${content && !content.endsWith('\n') ? '\n' : ''}${added.join('\n')}\n`;
  if (!ctx.dryRun) mkdirSync(join(ctx.home, '.ssh'), { recursive: true, mode: 0o700 });
  writeFile(ctx, authorizedKeys(ctx), next, 0o600);
  return { added: added.length, content: next };
}

/** Write the drop-in and reload sshd; on any failure remove it, so password login stays */
async function keysOnly(ctx: Ctx): Promise<void> {
  try {
    await ctx.sh.run('sudo', ['-A', 'dd', `of=${DROPIN}`, 'status=none'], { input: KEYS_ONLY });
    await ctx.sh.run('sudo', ['-A', 'chmod', '644', DROPIN]);
    await ctx.sh.run('sudo', ['-A', 'sshd', '-t']);
    const effective = await ctx.sh.run('sudo', ['-A', 'sshd', '-T', '-C', `user=${userInfo().username},host=localhost,addr=127.0.0.1`]);
    const problem = ctx.dryRun ? undefined : effectiveProblem(effective.stdout, ctx.home);
    if (problem) throw new Error(problem);
    await ctx.sh.run('sudo', ['-A', 'systemctl', 'reload', 'sshd']);
  } catch (err) {
    await ctx.sh.run('sudo', ['-A', 'rm', '-f', DROPIN], { allowFail: true });
    throw err;
  }
}

/** Read through the shell, so tests don't see this machine's files; the file is world readable */
const tailnetRule = async (ctx: Ctx) => (await ctx.sh.capture('cat', [TAILNET])).stdout === TAILNET_PASSWORDS;

async function tailnetPasswords(ctx: Ctx): Promise<string> {
  const wanted = ctx.config.server.tailnetPasswords;
  if (wanted === (await tailnetRule(ctx))) return wanted ? 'allowed over Tailscale' : 'off';
  const remove = () => ctx.sh.run('sudo', ['-A', 'rm', '-f', TAILNET], { allowFail: true });
  if (!wanted) await remove();
  else {
    try {
      await ctx.sh.run('sudo', ['-A', 'dd', `of=${TAILNET}`, 'status=none'], { input: TAILNET_PASSWORDS });
      await ctx.sh.run('sudo', ['-A', 'chmod', '644', TAILNET]);
      await ctx.sh.run('sudo', ['-A', 'sshd', '-t']);
    } catch (err) {
      await remove();
      throw err;
    }
  }
  await ctx.sh.run('sudo', ['-A', 'systemctl', 'reload', 'sshd']);
  return wanted ? 'allowed over Tailscale' : 'off';
}

async function loggedIn(ctx: Ctx): Promise<boolean> {
  const r = await ctx.sh.capture('tailscale', ['status', '--json']);
  return r.ok && ['Running', 'Stopped', 'Starting', 'NeedsMachineAuth'].includes(JSON.parse(r.stdout).BackendState);
}

export const access: Step = {
  id: 'access',
  platforms: ['linux'],
  title: 'Tailscale + SSH',
  summary: 'Tailscale login, SSH server with your GitHub keys, password login off',
  details: [
    'Enables `sshd` and `tailscaled`; runs `tailscale up` if logged out (prints a URL)',
    'Adds the keys of the GitHub account you logged in to (`github.com/<login>.keys`) to `authorized_keys`, removing none',
    'Turns password and root SSH login off, only when `authorized_keys` has a key from another machine',
    'With `server.tailnetPasswords`: password login stays allowed from Tailscale addresses only',
  ],

  async check(ctx) {
    const todo: string[] = [];
    if (!(await ctx.sh.ok('systemctl', ['is-enabled', 'sshd', 'tailscaled']))) todo.push('services');
    if (!(await loggedIn(ctx))) todo.push('tailscale login');
    if (readText(DROPIN) !== KEYS_ONLY) todo.push('password login still on');
    const tailnet = ctx.config.server.tailnetPasswords;
    if ((await tailnetRule(ctx)) !== tailnet) todo.push('Tailscale password rule');
    if (!todo.length) return { state: 'done', detail: tailnet ? 'keys, passwords over Tailscale' : 'keys only' };
    return { state: todo.length === 3 ? 'missing' : 'partial', detail: todo.join(', ') };
  },

  async prepare(ctx) {
    await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', 'tailscaled']);
    if (await loggedIn(ctx)) return;
    if (ctx.yes && !ctx.dryRun) return ctx.warn('Tailscale login needs you; skipped under --yes. Run `sudo tailscale up`.');
    await ctx.interactive('Log in to Tailscale: open the URL on any device', () => ctx.sh.run('sudo', ['-A', 'tailscale', 'up'], { interactive: true }));
  },

  async run(ctx) {
    await ctx.task('Enable sshd and tailscaled', async () => {
      await ctx.sh.run('sudo', ['-A', 'systemctl', 'enable', '--now', 'sshd', 'tailscaled']);
    });

    let planned: string | undefined;
    await ctx.task('SSH keys from GitHub', async () => {
      const { added, content, skipped } = await addGithubKeys(ctx);
      planned = content;
      if (skipped) return `skipped: ${skipped}`;
      return added ? `${plural(added, 'key')} added` : 'nothing to add';
    });

    await ctx.task('SSH: keys only', async () => {
      // A dry run wrote no keys, so judge what it would have written
      const keys = (ctx.dryRun ? planned : undefined) ?? readText(authorizedKeys(ctx)) ?? '';
      const risk = lockoutRisk(ctx, keys);
      if (risk) {
        ctx.warn(`SSH password login not changed: ${risk}.`);
        return 'not changed';
      }
      await keysOnly(ctx);
      return 'password login off';
    });
    await ctx.task('SSH: passwords over Tailscale', () => tailnetPasswords(ctx));
  },

  async nextSteps(ctx) {
    const steps = (await loggedIn(ctx)) ? [] : ['Log in to Tailscale: `sudo tailscale up`, then `setup --only access`'];
    steps.push('Before closing this session, check that a new SSH login with your key works');
    return steps;
  },
};
