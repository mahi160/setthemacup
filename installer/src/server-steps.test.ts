import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from './lib/config.ts';
import { access, funnelOn, keyBlob } from './steps/access.ts';
import { disk, fstabAddition } from './steps/disk.ts';
import type { Ctx } from './types.ts';

const UUID = '0b1c2d3e-0000-4000-8000-000000000001';
const ENTRY = { uuid: UUID, dir: '/mnt/data', fstype: 'ext4' };
const LINE = `UUID=${UUID} /mnt/data ext4 defaults,nofail 0 2\n`;
const ROOT = '# comment\nUUID=aaaa / ext4 rw 0 1\n';

test('fstab: appends once, with or without a trailing newline', () => {
  assert.equal(fstabAddition(ROOT, ENTRY), LINE);
  assert.equal(fstabAddition(ROOT.trimEnd(), ENTRY), `\n${LINE}`);
  assert.equal(fstabAddition('', ENTRY), LINE);
  assert.equal(fstabAddition(ROOT + LINE, ENTRY), '');
  assert.equal(fstabAddition(`UUID="${UUID}"\t/mnt/data/ auto defaults 0 0`, ENTRY), '');
  assert.equal(fstabAddition('# /dev/sda1 /mnt/data ext4 defaults 0 2\n', ENTRY), LINE);
});

test('fstab: the same mount point from anything else is an error', () => {
  for (const source of ['UUID=ffff', '/dev/sda1', 'LABEL=data', `/dev/disk/by-uuid/${UUID}`]) {
    assert.throws(() => fstabAddition(`${ROOT}${source} /mnt/data ext4 defaults 0 2\n`, ENTRY), /already mounts \/mnt\/data/);
    assert.throws(() => fstabAddition(`${LINE}${source} /mnt/data ext4 defaults 0 2\n`, ENTRY), /already mounts/);
  }
});

test('fstab: spaces in the mount point are escaped and recognised', () => {
  const entry = { ...ENTRY, dir: '/mnt/my data' };
  const added = fstabAddition('', entry);
  assert.ok(added.includes(' /mnt/my\\040data ext4 '));
  assert.equal(fstabAddition(added, entry), '');
  assert.throws(() => fstabAddition('/dev/sdb1 /mnt/my\\040data ext4 defaults 0 2', entry), /already mounts/);
});

const field = (value: string | Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, Buffer.from(value)]);
};
const key = (fill: number) => `ssh-ed25519 ${Buffer.concat([field('ssh-ed25519'), field(Buffer.alloc(32, fill))]).toString('base64')}`;

test('keys: only whole keys without options count', () => {
  assert.ok(keyBlob(`${key(1)} me@laptop`));
  for (const line of ['', '404: Not Found', '<!DOCTYPE html>', 'ssh-ed25519 AAAA', key(1).slice(0, -8), `# ${key(1)}`, `from="10.0.0.1" ${key(1)}`]) {
    assert.equal(keyBlob(line), undefined, line);
  }
});

test('funnel: found in the background and foreground config', () => {
  assert.ok(funnelOn({ AllowFunnel: { 'h:443': true } }));
  assert.ok(funnelOn({ Foreground: { x: { AllowFunnel: { 'h:443': true } } } }));
  assert.ok(!funnelOn({ Web: {}, AllowFunnel: { 'h:443': false } }));
  assert.ok(!funnelOn({}));
});

/** A ctx on a temp home whose commands are only recorded; `reply` fakes their output */
function fake(reply: (command: string) => { ok?: boolean; stdout?: string } = () => ({}), server: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'access-'));
  const file = join(home, 'c.json');
  writeFileSync(file, JSON.stringify({ git: { name: 'someone' }, server: { profiles: '', ...server } }));
  const ran: string[] = [];
  const warnings: string[] = [];
  const failed: string[] = [];
  const exec = (cmd: string, args: string[]) => ({ ok: true, stdout: '', ...reply([cmd, ...args].join(' ')) });
  const ctx = {
    home,
    dryRun: false,
    config: loadConfig(home, [file], home),
    log: { write: () => {} },
    warn: (m: string) => warnings.push(m),
    sh: {
      capture: async (cmd: string, args: string[]) => exec(cmd, args),
      run: async (cmd: string, args: string[]) => {
        ran.push([cmd, ...args].join(' '));
        const result = exec(cmd, args);
        if (!result.ok) throw new Error(`${cmd} failed`);
        return result;
      },
    },
    task: async (title: string, fn: (p: () => void) => Promise<unknown>) => fn(() => {}).then(() => true, (e: Error) => (failed.push(`${title}: ${e.message}`), false)),
  } as unknown as Ctx;
  const keys = join(home, '.ssh/authorized_keys');
  const seed = (name: string, content: string) => {
    mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.ssh', name), content, { mode: 0o600 });
  };
  return { ctx, ran, warnings, failed, keys, seed };
}

const touchesSshd = (ran: string[]) => ran.some((c) => c.includes('50-keys-only') || c.includes('reload'));
// OpenSSH 10 prints CamelCase, older versions lowercase
const SSHD_T = 'PasswordAuthentication no\nPubkeyAuthentication yes\nAuthorizedKeysFile .ssh/authorized_keys\nauthenticationmethods any\n';
const github = (body: string, ok = true) => (command: string) =>
  command.startsWith('curl') ? { ok, stdout: body } : command.includes('sshd -T') ? { stdout: SSHD_T } : {};

test('access: no keys → password login is never disabled', async () => {
  for (const reply of [github(''), github('<html>404</html>\n'), github('Not Found', false)]) {
    const { ctx, ran, warnings, keys } = fake(reply);
    await access.run(ctx);
    assert.ok(!touchesSshd(ran));
    assert.ok(!existsSync(keys));
    assert.match(warnings.join(), /password login not changed/);
  }
});

test("access: this machine's own key is not enough", async () => {
  const { ctx, ran, seed } = fake(github(`${key(2)}\n`));
  seed('id_ed25519.pub', `${key(2)} me@server\n`);
  await access.run(ctx);
  assert.ok(!touchesSshd(ran));
});

test('access: keys are added, none removed, then passwords go off', async () => {
  const { ctx, ran, failed, keys, seed } = fake(github(`${key(1)}\n${key(2)}\n`));
  seed('authorized_keys', `${key(3)} old`);
  await access.run(ctx);
  await access.run(ctx);
  assert.deepEqual(failed, []);
  assert.equal(readFileSync(keys, 'utf8'), `${key(3)} old\n${key(1)}\n${key(2)}\n`);
  const at = (part: string) => ran.findIndex((c) => c.includes(part));
  assert.ok(at('sshd -t') > at('of=/etc/ssh/') && at('reload sshd') > at('sshd -t'));
  assert.equal(at('rm -f'), -1);
});

test('access: a failing sshd -t or an ineffective drop-in is removed, without a reload', async () => {
  const replies = [
    (c: string) => (c.endsWith('sshd -t') ? { ok: false } : github(key(1))(c)),
    (c: string) => (c.includes('sshd -T') ? { stdout: SSHD_T.replace('PasswordAuthentication no', 'PasswordAuthentication yes') } : github(key(1))(c)),
  ];
  for (const reply of replies) {
    const { ctx, ran, failed } = fake(reply);
    await access.run(ctx);
    assert.equal(failed.length, 1);
    assert.ok(ran.some((c) => c === 'sudo -A rm -f /etc/ssh/sshd_config.d/50-keys-only.conf'));
    assert.ok(!ran.some((c) => c.includes('reload')));
  }
});

test('access: Funnel is reset before serving', async () => {
  const funnel = (c: string) => (c === 'tailscale serve status --json' ? { stdout: '{"AllowFunnel":{"h:443":true}}' } : github('')(c));
  const { ctx, ran, warnings } = fake(funnel, { profiles: 'arr, sharer' });
  await access.run(ctx);
  assert.deepEqual(ran.filter((c) => c.includes('tailscale ') && !c.includes('systemctl')), ['sudo -A tailscale funnel reset', 'sudo -A timeout 30 tailscale serve --bg 8080']);
  assert.match(warnings.join(), /Funnel was on/);
});

test('disk: a missing data disk creates nothing', async () => {
  const { ctx, ran, failed } = fake((c) => (c.startsWith('findmnt') ? { ok: false } : {}), { dataDisk: UUID, dataDir: '/nonexistent/data' });
  await disk.run(ctx);
  assert.match(failed.join(), /no filesystem with UUID/);
  assert.deepEqual(ran, []);
});
