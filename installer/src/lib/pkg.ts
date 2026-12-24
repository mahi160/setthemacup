import type { Ctx } from '../types.ts';
import { ensureFormulae } from './brew.ts';
import * as pacman from './pacman.ts';

/** Homebrew names that differ on Arch */
const ARCH_NAMES: Record<string, string> = { gh: 'github-cli' };

export const archName = (name: string) => ARCH_NAMES[name] ?? name;

/** Packages a step depends on, named as in Homebrew, installed before it runs. */
export async function ensurePackages(ctx: Ctx, names: string[]): Promise<void> {
  if (process.platform === 'darwin') return ensureFormulae(ctx, names);
  const todo = await pacman.missing(ctx.sh, names.map(archName));
  if (todo.length) await pacman.install(ctx, todo, `Install ${todo.join(', ')}`);
}
