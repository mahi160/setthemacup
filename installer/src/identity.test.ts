import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identity } from './steps/git-ssh.ts';
import type { Ctx } from './types.ts';

const ctx = (git: { name: string; email: string }, env: Record<string, string>) => ({ config: { git }, env }) as unknown as Ctx;

test('git identity: private.env fills in what config.json leaves empty', () => {
  const env = { GIT_NAME: 'me', GIT_EMAIL: 'me@example.com' };
  assert.deepEqual(identity(ctx({ name: '', email: '' }, env)), { name: 'me', email: 'me@example.com' });
  assert.deepEqual(identity(ctx({ name: 'set', email: '' }, env)), { name: 'set', email: 'me@example.com' });
  assert.deepEqual(identity(ctx({ name: '', email: '' }, {})), { name: '', email: '' });
});
