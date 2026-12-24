import type { Ctx } from '../types.ts';
import { plural } from './fs.ts';
import type { Shell } from './sh.ts';

/** Names not installed. `pacman -T` counts a package that provides the name as installed. */
export async function missing(sh: Shell, names: string[]): Promise<string[]> {
  const r = await sh.capture('pacman', ['-T', ...names]);
  return r.stdout.split('\n').filter(Boolean);
}

/** Install whatever is missing from the official repos in one batched call. */
export async function install(ctx: Ctx, names: string[], title: string): Promise<void> {
  const todo = await missing(ctx.sh, names);
  if (!todo.length) {
    await ctx.task(title, async () => `all ${names.length} installed`);
    return;
  }
  await ctx.task(`${title}: ${plural(todo.length, 'package')}`, async (progress) => {
    await ctx.sh.run('sudo', ['-A', 'pacman', '-S', '--needed', '--noconfirm', ...todo], { onLine: progress });
    return todo.join(', ');
  });
}

/** makepkg refuses to run as root: build as the user, it calls sudo itself to install. */
const BUILD_YAY =
  'dir="$(mktemp -d)" && trap \'rm -rf "$dir"\' EXIT && git clone https://aur.archlinux.org/yay-bin.git "$dir/yay-bin" && cd "$dir/yay-bin" && makepkg -si --needed --noconfirm';

/** Install whatever is missing from the AUR with yay, building yay-bin first if there is no yay. */
export async function installAur(ctx: Ctx, names: string[], title: string): Promise<void> {
  const todo = await missing(ctx.sh, names);
  if (!todo.length) {
    await ctx.task(title, async () => `all ${names.length} installed`);
    return;
  }
  if (!(await ctx.sh.has('yay'))) {
    const built = await ctx.task('Install yay', async (progress) => {
      await ctx.sh.bash(BUILD_YAY, { onLine: progress });
    });
    if (!built) return;
  }
  await ctx.task(`${title}: ${plural(todo.length, 'package')}`, async (progress) => {
    await ctx.sh.run('yay', ['-S', '--needed', '--noconfirm', ...todo], { onLine: progress });
    return todo.join(', ');
  });
}
