import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  FRESH_MS, MAX_AGE_MS, PROVIDER_ICONS, SubscriptionUsage, isQuotaProvider,
  parseUsage, quotaParts, renderTmuxUsage,
} from '../../dotfiles/pi/.pi/agent/extensions/lib/subscription-usage.mts';

const START = 1_800_000_000_000;
const oauth = { type: 'oauth', access: 'test-access', refresh: 'test-refresh', expires: START + 3_600_000 };
const anthropic = { five_hour: { utilization: 28 }, seven_day: { utilization: 59 } };

async function fixture(t: TestContext, fetcher: typeof fetch) {
  const home = await mkdtemp(join(tmpdir(), 'pi-usage-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const authPath = join(home, 'auth.json');
  const cacheDir = join(home, 'cache');
  await writeFile(authPath, JSON.stringify({ anthropic: oauth, 'openai-codex': { ...oauth, accountId: 'test-account' } }));
  let now = START;
  const options = { authPath, cacheDir, fetcher, now: () => now };
  return { authPath, cacheDir, reader: new SubscriptionUsage(options), options, advance: (ms: number) => { now += ms; } };
}

function success(data: unknown = anthropic) {
  return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
}

test('quota parsers convert used to remaining without making absent windows look full', () => {
  assert.deepEqual(parseUsage('anthropic', anthropic), [{ label: '5h', remaining: 72 }, { label: '7d', remaining: 41 }]);
  assert.deepEqual(parseUsage('anthropic', { five_hour: { utilization: 100 }, seven_day: null }), [{ label: '5h', remaining: 0 }]);
  assert.deepEqual(parseUsage('anthropic', { five_hour: null, seven_day: null }), []);
  assert.throws(() => parseUsage('anthropic', {}));
  for (const value of [null, '5', -1, 101, Infinity]) {
    assert.throws(() => parseUsage('anthropic', { five_hour: { utilization: value } }));
  }
});

test('Codex windows are classified by actual duration, not primary/secondary position', () => {
  assert.deepEqual(parseUsage('openai-codex', { rate_limit: {
    primary_window: { limit_window_seconds: 604_800, used_percent: 82 },
    secondary_window: { limit_window_seconds: 18_000, used_percent: 93 },
  } }), [{ label: '5h', remaining: 7 }, { label: '7d', remaining: 18 }]);
  assert.deepEqual(parseUsage('openai-codex', { rate_limit: { primary_window: { limit_window_seconds: 86_400, used_percent: 15 } } }), []);
  assert.deepEqual(parseUsage('openai-codex', { rate_limit: null }), []);
  assert.throws(() => parseUsage('openai-codex', { rate_limit: 'bad' }));
  assert.equal(isQuotaProvider('openai'), false);
  assert.equal(isQuotaProvider('openai-codex'), true);
});

test('quota formatting distinguishes zero, fresh, stale, expired, and unsupported', () => {
  const snapshot = { fetchedAt: START, windows: [{ label: '5h' as const, remaining: 0 }, { label: '7d' as const, remaining: 41 }] };
  assert.deepEqual(quotaParts(snapshot, START), [{ label: '5h', text: '100%', tone: 'error' }, { label: '7d', text: '59%', tone: 'success' }]);
  assert.deepEqual(quotaParts(snapshot, START + FRESH_MS).map(p => [p.text, p.tone]), [['100%~', 'dim'], ['59%~', 'dim']]);
  assert.deepEqual(quotaParts(snapshot, START + MAX_AGE_MS).map(p => p.text), ['—', '—']);
  assert.deepEqual(quotaParts(undefined, START).map(p => p.text), ['—', '—']);
  assert.deepEqual(quotaParts({ fetchedAt: START, windows: [] }, START), []);
  for (const [remaining, tone] of [[20, 'error'], [21, 'warning'], [40, 'warning'], [41, 'success']] as const) {
    assert.equal(quotaParts({ fetchedAt: START, windows: [{ label: '5h', remaining }] }, START)[0]?.tone, tone);
  }
});

test('tmux uses compact 5h/7d used percentages and theme variables', () => {
  const output = renderTmuxUsage({
    'openai-codex': { fetchedAt: START, windows: [{ label: '5h', remaining: 7 }, { label: '7d', remaining: 18 }] },
    anthropic: { fetchedAt: START, windows: [{ label: '5h', remaining: 6 }, { label: '7d', remaining: 99 }] },
  }, START);
  const plain = output.replace(/#\[[^\]]*\]/g, '');
  assert.equal(plain, ` ${PROVIDER_ICONS['openai-codex']}  93%/82% | ${PROVIDER_ICONS.anthropic}  94%/1% `);
  assert.match(output, /@thm_acc3/);
  assert.match(output, /@thm_success/);
  assert.doesNotMatch(output, /5h|7d|▰|#[a-f0-9]{6}/);
  assert.equal(renderTmuxUsage({}, START), '');
  assert.equal(renderTmuxUsage({ 'openai-codex': { fetchedAt: 0 } }, START), '');
});

test('Claude displays used percentages consistently across both windows', () => {
  const windows = parseUsage('anthropic', { five_hour: { utilization: 14 }, seven_day: { utilization: 99 } });
  const parts = quotaParts({ fetchedAt: START, windows }, START);
  assert.deepEqual(parts.map(p => [p.text, p.tone]), [['14%', 'success'], ['99%', 'error']]);
});

test('fresh quota is cached across instances, written privately, and never stores credentials', async (t) => {
  let calls = 0;
  const f = await fixture(t, async (_url, init) => {
    calls++;
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-access');
    assert.equal(new Headers(init?.headers).get('anthropic-beta'), 'oauth-2025-04-20');
    assert.equal(init?.redirect, 'error');
    return success();
  });
  const first = await f.reader.refresh('anthropic');
  assert.deepEqual(first?.windows, parseUsage('anthropic', anthropic));
  await new SubscriptionUsage(f.options).refresh('anthropic');
  assert.equal(calls, 1);
  const files = await readdir(f.cacheDir);
  assert.equal(files.length, 1);
  const path = join(f.cacheDir, files[0] ?? '');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(f.cacheDir)).mode & 0o777, 0o700);
  assert.doesNotMatch(await readFile(path, 'utf8'), /test-access|test-refresh|test-account|Authorization/);
  f.advance(FRESH_MS);
  await f.reader.refresh('anthropic');
  assert.equal(calls, 2);
});

test('concurrent readers coalesce using the shared process lock', async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return success(); });
  await Promise.all(Array.from({ length: 8 }, () => new SubscriptionUsage(f.options).refresh('anthropic')));
  assert.equal(calls, 1);
  assert.deepEqual((await f.reader.refresh('anthropic'))?.windows, parseUsage('anthropic', anthropic));
});

test('Codex requests use pi OAuth account headers and do not write auth.json', async (t) => {
  const f = await fixture(t, async (url, init) => {
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
    assert.equal(new Headers(init?.headers).get('chatgpt-account-id'), 'test-account');
    return success({ rate_limit: { primary_window: { used_percent: 93, limit_window_seconds: 18_000 } } });
  });
  const before = await readFile(f.authPath, 'utf8');
  assert.deepEqual((await f.reader.refresh('openai-codex'))?.windows, [{ label: '5h', remaining: 7 }]);
  assert.equal(await readFile(f.authPath, 'utf8'), before);
});

test('HTTP failures preserve last success and honor persistent Retry-After backoff', async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => ++calls === 1 ? success() : new Response('', { status: 429, headers: { 'Retry-After': '600' } }));
  await f.reader.refresh('anthropic');
  f.advance(FRESH_MS);
  const failed = await f.reader.refresh('anthropic');
  assert.equal(failed?.fetchedAt, START);
  assert.equal(quotaParts(failed, START + FRESH_MS)[0]?.text, '28%~');
  f.advance(599_999);
  await new SubscriptionUsage(f.options).refresh('anthropic');
  assert.equal(calls, 2);
  f.advance(1);
  const expired = await f.reader.refresh('anthropic');
  assert.equal(calls, 3);
  assert.equal(quotaParts(expired, START + MAX_AGE_MS)[0]?.text, '—');
});

test('malformed responses and network failures cannot become 100% remaining', async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    if (calls === 1) return success({ five_hour: {} });
    throw new Error('offline');
  });
  const failed = await f.reader.refresh('anthropic');
  assert.equal(quotaParts(failed, START)[0]?.text, '—');
  f.advance(60_000);
  await f.reader.refresh('anthropic');
  f.advance(60_000);
  await f.reader.refresh('anthropic');
  assert.equal(calls, 2);
  f.advance(60_000);
  await f.reader.refresh('anthropic');
  assert.equal(calls, 3);
});

test('expired credentials retain a stale snapshot without trying to refresh tokens', async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return success(); });
  await f.reader.refresh('anthropic');
  await writeFile(f.authPath, JSON.stringify({ anthropic: { ...oauth, expires: START } }));
  f.advance(FRESH_MS);
  const snapshot = await f.reader.refresh('anthropic');
  assert.equal(calls, 1);
  assert.equal(quotaParts(snapshot, START + FRESH_MS)[0]?.text, '28%~');
});

test('logout, API keys, and a different login never inherit another account quota', async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return success(); });
  await f.reader.refresh('anthropic');
  for (const auth of [{}, { anthropic: { type: 'api_key', key: 'test-key' } }]) {
    await writeFile(f.authPath, JSON.stringify(auth));
    assert.equal(await f.reader.refresh('anthropic'), undefined);
  }
  await writeFile(f.authPath, JSON.stringify({ anthropic: { ...oauth, refresh: 'different-login' } }));
  await f.reader.refresh('anthropic');
  assert.equal(calls, 2);
});

test('a login changed during a fetch cannot publish the previous account quota', async (t) => {
  let authPath = '';
  const f = await fixture(t, async () => {
    await writeFile(authPath, JSON.stringify({ anthropic: { ...oauth, refresh: 'another-login' } }));
    return success();
  });
  authPath = f.authPath;
  assert.equal(await f.reader.refresh('anthropic'), undefined);
  assert.deepEqual(await readdir(f.cacheDir), []);
});

test('tmux preserves 5h / 7d positions when only one window is supported', () => {
  const output = renderTmuxUsage({ anthropic: { fetchedAt: START, windows: [{ label: '7d', remaining: 99 }] } }, START);
  assert.equal(output.replace(/#\[[^\]]*\]/g, ''), ` ${PROVIDER_ICONS.anthropic}  —/1% `);
});

test('invalid cache JSON is rebuilt and cancellation releases the lock', async (t) => {
  const f = await fixture(t, async () => success());
  await f.reader.refresh('anthropic');
  const [filename] = await readdir(f.cacheDir);
  assert.ok(filename);
  await writeFile(join(f.cacheDir, filename), '{broken');
  assert.deepEqual((await f.reader.refresh('anthropic'))?.windows, parseUsage('anthropic', anthropic));
  f.advance(FRESH_MS);
  const controller = new AbortController();
  const reader = new SubscriptionUsage({ ...f.options, fetcher: async () => { controller.abort(); throw new Error('aborted'); } });
  await reader.refresh('anthropic', controller.signal);
  assert.deepEqual(await readdir(f.cacheDir), [filename]);
});
