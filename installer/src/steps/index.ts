import type { Step } from '../types.ts';
import { access } from './access.ts';
import { ai } from './ai.ts';
import { backup } from './backup.ts';
import { disk } from './disk.ts';
import { dotfiles } from './dotfiles.ts';
import { extras } from './extras.ts';
import { flowd } from './flowd.ts';
import { gitSsh } from './git-ssh.ts';
import { homebrew } from './homebrew.ts';
import { host } from './host.ts';
import { macos } from './macos.ts';
import { monitor } from './monitor.ts';
import { neovim } from './neovim.ts';
import { cliTools, guiApps } from './packages.ts';
import { privateSettings } from './private.ts';
import { restore } from './restore.ts';
import { serverSettings } from './server.ts';
import { stack } from './stack.ts';
import { system } from './system.ts';

/**
 * Run order. CLI tools first (gh is needed to restore private settings), then config, so the shell is usable early;
 * the server's questions before everything they decide; its disk, SSH access, restore (before anything writes to the config folder), stack, backups and monitoring after private settings (their config) and the SSH keys; slow GUI installs go late; macOS settings last (they restart Dock/Finder).
 */
export const steps: Step[] = [system, homebrew, cliTools, privateSettings, serverSettings, dotfiles, gitSsh, disk, access, restore, stack, backup, monitor, host, neovim, ai, extras, flowd, guiApps, macos];
