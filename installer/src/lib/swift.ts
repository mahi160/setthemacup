import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx } from '../types.ts';
import { exists } from './fs.ts';

export const binPath = (ctx: Ctx, name: string) => join(ctx.home, '.local/bin', name);
const srcPath = (ctx: Ctx, name: string) => join(ctx.repo, 'installer/swift', `${name}.swift`);

/** Compile the named Swift tool when any of its sources is newer than the binary. */
export async function compile(ctx: Ctx, name: string, ...support: string[]): Promise<boolean> {
  const bin = binPath(ctx, name);
  const sources = [name, ...support].map((source) => srcPath(ctx, source));
  if (exists(bin)) {
    const builtAt = statSync(bin).mtimeMs;
    if (sources.every((source) => statSync(source).mtimeMs <= builtAt)) return false;
  }
  await ctx.sh.run('swiftc', ['-O', ...sources, '-o', bin]);
  return true;
}
