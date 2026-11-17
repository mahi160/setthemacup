import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';

const dev = fileURLToPath(new URL('../../bin/dev', import.meta.url));

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dev-workmux-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, 'my project');
  const bin = join(home, 'bin');
  const log = join(home, 'calls.jsonl');
  await mkdir(cwd);
  await mkdir(bin);
  await writeFile(log, '');
  for (const tool of ['workmux', 'tmux', 'pnpm', 'npm', 'bun']) {
    await writeFile(join(bin, tool), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DEV_TEST_LOG, JSON.stringify({ tool: ${JSON.stringify(tool)}, args, cwd: process.cwd() }) + '\\n');
if (${JSON.stringify(tool)} === 'tmux' && args[0] === 'has-session') process.exit(process.env.DEV_TEST_EXISTS === '1' ? 0 : 1);
process.exit(Number(process.env.DEV_TEST_EXIT || 0));
`, { mode: 0o755 });
  }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const run = (args: string[] = [], env: NodeJS.ProcessEnv = {}) => spawnSync('/bin/bash', [dev, ...args], {
    cwd, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, TMUX: '', DEV_TEST_LOG: log, ...env },
    encoding: 'utf8', timeout: 6000,
  });
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean);
  const call = (tool: string, args: string[]) => JSON.stringify({ tool, args, cwd });
  const clear = () => writeFile(log, '');
  const pkg = (scripts: Record<string, string>) => writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts }));
  return { home, cwd, bin, run, calls, call, clear, pkg };
}

test('worktree add is idempotent, preserves slash branches and resolves --dir with spaces', async (t) => {
  const { cwd, run, calls, call, clear } = await fixture(t);
  const args = ['--dir', cwd, '--worktree', 'feature/search'];
  for (let i = 0; i < 2; i++) {
    await clear();
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await calls(), [call('workmux', ['add', '--open-if-exists', '--mode', 'session', 'feature/search'])]);
  }
  await clear();
  assert.equal(run([...args, '--name', 'search']).status, 0);
  assert.deepEqual(await calls(), [call('workmux', ['add', '--open-if-exists', '--mode', 'session', '--target-name', 'search', 'feature/search'])]);
});

test('removal keeps branches, slugs slash handles and propagates refusal without cleanup', async (t) => {
  const { cwd, run, calls, call, clear } = await fixture(t);
  await writeFile(join(cwd, 'uncommitted.txt'), 'keep me');
  const args = ['--remove-worktree', 'feature/search'];
  assert.equal(run(args).status, 0);
  assert.deepEqual(await calls(), [call('workmux', ['remove', '--keep-branch', 'feature-search'])]);
  await clear();
  assert.equal(run(args, { DEV_TEST_EXIT: '7' }).status, 7);
  assert.deepEqual(await calls(), [call('workmux', ['remove', '--keep-branch', 'feature-search'])]);
  assert.equal(await readFile(join(cwd, 'uncommitted.txt'), 'utf8'), 'keep me');
});

test('invalid arguments fail before any external lifecycle command', async (t) => {
  const { run, calls, cwd } = await fixture(t);
  for (const flag of ['--dir', '--cmd', '--name', '--window', '--worktree', '--remove-worktree']) {
    for (const suffix of [[], [''], ['--run-server'], ['-f']]) {
      const result = run([flag, ...suffix]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /requires a value/);
    }
  }
  for (const args of [
    ['--worktree', 'one', '--remove-worktree', 'two'],
    ['--worktree', 'one', '--cmd', 'echo hi'],
    ['--worktree', 'one', '--window', 'echo hi'],
    ['--remove-worktree', 'one', '--window', 'echo hi'],
    ['--remove-worktree', 'one', '--name', 'custom'],
    ['--run-server', '--run-tests'],
    ['--run-tests', '--run-tests'],
    ['--run-server', '--dir', cwd],
    ['--name', 'custom', '--run-tests'],
    ['--run-server', '--worktree', 'one'],
    ['--run-tests', '--cmd', 'echo hi'],
    ['--unknown'],
    ['--dir', join(cwd, 'missing')],
  ]) assert.equal(run(args).status, 1, args.join(' '));
  assert.deepEqual(await calls(), []);
});

test('missing workmux has an actionable error and no fallback', async (t) => {
  const { bin, run, calls } = await fixture(t);
  await rm(join(bin, 'workmux'));
  const result = run(['--worktree', 'feature'], { PATH: bin });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /workmux is required.*raine\/workmux\/workmux/);
  assert.deepEqual(await calls(), []);
});

test('normal dev retains windows, pane layout, command override and extra windows', async (t) => {
  const { run, calls, call, pkg, cwd } = await fixture(t);
  await pkg({ dev: 'vite', 'test:ui': 'vitest --ui' });
  await writeFile(join(cwd, 'package-lock.json'), '{}');
  const result = run(['--name', '.app:dev', '--cmd', 'custom server', '--window', 'npm run lint', '--window', 'npm run check']);
  assert.equal(result.status, 0, result.stderr);
  const session = '_app_dev';
  assert.deepEqual(await calls(), [
    call('tmux', ['has-session', '-t', session]),
    call('tmux', ['new-session', '-d', '-s', session, '-n', 'editor']),
    call('tmux', ['send-keys', '-t', `${session}:editor`, 'v .', 'C-m']),
    call('tmux', ['new-window', '-t', session, '-n', 'dev']),
    call('tmux', ['send-keys', '-t', `${session}:dev`, 'a -c', 'C-m']),
    call('tmux', ['split-window', '-h', '-l', '20%', '-t', `${session}:dev`]),
    call('tmux', ['send-keys', '-t', `${session}:dev.2`, 'custom server', 'C-m']),
    call('tmux', ['split-window', '-v', '-t', `${session}:dev.2`]),
    call('tmux', ['send-keys', '-t', `${session}:dev.3`, 'npm run test:ui', 'C-m']),
    call('tmux', ['select-pane', '-t', `${session}:dev.3`]),
    call('tmux', ['new-window', '-t', session, '-n', 'git']),
    call('tmux', ['send-keys', '-t', `${session}:git`, 'lazygit', 'C-m']),
    call('tmux', ['new-window', '-t', session, '-n', 'lint']),
    call('tmux', ['send-keys', '-t', `${session}:lint`, 'npm run lint', 'C-m']),
    call('tmux', ['new-window', '-t', session, '-n', 'check']),
    call('tmux', ['send-keys', '-t', `${session}:check`, 'npm run check', 'C-m']),
    call('tmux', ['select-window', '-t', `${session}:editor`]),
    call('tmux', ['attach-session', '-t', session]),
  ]);
});

test('normal dev attaches outside tmux and switches inside, for existing and new sessions', async (t) => {
  const { run, calls, call, clear } = await fixture(t);
  for (const exists of ['0', '1']) {
    for (const tmux of ['', '/isolated/test,1,0']) {
      await clear();
      const result = run(['--name', 'app'], { DEV_TEST_EXISTS: exists, TMUX: tmux });
      assert.equal(result.status, 0, result.stderr);
      const recorded = await calls();
      assert.equal(recorded.at(-1), call('tmux', [tmux ? 'switch-client' : 'attach-session', '-t', 'app']));
      if (exists === '1') assert.equal(recorded.length, 2);
      assert.ok(recorded.every(line => !line.includes('run dev') && !line.includes('run test:ui')));
    }
  }
});

test('helpers share manager detection, use explicit run, and never create sessions', async (t) => {
  const { cwd, run, calls, call, clear, pkg } = await fixture(t);
  await pkg({ dev: 'vite', 'test:ui': 'vitest --ui' });
  for (const [lock, manager] of [
    ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['pnpm-lock.yaml', 'pnpm'], ['package-lock.json', 'npm'], ['', 'pnpm'],
  ] as const) {
    if (lock) await writeFile(join(cwd, lock), '');
    for (const [flag, script] of [['--run-server', 'dev'], ['--run-tests', 'test:ui']] as const) {
      await clear();
      const result = run([flag]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(await calls(), [call(manager, ['run', script])]);
    }
    await clear();
    assert.equal(run(['--name', 'app']).status, 0);
    const recorded = await calls();
    assert.ok(recorded.includes(call('tmux', ['send-keys', '-t', 'app:dev.2', `${manager} run dev`, 'C-m'])));
    assert.ok(recorded.includes(call('tmux', ['send-keys', '-t', 'app:dev.3', `${manager} run test:ui`, 'C-m'])));
    if (lock) await rm(join(cwd, lock));
  }
});

test('helpers return without recursion when package scripts are absent or empty', async (t) => {
  const { run, calls, pkg, cwd } = await fixture(t);
  await writeFile(join(cwd, 'pnpm-lock.yaml'), '');
  const packages: (Record<string, string> | undefined)[] = [undefined, {}, { dev: '', 'test:ui': ' ' }, { other: 'dev test:ui' }];
  for (const scripts of packages) {
    if (scripts) await pkg(scripts);
    for (const flag of ['--run-server', '--run-tests']) {
      const result = run([flag]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(await calls(), []);
    }
  }
});
