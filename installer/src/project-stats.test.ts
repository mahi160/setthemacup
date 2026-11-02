import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseProjectStats } from './project-stats.ts';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const widget = join(repo, 'bin', 'tmux-git');
const collector = fileURLToPath(new URL('./project-stats.ts', import.meta.url));
const plain = (value: string) => value.replace(/#\[[^\]]*\]/g, '');
const snapshot = {
  infoFields: [
    { LocInfo: { linesOfCode: 1200 } },
    { SizeInfo: { repoSize: 1536, fileCount: 5 } },
    { LanguagesInfo: { languagesWithPercentage: [
      { language: 'Html', percentage: 10 }, { language: 'Bash', percentage: 20 },
      { language: 'TypeScript', percentage: 60 }, { language: 'Sh', percentage: 10 },
    ] } },
  ],
};

let onefetchAvailable = false;
try {
  execFileSync('onefetch', ['--version'], { stdio: 'ignore' });
  onefetchAvailable = true;
} catch { /* Onefetch integration requires the optional macOS CLI tool. */ }

test('project totals and language ranking come directly from Onefetch fields', () => {
  assert.deepEqual(parseProjectStats(snapshot), { lines: 1200, bytes: 1536, icons: '  ' });
  assert.equal(execFileSync(process.execPath, [collector], {
    input: JSON.stringify(snapshot), encoding: 'utf8',
  }), '1.5K\n  \n1.2k\n');
});

test('Onefetch responses are validated instead of turning malformed totals into zero', () => {
  for (const input of [null, {}, { infoFields: [] }, { infoFields: [null] },
    { infoFields: [{ LocInfo: { linesOfCode: '1200' } }] },
    { infoFields: [{ LocInfo: { linesOfCode: -1 } }] },
    { infoFields: [{ SizeInfo: { repoSize: Infinity } }] },
    { infoFields: [{ LanguagesInfo: { languagesWithPercentage: [{ language: 'TypeScript', percentage: 101 }] } }] },
  ]) assert.throws(() => parseProjectStats(input));
  assert.equal(execFileSync(process.execPath, [collector], {
    input: '{broken', encoding: 'utf8',
  }), '?\n—\n?\n');
});

test('Onefetch zero counts and unknown languages render safely with at most five icons', () => {
  assert.deepEqual(parseProjectStats({ infoFields: [
    { LocInfo: { linesOfCode: 0 } }, { SizeInfo: { repoSize: 0 } },
    { LanguagesInfo: { languagesWithPercentage: [] } },
  ] }), { lines: 0, bytes: 0, icons: '—' });
  const languages = ['Rust', 'Go', 'Python', 'Java', 'Css', 'constructor', '#[bg=red]'];
  const result = parseProjectStats({ infoFields: [
    { LocInfo: { linesOfCode: 1 } }, { SizeInfo: { repoSize: 1 } },
    { LanguagesInfo: { languagesWithPercentage: languages.map((language, i) => ({ language, percentage: 20 - i })) } },
  ] });
  assert.equal(result.icons, '    ');
  assert.doesNotMatch(result.icons, /constructor|bg=red/);
});

test('real Onefetch statistics are cached privately and compact tmux output is preserved', { skip: !onefetchAvailable }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'onefetch-stats-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const run = (cwd = repo) => plain(execFileSync('bash', [widget, cwd, 'stats'], {
    env: { ...process.env, HOME: home, SETTHEMACUP: repo }, encoding: 'utf8', timeout: 6000,
  }));
  const output = run();
  assert.match(output, /^󰅩 [\d.kmbt]+ · 󰋊 [\d.bkMGTPE]+ \| /);
  const cacheDir = join(home, '.cache', 'setthemacup', 'tmux-project');
  const entries = await readdir(cacheDir);
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.ok(entry?.startsWith('onefetch-'));
  assert.ok(entry);
  const cache = join(cacheDir, entry);
  assert.equal((await stat(cacheDir)).mode & 0o777, 0o700);
  assert.equal((await stat(cache)).mode & 0o777, 0o600);
  assert.equal((await readFile(cache, 'utf8')).trimEnd().split('\n').length, 4);
  await writeFile(cache, `${Math.floor(Date.now() / 1000)}\n1K\n\n1.2k\n`);
  assert.equal(run(), '󰅩 1.2k · 󰋊 1k | ');
  await writeFile(cache, '1\nold\nold\nold\n');
  assert.equal(run(), output);
  assert.equal(run(home), '󰅩 ? · 󰋊 ? | —');
});
