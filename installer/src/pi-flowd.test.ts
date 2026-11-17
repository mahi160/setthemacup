import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from './lib/config.ts';
import { Logger } from './lib/log.ts';
import { Shell } from './lib/sh.ts';
import { FLOWD_AI_COMMAND, flowd } from './steps/flowd.ts';
import type { Ctx } from './types.ts';

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'installer-pi-flowd-')));
  const home = join(root, 'home');
  const repo = join(root, 'repo "quoted" with spaces');
  const log = new Logger(join(root, 'logs'));
  const config = loadConfig(repo, [], home);
  const results: string[] = [];
  const ctx: Ctx = {
    repo, home, log, config, dryRun: false, yes: true, env: {}, backups: [], sh: new Shell(log, true),
    async task(title, fn) {
      if (!['Private planning config', 'Config'].includes(title)) return true;
      const result = await fn(() => {});
      if (result) results.push(result);
      return true;
    },
    interactive: async (_title, fn) => fn(),
    confirm: async () => { throw new Error('run must not prompt'); },
    warn: (text) => { results.push(text); },
  };
  const privatePath = join(home, '.config/pi-flowd/config.json');
  const yamlPath = join(home, '.config/flowd/config.yaml');
  const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  return { root, home, repo, log, ctx, results, privatePath, yamlPath, put };
}

test('private overlay defaults empty and accepts only the added string setting without changing the public file', () => {
  const f = fixture();
  try {
    assert.equal(f.ctx.config.flowd.privateJournalVaultDir, '');
    const overlay = join(f.root, 'overlay.json');
    f.put(overlay, JSON.stringify({ flowd: { privateJournalVaultDir: '~/private-vault' } }));
    assert.equal(loadConfig(f.repo, [overlay], f.home).flowd.privateJournalVaultDir, join(f.home, 'private-vault'));
    f.put(overlay, '{"flowd":{"privateJournalVaultDir":true}}');
    assert.throws(() => loadConfig(f.repo, [overlay], f.home), /must be a string/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('dry-run creates nothing; fresh/repeat config is private, mode 0600, YAML argv is quoted and stats stay unchanged', async () => {
  const f = fixture();
  try {
    const vault = join(f.home, 'private-vault-sentinel');
    f.ctx.config.flowd.privateJournalVaultDir = vault;
    f.ctx.dryRun = true;
    await flowd.run(f.ctx);
    assert.equal(existsSync(f.privatePath), false);
    assert.equal(existsSync(f.yamlPath), false);
    f.ctx.dryRun = false;
    await flowd.run(f.ctx);
    const privateText = readFileSync(f.privatePath, 'utf8');
    const yaml = readFileSync(f.yamlPath, 'utf8');
    assert.deepEqual(JSON.parse(privateText), {
      vaultDir: vault, stateDir: join(f.home, '.local/state/pi-flowd'), sessionsDir: join(f.home, '.pi/agent/sessions'), publishedJournalDir: join(f.home, '.local/share/flowd/journal'),
    });
    assert.equal(statSync(f.privatePath).mode & 0o777, 0o600);
    const argv = yaml.split('\n').find((line) => line.startsWith('private_journal_command: '));
    assert.ok(argv);
    assert.deepEqual(JSON.parse(argv.slice('private_journal_command: '.length)), [join(f.repo, 'bin/pi-flowd'), 'sync']);
    assert.equal(FLOWD_AI_COMMAND, 'pi -p --model anthropic/claude-haiku-5-5:low');
    assert.ok(yaml.includes(`ai_command: "${FLOWD_AI_COMMAND}"`));
    assert.match(yaml, /ai_prompt: "Summarize this coding session in 2 short sentences\."/);
    assert.match(yaml, /ai_session_paths:\n  pi: ~\/\.pi\/agent\/sessions/);
    assert.doesNotMatch(yaml, /private-vault-sentinel|vaultDir|stateDir/);
    await flowd.run(f.ctx);
    assert.equal(readFileSync(f.privatePath, 'utf8'), privateText);
    assert.equal(readFileSync(f.yamlPath, 'utf8'), yaml);
    assert.doesNotMatch(readFileSync(f.log.path, 'utf8') + f.results.join('\n'), /private-vault-sentinel/);
    assert.match((await flowd.nextSteps?.(f.ctx))?.join('\n') ?? '', /older fw does not activate/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('existing validated private config enables the pipeline without an overlay and preserves both hand edits', async () => {
  const f = fixture();
  try {
    const text = JSON.stringify({ vaultDir: join(f.home, 'manual-vault'), stateDir: join(f.home, 'manual-state') }, null, 4) + '\n';
    f.put(f.privatePath, text);
    await flowd.run(f.ctx);
    assert.equal(readFileSync(f.privatePath, 'utf8'), text);
    assert.match(readFileSync(f.yamlPath, 'utf8'), /private_journal_command:/);
    const yaml = 'ai_command: "custom stats command"\n';
    f.put(f.yamlPath, yaml);
    f.ctx.config.flowd.privateJournalVaultDir = join(f.home, 'different-vault');
    await flowd.run(f.ctx);
    assert.equal(readFileSync(f.privatePath, 'utf8'), text);
    assert.equal(readFileSync(f.yamlPath, 'utf8'), yaml);
    assert.ok(f.results.includes('kept (hand-edited)'));
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('missing/invalid/overlapping private config does not break existing stats or expose a vault in diagnostics', async () => {
  const f = fixture();
  try {
    await flowd.run(f.ctx);
    assert.equal(existsSync(f.privatePath), false);
    assert.doesNotMatch(readFileSync(f.yamlPath, 'utf8'), /private_journal_command:/);
    assert.match((await flowd.nextSteps?.(f.ctx))?.join('\n') ?? '', /private config missing/);
    const invalid = JSON.stringify({ vaultDir: join(f.home, '.local/share/flowd/journal/private-sentinel') });
    f.put(f.privatePath, invalid);
    await flowd.run(f.ctx);
    assert.equal(readFileSync(f.privatePath, 'utf8'), invalid);
    assert.doesNotMatch(readFileSync(f.yamlPath, 'utf8'), /private_journal_command:/);
    assert.ok(readFileSync(f.yamlPath, 'utf8').includes(FLOWD_AI_COMMAND));
    assert.match(f.results.join('\n'), /private config invalid/);
    assert.doesNotMatch(f.results.join('\n') + readFileSync(f.log.path, 'utf8'), /private-sentinel/);
    const standaloneInvalid = JSON.stringify({ vaultDir: join(f.home, 'standalone-publication/vault'), publishedJournalDir: join(f.home, 'standalone-publication') });
    f.put(f.privatePath, standaloneInvalid);
    await flowd.run(f.ctx);
    assert.equal(readFileSync(f.privatePath, 'utf8'), standaloneInvalid);
    assert.doesNotMatch(readFileSync(f.yamlPath, 'utf8'), /private_journal_command:/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
