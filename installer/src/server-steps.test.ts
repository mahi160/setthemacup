import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { isPersonal, loadConfig } from './lib/config.ts';
import { resticEnv, serverProfiles } from './lib/server-env.ts';
import { access, funnelOn, keyBlob } from './steps/access.ts';
import { backup, backupUnits, offsiteUnits } from './steps/backup.ts';
import { ai } from './steps/ai.ts';
import { disk, fstabAddition } from './steps/disk.ts';
import { dotfiles } from './steps/dotfiles.ts';
import { gitSsh } from './steps/git-ssh.ts';
import { DISK_SCRIPT, monitor } from './steps/monitor.ts';
import { neovim, syncPlugins } from './steps/neovim.ts';
import { restore, restoreFailed } from './steps/restore.ts';
import { githubIdentity, privateFields } from './steps/private.ts';
import { dataDisks, problems, serverQuestions, type Answers } from './steps/server.ts';
import { catchUpPersonal, rebootNeeded, system } from './steps/system.ts';
import { cloneUrl, containerNames, retryThrottled, stack } from './steps/stack.ts';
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

test("kernel: a reboot is needed only when the running kernel's modules are gone", () => {
  const modules = mkdtempSync(join(tmpdir(), 'modules-'));
  mkdirSync(join(modules, '6.1.2-arch1-1'));
  assert.ok(!rebootNeeded('6.1.2-arch1-1', modules));
  assert.ok(rebootNeeded('6.1.1-arch1-1', modules));
  // A container has no modules at all
  assert.ok(!rebootNeeded('6.1.1-arch1-1', join(modules, 'absent')));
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
      ok: async (cmd: string, args: string[]) => exec(cmd, args).ok,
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

const touchesSshd = (ran: string[]) => ran.some((c) => c.includes('00-keys-only') || c.includes('reload'));
// OpenSSH 10 prints CamelCase, older versions lowercase
const SSHD_T = 'PasswordAuthentication no\nPubkeyAuthentication yes\nAuthorizedKeysFile .ssh/authorized_keys\nauthenticationmethods any\n';
const github = (body: string, ok = true) => (command: string) =>
  command.startsWith('gh api user') ? { stdout: 'someone\n' } : command.startsWith('curl') ? { ok, stdout: body } : command.includes('sshd -T') ? { stdout: SSHD_T } : {};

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

test('access: keys come from the logged-in GitHub account only, never from a config name', async () => {
  const { ctx, ran, keys } = fake((c) => (c.startsWith('gh api user') ? { ok: false } : c.startsWith('curl') ? { stdout: `${key(1)}\n` } : {}));
  await access.run(ctx);
  assert.ok(!ran.some((c) => c.startsWith('curl') || c.includes('00-keys-only')), ran.join('\n'));
  assert.ok(!existsSync(keys));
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
    assert.ok(ran.some((c) => c === 'sudo -A rm -f /etc/ssh/sshd_config.d/00-keys-only.conf'));
    assert.ok(!ran.some((c) => c.includes('reload')));
  }
});

test('access: Funnel is reset before serving', async () => {
  const funnel = (c: string) => (c === 'tailscale serve status --json' ? { stdout: '{"AllowFunnel":{"h:443":true}}' } : github('')(c));
  const { ctx, ran, warnings } = fake(funnel, { profiles: 'arr, sharer', sharerRepo: 'me/sharer' });
  await access.run(ctx);
  assert.deepEqual(ran.filter((c) => c.includes('tailscale ') && !c.includes('systemctl')), ['sudo -A tailscale funnel reset', 'sudo -A timeout 30 tailscale serve --bg 8080']);
  assert.match(warnings.join(), /Funnel was on/);
});

test('sharer: without a repo, neither the stack nor tailscale serve has it', async () => {
  const { ctx, ran, warnings } = fake(github(''), { profiles: 'arr,sharer' });
  await access.run(ctx);
  assert.ok(!ran.some((c) => c.includes('tailscale serve')));
  assert.deepEqual(serverProfiles(ctx.config), ['arr']);
  ctx.config.server.dataDir = serverFolders();
  ctx.repo = join(import.meta.dirname, '../..');
  await stack.run(ctx);
  assert.match(warnings.join(), /leaving out the sharer profile/);
});

test('disk: a missing data disk creates nothing', async () => {
  const { ctx, ran, failed } = fake((c) => (c.startsWith('findmnt') ? { ok: false } : {}), { dataDisk: UUID, dataDir: '/nonexistent/data' });
  await disk.run(ctx);
  assert.match(failed.join(), /no filesystem with UUID/);
  assert.deepEqual(ran, []);
});

/** Folders that exist, so only what a test is about stops the stack step */
function serverFolders() {
  const dataDir = mkdtempSync(join(tmpdir(), 'data-'));
  for (const d of ['Media/Movies', 'Media/Series', 'Media/Books', 'Media/Music', 'Downloads/Downloads', 'Downloads/New']) mkdirSync(join(dataDir, d), { recursive: true });
  return dataDir;
}
const startsStack = (ran: string[]) => ran.some((c) => c.includes(' up -d'));

test('stack: an unmounted data disk stops the step before anything changes', async () => {
  const { ctx, ran, failed } = fake((c) => (c.startsWith('findmnt') ? { ok: false } : {}), { dataDisk: UUID, dataDir: serverFolders() });
  await stack.run(ctx);
  assert.match(failed.join(), /not mounted/);
  assert.ok(!startsStack(ran));
  assert.deepEqual(ran, []);
});

test('stack: missing media folders stop the step', async () => {
  const { ctx, ran, failed } = fake(undefined, { dataDir: '/nonexistent/data' });
  await stack.run(ctx);
  assert.match(failed.join(), /missing folders/);
  assert.deepEqual(ran, []);
});

test('stack: a container of the same name from another stack stops it before up', async () => {
  const other = (c: string) => (c.startsWith('docker ps') ? { stdout: 'jellyfin\thomelab-stack\t/old/docker-compose.yml\nunrelated\t\t\n' } : {});
  const { ctx, ran, failed } = fake(other, { profiles: 'media', dataDir: serverFolders() });
  ctx.repo = join(import.meta.dirname, '../..');
  await stack.run(ctx);
  assert.match(failed.join(), /jellyfin \(project homelab-stack, \/old\/docker-compose\.yml\)/);
  assert.ok(!failed.join().includes('unrelated'));
  assert.ok(!startsStack(ran));
  assert.ok(!ran.some((c) => / (rm|stop|down) /.test(c)));
});

test('stack: container names of the enabled profiles, and clone addresses', () => {
  const compose = readFileSync(join(import.meta.dirname, '../../server/compose.yml'), 'utf8');
  assert.deepEqual(containerNames(compose, ['books', 'sharer']), ['calibre', 'calibre-web', 'sharer']);
  for (const repo of ['me/sharer', 'git@github.com:me/sharer.git', 'https://github.com/me/sharer.git']) {
    assert.equal(cloneUrl(repo), 'https://github.com/me/sharer.git');
  }
});

test('stack: a throttled pull is retried, a few times only; other failures are not', async () => {
  const run = async (failures: string[]) => {
    let calls = 0;
    const ok = await retryThrottled(async () => {
      const message = failures[calls++];
      if (message) throw new Error(message);
    }).then(() => true, () => false);
    return [ok, calls];
  };
  const throttled = 'error from registry: retry-after: 157.058µs, allowed: 44000/minute';
  assert.deepEqual(await run([]), [true, 1]);
  assert.deepEqual(await run([throttled, 'toomanyrequests: slow down']), [true, 3]);
  assert.deepEqual(await run([throttled, throttled, throttled]), [false, 3]);
  assert.deepEqual(await run(['port is already allocated']), [false, 1]);
});

test('nvim: linux keeps the committed lockfile, macOS updates it', async () => {
  for (const [platform, commands, lock] of [['linux', ['install', 'restore'], 'committed'], ['darwin', ['sync'], 'rewritten']] as const) {
    let file = '';
    const { ctx, ran } = fake((c) => {
      if (/Lazy! (install|sync)/.test(c)) writeFileSync(file, 'rewritten');
      return {};
    });
    mkdirSync(join(ctx.home, '.config/nvim'), { recursive: true });
    file = join(ctx.home, '.config/nvim/lazy-lock.json');
    writeFileSync(file, 'committed');
    await syncPlugins(ctx, platform, () => {});
    assert.deepEqual(ran, commands.map((command) => `nvim --headless +Lazy! ${command} +qa`));
    assert.equal(readFileSync(file, 'utf8'), lock);
  }
});

/** A config folder (absent unless made) and a backup folder holding `archives` */
function restoreSetup(archives: string[], reply: (command: string) => { ok?: boolean; stdout?: string } = () => ({})) {
  const root = mkdtempSync(join(tmpdir(), 'restore-'));
  const configDir = join(root, 'config');
  const backupDir = join(root, 'backups');
  mkdirSync(backupDir);
  for (const name of archives) writeFileSync(join(backupDir, name), '');
  const listing = (c: string) => (c.includes('tar -tzPf') ? { stdout: './\n./app/db\n', ...reply(c) } : reply(c));
  const fixture = fake(listing, { configDir, backupDir });
  fixture.ctx.confirm = async () => true;
  return { ...fixture, configDir, backupDir };
}
const extracted = (ran: string[]) => ran.filter((c) => c.includes(' -xzf ')).map((c) => /configs_[\w-]+\.tar\.gz/.exec(c)?.[0]);
const ARCHIVES = ['configs_2026-01-01.tar.gz', 'configs_2026-01-02.tar.gz', 'configs_2026-01-03.tar.gz.partial'];

test('restore: a missing or empty config folder gets the newest backup', async () => {
  for (const make of [() => {}, (dir: string) => mkdirSync(join(dir, 'sftpgo'), { recursive: true })]) {
    const { ctx, ran, failed, configDir } = restoreSetup(ARCHIVES);
    make(configDir);
    await restore.prepare!(ctx);
    await restore.run(ctx);
    assert.deepEqual(failed, []);
    assert.deepEqual(extracted(ran), ['configs_2026-01-02.tar.gz']);
    assert.ok(ran.some((c) => c.startsWith('sudo -A mv -T --no-copy ')));
  }
});

test('restore: a config folder with files is not touched', async () => {
  const { ctx, ran, configDir } = restoreSetup(ARCHIVES);
  mkdirSync(join(configDir, 'app'), { recursive: true });
  writeFileSync(join(configDir, 'app/db'), 'x');
  assert.equal((await restore.check(ctx)).state, 'done');
  await restore.run(ctx);
  assert.deepEqual(ran, []);
});

test('restore: no backup means starting fresh', async () => {
  const { ctx, ran, failed } = restoreSetup([]);
  assert.equal((await restore.check(ctx)).state, 'done');
  await restore.run(ctx);
  assert.deepEqual([ran, failed, restoreFailed()], [[], [], false]);
});

test('restore: a corrupt or unsafe newest backup is skipped', async () => {
  for (const bad of [{ ok: false }, { stdout: './\n../etc/passwd\n' }, { stdout: '/etc/passwd\n' }]) {
    const { ctx, ran, warnings } = restoreSetup(ARCHIVES, (c) => (c.includes('tar -tzPf') && c.includes('01-02') ? bad : {}));
    await restore.run(ctx);
    assert.deepEqual(extracted(ran), ['configs_2026-01-01.tar.gz']);
    assert.match(warnings.join(), /configs_2026-01-02.tar.gz (is corrupt|has absolute)/);
  }
});

test('restore: a failure removes the staging folder and stops the stack step', async () => {
  const { ctx, ran, failed } = restoreSetup(ARCHIVES, (c) => (c.includes(' -xzf ') ? { ok: false } : {}));
  await restore.run(ctx);
  assert.ok(restoreFailed());
  assert.ok(ran.at(-1)!.startsWith('sudo -A rm -rf '));
  assert.ok(!ran.some((c) => c.includes(' mv ')));
  await stack.run(ctx);
  assert.match(failed.join(), /the restore failed/);
  assert.ok(!startsStack(ran));
});

test('backup: the service runs the root-owned copy with literal arguments', () => {
  const { ctx } = fake(undefined, { configDir: '/srv/a b/$x%y', dataDir: '/mnt/data' });
  const service = backupUnits(ctx)['setthemacup-backup.service']!;
  assert.ok(service.includes('ExecStart=/usr/local/lib/setthemacup/backup.sh "/srv/a b/$$x%%y" "/mnt/data/Backup/homelab" "/mnt/data" ""\n'));
});

test('backup: an unmounted data disk lets the script run and fail; without a UUID the mount is required', () => {
  const service = (dataDisk: string) => backupUnits(fake(undefined, { dataDisk, dataDir: '/mnt/data' }).ctx)['setthemacup-backup.service']!;
  assert.match(service(UUID), /^WantsMountsFor="\/mnt\/data"$/m);
  assert.ok(!service(UUID).includes('RequiresMountsFor'));
  assert.match(service(''), /^RequiresMountsFor="\/mnt\/data"$/m);
});

test('monitor: the ntfy address only reaches curl through stdin; without it there is no notifier', async () => {
  const url = 'https://ntfy.example.invalid/topic';
  const off = fake();
  await monitor.run(off.ctx);
  assert.ok(off.ran.some((c) => c.includes('enable smartd')));
  assert.ok(!off.ran.some((c) => /notify|ntfy|btrfs/.test(c)));

  const on = fake((c) => (c.startsWith('findmnt') ? { stdout: 'btrfs\n' } : {}), { ntfyUrl: url });
  await monitor.run(on.ctx);
  assert.deepEqual(on.failed, []);
  assert.ok(on.ran.includes('sudo -A dd of=/etc/setthemacup/ntfy.curl status=none'));
  assert.ok(on.ran.includes('sudo -A systemctl enable --now btrfs-scrub@-.timer'));
  assert.ok(on.ran.includes('sudo -A systemctl enable --now setthemacup-disk-space.timer'));
  assert.ok(!on.ran.join().includes(url));

  const bad = fake(undefined, { ntfyUrl: 'not a url' });
  await monitor.run(bad.ctx);
  assert.match(bad.failed.join(), /server\.ntfyUrl must be/);
  assert.ok(!bad.failed.join().includes('not a url'));
});

test('disk space: a message from 90% on, for / or the data folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'disk-'));
  const [df, notify, sent, script] = ['df', 'notify', 'sent', 'check'].map((name) => join(dir, name));
  writeFileSync(notify!, `#!/bin/sh\necho "$1" >>${sent}\n`, { mode: 0o755 });
  writeFileSync(script!, DISK_SCRIPT.replaceAll('/usr/bin/df', df!).replaceAll('/usr/local/lib/setthemacup/notify.sh', notify!));
  const check = (root: number, data: number) => {
    writeFileSync(df!, `#!/bin/sh\nfor dir; do :; done\n[ "$dir" = / ] && n=${root} || n=${data}\nprintf 'Use%%\\n %s%%\\n' $n\n`, { mode: 0o755 });
    writeFileSync(sent!, '');
    execFileSync('/bin/sh', [script!, '/mnt/data']);
    return readFileSync(sent!, 'utf8');
  };
  assert.equal(check(89, 89), '');
  assert.equal(check(90, 5), 'Low disk space: / is 90% full.\n');
  assert.equal(check(5, 100), 'Low disk space: /mnt/data is 100% full.\n');
  // A folder that cannot be checked fails the unit
  writeFileSync(df!, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.notEqual(spawnSync('/bin/sh', [script!, '/mnt/data']).status, 0);
});

test('offsite: not configured, nothing is installed', async () => {
  const { ctx, ran, failed } = fake();
  ctx.repo = join(import.meta.dirname, '../..');
  await backup.run(ctx);
  assert.deepEqual(failed, []);
  assert.ok(!ran.some((c) => /offsite|restic/.test(c)), ran.join('\n'));
});

test('offsite: units run after a successful backup and name neither the repository nor the password', () => {
  const resticRepo = 's3:s3.example.invalid/bucket';
  const units = (server: Record<string, string>) => Object.values(offsiteUnits(fake(undefined, { resticRepo, dataDir: '/mnt/data', ...server }).ctx)).join('');
  const all = units({ resticPaths: '/srv/a b, ~/docs', ntfyUrl: 'https://ntfy.example.invalid/t' });
  assert.match(all, /^ExecStart=\/usr\/local\/lib\/setthemacup\/offsite\.sh upload "\/mnt\/data\/Backup\/homelab" "\/srv\/a b" "\/[^"]+\/docs"$/m);
  assert.match(all, /^OnSuccess=setthemacup-offsite\.service$/m);
  assert.match(all, /^OnFailure=setthemacup-notify-offsite\.service$/m);
  assert.ok(!all.includes('example.invalid'));
  assert.ok(!units({}).includes('notify'));
  assert.throws(() => units({ resticPaths: 'relative' }), /absolute/);
});

test('offsite: the password is never generated, and credentials cannot replace the repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'restic-'));
  const [secrets, credentials] = [join(dir, 'server-secrets.env'), join(dir, 'restic.env')];
  const { ctx } = fake(undefined, { resticRepo: 'b2:bucket:path' });
  assert.equal(resticEnv(ctx.config, secrets, credentials), undefined);
  assert.ok(!existsSync(secrets));
  writeFileSync(secrets, 'RESTIC_PASSWORD="it\'s"\n');
  writeFileSync(credentials, 'B2_ACCOUNT_ID=id\nRESTIC_REPOSITORY=other\n');
  const rclone = fake(undefined, { resticRepo: 'rclone:remote:path' }).ctx.config;
  assert.match(resticEnv(rclone, secrets, credentials)!, /^RCLONE_CONFIG='\/etc\/setthemacup\/rclone\.conf'$/m);
  assert.match(resticEnv(rclone, secrets, credentials)!, /^RCLONE_DRIVE_USE_TRASH='false'$/m);
  assert.equal(
    resticEnv(ctx.config, secrets, credentials),
    "# Written by setthemacup\nB2_ACCOUNT_ID='id'\nRESTIC_REPOSITORY='b2:bucket:path'\nRESTIC_PASSWORD='it'\\''s'\n",
  );
});

const ANSWERS: Answers = { dataDir: '~/data', dataDisk: '', profiles: 'media,files', sharerRepo: '', timezone: 'UTC', ntfyUrl: '', personal: false };

/** A private config.json holding `content`, and a question phase that only counts */
function questions(content?: object) {
  const fixture = fake();
  const file = join(fixture.ctx.home, 'private/config.json');
  mkdirSync(join(fixture.ctx.home, 'private'));
  if (content) writeFileSync(file, JSON.stringify(content));
  let asked = 0;
  const ask = async () => (asked++, ANSWERS);
  return { ...fixture, file, ask, asked: () => asked };
}

test('server questions: none under --yes or with a server section', async () => {
  for (const [yes, content] of [[true, {}], [false, { server: {} }]] as const) {
    const q = questions(content);
    q.ctx.yes = yes;
    await serverQuestions(q.ctx, q.file, q.ask);
    assert.equal(q.asked(), 0);
    assert.equal(readFileSync(q.file, 'utf8'), JSON.stringify(content));
  }
});

test('server questions: answers are merged into config.json, committed, and used at once', async () => {
  const q = questions({ git: { name: 'kept' } });
  mkdirSync(join(q.ctx.home, 'private/.git'));
  await serverQuestions(q.ctx, q.file, q.ask);
  assert.deepEqual(JSON.parse(readFileSync(q.file, 'utf8')), { git: { name: 'kept' }, server: ANSWERS });
  assert.equal(q.ctx.config.server.dataDir, join(q.ctx.home, 'data'));
  assert.equal(q.ctx.config.server.profiles, 'media,files');
  assert.equal(loadConfig(q.ctx.home, [q.file], q.ctx.home).server.dataDir, q.ctx.config.server.dataDir);
  assert.ok(q.ran.includes('git add config.json'));
  assert.ok(q.ran.some((c) => c.includes('commit -qm Server settings')));
  assert.ok(q.ran.includes('git push -q'));
});

test('server questions: a dry run writes nothing', async () => {
  const q = questions();
  q.ctx.dryRun = true;
  await serverQuestions(q.ctx, q.file, q.ask);
  assert.equal(q.asked(), 1);
  assert.ok(!existsSync(q.file));
  assert.deepEqual(q.ran, []);
});

test('server questions: data disks leave out the system, boot and swap filesystems', () => {
  const device = (uuid: string | null, fstype: string | null, mountpoints: (string | null)[], parttype = '') => ({ uuid, fstype, size: '1T', label: null, parttype, mountpoints });
  const json = JSON.stringify({
    blockdevices: [
      device(null, null, []),
      device('root', 'btrfs', ['/home', '/']),
      device('root', 'btrfs', [null]),
      device('boot', 'vfat', ['/boot']),
      device('esp', 'vfat', [null], 'c12a7328-f81f-11d2-ba4b-00a0c93ec93b'),
      device('swap', 'swap', ['[SWAP]']),
      device('locked', 'crypto_LUKS', [null]),
      device('data', 'ext4', [null]),
    ],
  });
  assert.deepEqual(dataDisks(json), [{ uuid: 'data', hint: '1T · ext4' }]);
});

test('server questions: answers are validated', () => {
  for (const [key, good, bad] of [
    ['dataDir', ['/mnt/data', '~/data'], ['', '/', 'data']],
    ['sharerRepo', ['', 'me/sharer', 'git@github.com:me/sharer.git'], ['sharer', 'a b/c']],
    ['timezone', ['UTC', 'Europe/London'], ['', 'Europe', 'Nowhere/City', '../etc/passwd']],
    ['ntfyUrl', ['', 'https://ntfy.sh/topic'], ['ntfy.sh/topic', 'https://a b']],
  ] as const) {
    for (const v of good) assert.equal(problems[key](v), undefined, `${key} ${v}`);
    for (const v of bad) assert.ok(problems[key](v), `${key} ${v}`);
  }
});

test('private settings: a server asks only the git identity, filled in from GitHub', async () => {
  assert.deepEqual(privateFields('linux').map((f) => f.key), ['GIT_NAME', 'GIT_EMAIL']);
  assert.ok(privateFields('darwin').some((f) => f.key === 'SMB_SHARES'));
  const { ctx } = fake(() => ({ stdout: 'octocat\t\n' }));
  assert.deepEqual(await githubIdentity(ctx), { GIT_NAME: 'octocat', GIT_EMAIL: 'octocat@users.noreply.github.com' });
});

// The step code reads the real platform: server.personal only counts on Linux
const linux = { skip: process.platform !== 'linux' };

function personalFixture(personal: boolean) {
  const fixture = fake();
  fixture.ctx.repo = join(import.meta.dirname, '../..');
  fixture.ctx.config.server.personal = personal;
  fixture.ctx.env = { GIT_NAME: 'someone', GIT_EMAIL: '' };
  return fixture;
}
const PERSONAL = /oh-my-zsh|stow|bin\/theme|pnpm add|chsh|nvim|skills/;

test('personal: always on macOS, on a server only when set', () => {
  const { ctx } = fake();
  assert.ok(isPersonal(ctx.config, 'darwin'));
  assert.ok(!isPersonal(ctx.config, 'linux'));
});

test('personal false: setup on the PATH for bash, and nothing personal', linux, async () => {
  const { ctx, ran, failed } = personalFixture(false);
  writeFileSync(join(ctx.home, '.bashrc'), '# mine');
  for (const step of [system, dotfiles, neovim, ai]) await step.run(ctx);
  await dotfiles.run(ctx);
  assert.deepEqual(failed, []);
  assert.deepEqual(ran.filter((c) => PERSONAL.test(c)), []);
  assert.equal(readFileSync(join(ctx.home, '.bashrc'), 'utf8'), '# mine\n# setthemacup: the setup command\nexport PATH="$HOME/.local/bin:$PATH"\n');
  assert.equal(readlinkSync(join(ctx.home, '.local/bin/setup')), join(ctx.repo, 'bin/setup'));
  assert.ok(!existsSync(join(ctx.home, '.local/bin/theme')));
  for (const step of [dotfiles, neovim, ai]) assert.equal((await step.check(ctx)).state, 'done', step.id);
});

test('personal true: dotfiles, theme, pi, zsh, plugins and skills as before', linux, async () => {
  const { ctx, ran } = personalFixture(true);
  for (const step of [system, dotfiles, neovim, ai]) await step.run(ctx);
  for (const want of [/ohmyzsh/, /bin\/theme/, /^pnpm add --global/, /chsh -s/, /^nvim/, /skills/]) assert.ok(ran.some((c) => want.test(c)), String(want));
  assert.ok(!existsSync(join(ctx.home, '.bashrc')));
});

test('personal turned on after the system step ran: pi and zsh are caught up, once', linux, async () => {
  const { ctx, ran } = personalFixture(false);
  await system.run(ctx);
  await catchUpPersonal(ctx);
  assert.ok(!ran.some((c) => PERSONAL.test(c)));
  ctx.config.server.personal = true;
  await catchUpPersonal(ctx);
  await catchUpPersonal(ctx);
  assert.equal(ran.filter((c) => c.startsWith('pnpm add') || c.includes('chsh')).length, 2);
});

test('personal false: git reads the identity without the stowed config, and no ssh config', linux, async () => {
  const { ctx, ran } = personalFixture(false);
  ctx.env = { GIT_NAME: 'someone', GIT_EMAIL: 'someone@example.com' };
  ctx.dryRun = true;
  await gitSsh.run(ctx);
  assert.ok(ran.includes('git config --global --add include.path ~/.gitconfig.local'));
  assert.ok(!ran.some((c) => c.startsWith('stow')));
});
