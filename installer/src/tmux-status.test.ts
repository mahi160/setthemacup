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
  // onefetch needs a repo with at least one commit
  const commit = () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'init');
  };
  return { home, cwd, run, commit };
}

test('tmux quotas label both windows, dim icons, and separate providers with a pipe', () => {
  const output = renderTmuxUsage({
    'openai-codex': { fetchedAt: START, windows: [{ label: '5h', remaining: 97 }, { label: '7d', remaining: 84 }] },
    anthropic: { fetchedAt: START, windows: [{ label: '5h', remaining: 100 }, { label: '7d', remaining: 1 }] },
  }, START);
  assert.equal(plain(output), ` ${PROVIDER_ICONS['openai-codex']} 5h 3% · 7d 16% | ${PROVIDER_ICONS.anthropic} 5h 0% · 7d 99% `);
  assert.ok(output.includes(`#[fg=#{@thm_gray}]${PROVIDER_ICONS.anthropic}`));
  assert.ok(output.includes('#[fg=#{@thm_fg}]3%'));
  assert.ok(output.includes('#[fg=#{@thm_acc3}]99%'));
  assert.doesNotMatch(output, /@thm_success|\//);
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

test('tmux hides a provider whose weekly quota is used up, and says so when all are', () => {
  const open = { fetchedAt: START, windows: [{ label: '5h' as const, remaining: 50 }, { label: '7d' as const, remaining: 50 }] };
  const weeklyOut = { fetchedAt: START, windows: [{ label: '5h' as const, remaining: 50 }, { label: '7d' as const, remaining: 0 }] };
  const sessionOut = { fetchedAt: START, windows: [{ label: '5h' as const, remaining: 0 }, { label: '7d' as const, remaining: 50 }] };
  assert.equal(plain(renderTmuxUsage({ 'openai-codex': open, anthropic: weeklyOut }, START)), ` ${PROVIDER_ICONS['openai-codex']} 5h 50% \u00b7 7d 50% `);
  assert.match(plain(renderTmuxUsage({ anthropic: sessionOut }, START)), /5h 100%/);
  assert.equal(plain(renderTmuxUsage({ 'openai-codex': weeklyOut, anthropic: weeklyOut }, START)), ' out of token, out of mind ');
  // Expired readings are not trusted to hide anything.
  assert.match(plain(renderTmuxUsage({ anthropic: weeklyOut }, START + MAX_AGE_MS)), /7d \u2014/);
});

test('project widget ranks and groups file types, ignores generated files, and caches scans', async (t) => {
  const { home, cwd, run, commit } = await fixture(t);
  const files = ['one.ts', 'two.tsx', 'three.mts', 'one.py', 'two.py', 'one.js', 'one.css', 'one.json', 'one.md'];
  await Promise.all(files.map(file => writeFile(join(cwd, file), 'test\n')));
  const excluded = ['node_modules', 'dist', 'build', '.next', '.turbo', '.cache', 'coverage', 'target', '.venv', 'venv', 'vendor', 'ignored'];
  for (const dir of excluded) {
    await mkdir(join(cwd, dir));
    await Promise.all(Array.from({ length: 6 }, (_, i) => writeFile(join(cwd, dir, `${i}.rb`), 'test\n')));
  }
  // onefetch skips what git ignores, so real repos keep generated folders out via .gitignore
  await writeFile(join(cwd, '.gitignore'), excluded.map(dir => `${dir}/\n`).join(''));
  await symlink(join(cwd, 'ignored'), join(cwd, 'linked'));
  commit();
  const output = run();
  assert.match(output, /^project \|\s*\d+(?:\.\d+)?[BKMGTP]? \| /);
  // TypeScript (ts + tsx), Python, CSS, JavaScript; onefetch skips JSON and Markdown by default
  assert.equal(output.split(' | ').at(-1), '\ue628 \ue606 \ue749 \ue60c');
  assert.equal(run(cwd, 'files'), '\ue628 \ue606 \ue749 \ue60c');
  assert.match(run(cwd, 'size'), /^\d+(?:\.\d+)? (?:[KMGTPE]i)?B$/);
  await Promise.all(Array.from({ length: 8 }, (_, i) => writeFile(join(cwd, `${i}.rb`), 'test\n')));
  assert.equal(run(), output);
  const cache = join(home, '.cache', 'setthemacup', 'tmux-project');
  const entries = await readdir(cache);
  assert.equal(entries.length, 1);
  assert.ok(entries[0]);
  await writeFile(join(cache, entries[0]), '1\nold\nold\n');
  assert.equal(run().split(' | ').at(-1), '\ue791 \ue628 \ue606 \ue749 \ue60c');
});

test('project widget sanitizes folder names without interpreting percent escapes', async (t) => {
  const { run, commit } = await fixture(t, 'app%Y#\n');
  commit();
  assert.match(run(), /^app%Y_ \| /);
});

test('project widget shows nothing outside git repos or for inaccessible paths', async (t) => {
  const { home, run } = await fixture(t);
  assert.equal(run(), '');
  assert.equal(run(home), '');
  assert.equal(run(join(home, 'missing')), '');
});
