import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apps, taps } from './data/apps.ts';
import { defaults, type Default } from './data/defaults.ts';
import { loadArch } from './data/manifest.ts';
import { loadConfig } from './lib/config.ts';
import { matches, writeArgs } from './lib/defaults.ts';
import { plist } from './lib/launchd.ts';
import { archName } from './lib/pkg.ts';
import { parsePlan } from './lib/stow.ts';
import { available, parse, select } from './plan.ts';
import type { Ctx } from './types.ts';
import { helpers, packages } from './steps/dotfiles.ts';
import { sshAddArgs } from './steps/git-ssh.ts';
import { steps } from './steps/index.ts';
import { PAM_REATTACH, sudoLocal } from './steps/macos.ts';

const ALL_ON = { flowd: true, vpn: true, pokemon: true, display: true, piNotifyIcon: true, claudeTmux: true };

test('select keeps registry order and always includes required steps', () => {
  assert.deepEqual(select(steps, { only: ['macos', 'dotfiles'], skip: [] }, ALL_ON, 'darwin').map((s) => s.id), ['homebrew', 'dotfiles', 'macos']);
  assert.ok(!select(steps, { only: [], skip: ['apps'] }, ALL_ON, 'darwin').some((s) => s.id === 'apps'));
  assert.throws(() => select(steps, { only: ['nope'], skip: [] }, ALL_ON, 'darwin'), /unknown step: nope/);
});

test('select hides steps of disabled features and explains --only on them', () => {
  const off = { ...ALL_ON, flowd: false };
  assert.ok(!available(steps, off, 'darwin').some((s) => s.id === 'flowd'));
  assert.ok(!select(steps, { only: [], skip: [] }, off, 'darwin').some((s) => s.id === 'flowd'));
  assert.ok(select(steps, { only: [], skip: [] }, ALL_ON, 'darwin').some((s) => s.id === 'flowd'));
  assert.throws(() => select(steps, { only: ['flowd'], skip: [] }, off, 'darwin'), /flowd is off: set features\.flowd to true/);
  assert.doesNotThrow(() => select(steps, { only: [], skip: ['flowd'] }, off, 'darwin'));
});

test('macOS offers every step, in order', () => {
  const ids = ['homebrew', 'cli', 'private', 'dotfiles', 'git', 'nvim', 'ai', 'extras', 'flowd', 'apps', 'macos'];
  assert.deepEqual(available(steps, ALL_ON, 'darwin').map((s) => s.id), ids);
  assert.deepEqual(select(steps, { only: [], skip: [] }, ALL_ON, 'darwin').map((s) => s.id), ids);
});

test('linux hides macOS steps and explains --only on them', () => {
  const ids = ['system', 'private', 'server', 'dotfiles', 'git', 'disk', 'access', 'restore', 'stack', 'backup', 'monitor', 'host', 'nvim', 'ai'];
  assert.deepEqual(available(steps, ALL_ON, 'linux').map((s) => s.id), ids);
  assert.deepEqual(select(steps, { only: [], skip: ['apps'] }, ALL_ON, 'linux').map((s) => s.id), ids);
  assert.throws(() => select(steps, { only: ['apps'], skip: [] }, ALL_ON, 'linux'), /apps does not run on linux \(only on: darwin\)/);
});

test('dotfiles: ghostty and the extra helper links differ by platform', () => {
  const names = (platform: NodeJS.Platform) => packages(platform).map(([pkg]) => pkg);
  assert.deepEqual(names('darwin'), ['zsh', 'git', 'ghostty', 'tmux', 'nvim', 'lazygit', 'fastfetch', 'pi', 'pi-roam', 'pi-roam-plugins', 'stow']);
  assert.deepEqual(names('linux'), names('darwin').filter((p) => p !== 'ghostty'));
  const ctx = { repo: join(import.meta.dirname, '../..'), config: { features: ALL_ON } } as Ctx;
  assert.deepEqual(helpers(ctx, 'darwin'), []);
  assert.ok(helpers(ctx, 'linux').includes('theme'));
  assert.ok(!helpers(ctx, 'linux').includes('vpn'));
  ctx.config.features = { ...ALL_ON, claudeTmux: false };
  assert.ok(!helpers(ctx, 'linux').includes('claude-tmux'));
});

test('ssh-add: Keychain on macOS; on Linux a plain add, only with an agent', () => {
  assert.deepEqual(sshAddArgs('darwin', '/k', undefined), ['--apple-use-keychain', '/k']);
  assert.deepEqual(sshAddArgs('linux', '/k', '/run/agent.sock'), ['/k']);
  assert.equal(sshAddArgs('linux', '/k', undefined), undefined);
});

test('parse reads flags and comma lists', () => {
  const a = parse(['-n', '--only', 'git, nvim']);
  assert.equal(a.dryRun, true);
  assert.deepEqual(a.only, ['git', 'nvim']);
  assert.throws(() => parse(['--bogus']));
});

test('sudo_local: pam_reattach only when installed, and before pam_tid', () => {
  assert.ok(!sudoLocal(false).includes(PAM_REATTACH));
  const lines = sudoLocal(true).split('\n');
  const reattach = lines.findIndex((l) => l.includes(PAM_REATTACH));
  assert.ok(reattach >= 0 && reattach < lines.findIndex((l) => l.includes('pam_tid.so')));
});

test('step ids are unique', () => {
  assert.equal(new Set(steps.map((s) => s.id)).size, steps.length);
});

test('apps: unique names, taps derived from tap-qualified names', () => {
  assert.equal(new Set(apps.map((a) => a.name)).size, apps.length);
  assert.deepEqual(taps('cask').sort(), ['mahi160/tbis']);
});

test('arch: Homebrew names map to Arch names', () => {
  assert.equal(archName('gh'), 'github-cli');
  assert.equal(archName('git'), 'git');
  const listed = new Set(loadArch().pacman.map((p) => p.name));
  for (const name of steps.flatMap((s) => s.requires ?? [])) assert.ok(listed.has(archName(name)), name);
});

test('arch: unique package names across pacman and AUR', () => {
  const { pacman, aur } = loadArch();
  const all = [...pacman, ...aur].map((p) => p.name);
  assert.equal(new Set(all).size, all.length);
});

test('defaults: every domain/key/host combination appears once', () => {
  const keys = defaults.map((d) => `${d.currentHost ? 'host:' : ''}${d.domain}:${d.key}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('defaults: value matching per type', () => {
  const row = (type: Default['type'], value: Default['value']): Default => ({ group: 'g', domain: 'd', key: 'k', type, value, desc: '' });
  assert.ok(matches(row('bool', true), '1\n', '/h'));
  assert.ok(!matches(row('bool', true), '0', '/h'));
  assert.ok(matches(row('float', 0.001), '0.001', '/h'));
  assert.ok(matches(row('int', 2), '2', '/h'));
  assert.ok(matches(row('string', '$HOME/Downloads'), '/h/Downloads', '/h'));
  assert.ok(!matches(row('string', 'png'), undefined, '/h'));
});

test('defaults: -currentHost on the global domain uses -g', () => {
  const d: Default = { group: 'g', domain: 'NSGlobalDomain', key: 'K', type: 'int', value: 6, desc: '', currentHost: true };
  assert.deepEqual(writeArgs(d, '/h'), ['-currentHost', 'write', '-g', 'K', '-int', '6']);
});

test('stow plan parses links and both conflict formats', () => {
  const out = [
    'LINK: .zshrc => .setup/dotfiles/zsh/.zshrc',
    'LINK: .zshenv => .setup/dotfiles/zsh/.zshenv',
    '  * existing target is neither a link nor a directory: .gitconfig',
    '  * cannot stow ../x over existing target .ssh/config since neither a link nor a directory and --adopt not specified',
  ].join('\n');
  assert.deepEqual(parsePlan(out), { links: 2, conflicts: ['.gitconfig', '.ssh/config'] });
});

test('config: overlay wins, missing files skipped, ~ expanded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
  const pub = join(dir, 'config.json');
  const priv = join(dir, 'private.json');
  writeFileSync(pub, JSON.stringify({ git: { name: 'me', email: 'me@x' }, work: { dir: '~/Work' } }));
  writeFileSync(priv, JSON.stringify({ work: { gitEmail: 'me@work', dir: '~/Jobs' } }));
  const c = loadConfig(dir, [pub, priv, join(dir, 'absent.json')], '/h');
  assert.deepEqual(c.git, { name: 'me', email: 'me@x' });
  assert.deepEqual(c.work, { dir: '/h/Jobs', gitName: '', gitEmail: 'me@work', sshKey: 'work_ed25519' });
  assert.equal(loadConfig(dir, [pub], '/h').work.gitEmail, '');
});

test('config: unknown keys, wrong types and bad JSON name the file and key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
  const file = join(dir, 'c.json');
  const load = (text: string) => {
    writeFileSync(file, text);
    return () => loadConfig(dir, [file], '/h');
  };
  assert.throws(load('{"git":{"nmae":"x"}}'), /c\.json: unknown key git\.nmae/);
  assert.throws(load('{"work":{"dir":1}}'), /work\.dir must be a string/);
  assert.throws(load('{"git":"x"}'), /git must be an object/);
  assert.throws(load('{'), /c\.json: /);
  assert.throws(load('{"smb":{"nas":1}}'), /smb\.nas must be a string/);
  writeFileSync(file, '{"smb":{"nas":"smb://nas"},"features":{"flowd":true}}');
  const c = loadConfig(dir, [file], '/h');
  assert.deepEqual(c.smb, { nas: 'smb://nas' });
  assert.equal(c.features.flowd, true);
  assert.equal(c.features.vpn, false);
});

test('launchd plist escapes arguments and adds a weekly schedule', () => {
  const xml = plist({ name: 'job', program: ['/bin/echo', 'a & b'], weekly: { weekday: 0, hour: 3 } });
  assert.match(xml, /<string>com\.setthemacup\.job<\/string>/);
  assert.match(xml, /<string>a &amp; b<\/string>/);
  assert.match(xml, /<key>Hour<\/key><integer>3<\/integer>/);
});

test('sync: first run is a baseline — nothing added or removed', async () => {
  const { diff } = await import('./lib/sync.ts');
  const m = { formulae: [{ name: 'git', category: 'Git', desc: '' }], casks: [], pnpm: [], skills: [] };
  const inv = { formulae: ['git', 'starship'], casks: [], pnpm: [], skills: {} };
  const ignore = { formulae: [], casks: [], skills: [], pnpm: [] };
  const c = diff(m, inv, undefined, ignore);
  assert.deepEqual(c.formulae, { added: [], removed: [] });
});

test('sync: new installs are added, uninstalled manifest items removed, old leftovers ignored', async () => {
  const { diff, apply } = await import('./lib/sync.ts');
  const m = {
    formulae: [{ name: 'git', category: 'Git', desc: '' }, { name: 'tmux', category: 'Terminal', desc: '' }],
    casks: [],
    pnpm: [],
    skills: [{ repo: 'a/b', skills: ['one'], desc: '' }],
  };
  const before = { formulae: ['git', 'tmux', 'starship'], casks: [], pnpm: [], skills: { one: 'a/b' } };
  const now = { formulae: ['git', 'starship', 'jq', 'fnm'], casks: [], pnpm: [], skills: { one: 'a/b', two: 'a/b', three: 'c/d' } };
  const ignore = { formulae: ['fnm'], casks: [], skills: [], pnpm: [] };
  const c = diff(m, now, before, ignore);
  assert.deepEqual(c.formulae, { added: ['jq'], removed: ['tmux'] });
  assert.deepEqual(c.skills, { added: ['two', 'three'], removed: [] });
  const next = await apply(m, c, now, async (_k, names) => Object.fromEntries(names.map((n) => [n, `desc of ${n}`])));
  assert.deepEqual(next.formulae.map((p) => `${p.name}:${p.category}`), ['git:Git', 'jq:Inbox']);
  assert.deepEqual(next.skills, [
    { repo: 'a/b', skills: ['one', 'two'], desc: '' },
    { repo: 'c/d', skills: ['three'], desc: 'Inbox' },
  ]);
});

test('brew progress: counts finished packages and shortens URLs', async () => {
  const { brewProgress } = await import('./lib/brew.ts');
  const seen: string[] = [];
  const onLine = brewProgress(2, (m) => seen.push(m));
  onLine('==> Downloading https://example.com/files/Transmission-4.1.3.dmg');
  onLine('==> Installing Cask transmission');
  onLine('🍺  transmission was successfully installed!');
  onLine('==> Installing Cask tbis');
  assert.deepEqual(seen, ['[0/2] Downloading Transmission-4.1.3.dmg', '[0/2] Installing Cask transmission', '[1/2] Installing Cask tbis']);
});

test('shell streams output lines, including \\r-redrawn ones', async () => {
  const { Shell } = await import('./lib/sh.ts');
  const { Logger } = await import('./lib/log.ts');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const sh = new Shell(new Logger(mkdtempSync(`${tmpdir()}/sh-`)), false);
  const lines: string[] = [];
  await sh.run('/bin/bash', ['-c', "printf 'a\\nb\\rc\\n'; echo err >&2"], { onLine: (l) => lines.push(l) });
  assert.deepEqual(lines.sort(), ['a', 'b', 'c', 'err']);
});
