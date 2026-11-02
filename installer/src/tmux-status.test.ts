import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { FRESH_MS, MAX_AGE_MS, PROVIDER_ICONS, renderTmuxUsage } from '../../dotfiles/pi/.pi/agent/extensions/lib/subscription-usage.mts';

const START = 1_800_000_000_000;
const plain = (text: string) => text.replace(/#\[[^\]]*\]/g, '');
const widget = fileURLToPath(new URL('../../bin/tmux-git', import.meta.url));

async function fixture(t: TestContext, name = 'project') {
  const home = await mkdtemp(join(tmpdir(), 'tmux-project-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, name);
  await mkdir(cwd);
  const run = (path = cwd, mode?: string) => plain(execFileSync('bash', [widget, path, ...(mode ? [mode] : [])], {
    env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 6000,
  }));
  return { home, cwd, run };
}

test('tmux quotas label both windows, dim icons, and separate providers with whitespace', () => {
  const output = renderTmuxUsage({
    'openai-codex': { fetchedAt: START, windows: [{ label: '5h', remaining: 97 }, { label: '7d', remaining: 84 }] },
    anthropic: { fetchedAt: START, windows: [{ label: '5h', remaining: 100 }, { label: '7d', remaining: 0 }] },
  }, START);
  assert.equal(plain(output), ` ${PROVIDER_ICONS['openai-codex']} 5h 3% · 7d 16%    ${PROVIDER_ICONS.anthropic} 5h 0% · 7d 100% `);
  assert.ok(output.includes(`#[fg=#{@thm_gray}]${PROVIDER_ICONS.anthropic}`));
  assert.ok(output.includes('#[fg=#{@thm_fg}]3%'));
  assert.ok(output.includes('#[fg=#{@thm_acc3}]100%'));
  assert.doesNotMatch(output, /@thm_success|\||\//);
});

test('tmux quota colors switch above 60% and at 80%, and stale values stay dim', () => {
  for (const [used, color] of [[0, 'fg'], [60, 'fg'], [61, 'warning'], [79, 'warning'], [80, 'acc3'], [100, 'acc3']] as const) {
    const readings = { anthropic: { fetchedAt: START, windows: [{ label: '5h' as const, remaining: 100 - used }] } };
    assert.ok(renderTmuxUsage(readings, START).includes(`#[fg=#{@thm_${color}}]${used}%`));
    assert.ok(renderTmuxUsage(readings, START + FRESH_MS).includes(`#[fg=#{@thm_gray}]${used}%~`));
    assert.equal(plain(renderTmuxUsage(readings, START + MAX_AGE_MS)), ` ${PROVIDER_ICONS.anthropic} 5h — · 7d — `);
  }
  assert.equal(plain(renderTmuxUsage({ anthropic: { fetchedAt: START, windows: [{ label: '7d', remaining: 99 }] } }, START)), ` ${PROVIDER_ICONS.anthropic} 5h — · 7d 1% `);
  assert.equal(renderTmuxUsage({}, START), '');
});

test('project widget ranks and groups file types, ignores generated files, and caches scans', async (t) => {
  const { home, cwd, run } = await fixture(t);
  const files = ['one.ts', 'two.tsx', 'three.mts', 'one.py', 'two.py', 'one.js', 'one.css', 'one.json', 'one.md'];
  await Promise.all(files.map(file => writeFile(join(cwd, file), 'test\n')));
  const excluded = ['.git', 'node_modules', 'dist', 'build', '.next', '.turbo', '.cache', 'coverage', 'target', '.venv', 'venv', 'vendor', 'ignored'];
  for (const dir of excluded) {
    await mkdir(join(cwd, dir));
    await Promise.all(Array.from({ length: 6 }, (_, i) => writeFile(join(cwd, dir, `${i}.rb`), 'test\n')));
  }
  await writeFile(join(cwd, '.gitignore'), 'ignored/\n');
  await symlink(join(cwd, 'ignored'), join(cwd, 'linked'));
  const output = run();
  assert.match(output, /^project \|\s*\d+(?:\.\d+)?[BKMGTP]? \| /);
  assert.equal(output.split(' | ').at(-1), '    ');
  assert.equal(run(cwd, 'files'), '    ');
  assert.match(run(cwd, 'size'), /^\d+(?:\.\d+)? [KMGTPE]iB$/);
  await Promise.all(Array.from({ length: 8 }, (_, i) => writeFile(join(cwd, `${i}.rb`), 'test\n')));
  assert.equal(run(), output);
  const cache = join(home, '.cache', 'setthemacup', 'tmux-project');
  const entries = await readdir(cache);
  assert.equal(entries.length, 1);
  assert.ok(entries[0]);
  await writeFile(join(cache, entries[0]), '1\nold\nold\n');
  assert.equal(run().split(' | ').at(-1), '    ');
});

test('project widget sanitizes folder names without interpreting percent escapes', async (t) => {
  const { run } = await fixture(t, 'app%Y#\n');
  assert.match(run(), /^app%Y_ \| /);
});

test('project widget handles empty folders, home, and inaccessible paths without git', async (t) => {
  const { home, run } = await fixture(t);
  assert.match(run(), /^project \| .* \| —$/);
  assert.match(run(home), /^~ \| /);
  assert.equal(run(join(home, 'missing')), 'missing | ? | —');
});
