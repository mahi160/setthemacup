# setthemacup

One command from a fresh Mac to my full dev environment.

```bash
curl -fsSL https://raw.githubusercontent.com/mahi160/setthemacup/main/bootstrap.sh | bash
```

**Everything it installs and changes: [mahi160.github.io/setthemacup](https://mahi160.github.io/setthemacup/)**

---

## How it works

**You answer everything in the first few minutes, then it runs on its own.**

1. **`bootstrap.sh`** asks for your Mac password once, installs Xcode Command Line Tools silently, clones this repo (→ `~/.setup`), and installs fnm, Node.js LTS and pnpm.
2. **Questions:** the checklist (everything selected), "restart when done?", then a GitHub login in Brave, installed first so nothing opens Safari (private settings + SSH key upload) and passphrases for any new SSH keys.
3. **Unattended:** everything below. Sudo prompts mid-run (a `.pkg` app) are answered with the password from step 1, which is kept in a private temp file and deleted when the run ends.

| Step | What |
|---|---|
| Homebrew | Always runs |
| CLI tools | git, gh, neovim, tmux, fzf, lazygit, delta, ripgrep, fd, … plus pnpm globals (pi) |
| Dotfiles + theme | oh-my-zsh, then zsh, git, ghostty, tmux, nvim, lazygit, fastfetch and pi configs via GNU stow |
| Private settings | Restores your private values from your private GitHub repo (or asks once) |
| Git + SSH | Identity (personal + work via `includeIf`), SSH keys with Keychain passphrase, optional upload to GitHub |
| Neovim | LazyVim plugins |
| AI skills | Agent skills for pi |
| Extras | Helper commands, Swift tools, SMB auto-mount, daily list sync, weekly cleanup |
| flowd | Coding-time tracker, journal + database restore, daily database backup |
| GUI apps | Ghostty, Brave, Tinycast, Slack, OrbStack, fonts, … |
| macOS settings | 100+ defaults, Caps Lock → Control, ⌘Space for Tinycast, display scaling |

3. **At the end** you get a summary and a "What's next" checklist of the few things that need a human (sign-ins, permissions, a restart). It's also saved to `~/.setup/logs/next-steps.md`.

Every step checks what's already done, so re-running is safe. Real files in the way are moved to `~/.setup-backup/<date>/`, never overwritten.

## Re-running

```bash
setup                  # checklist
setup --list           # what's done
setup --only git,nvim  # just these (Homebrew always runs)
setup --dry-run        # show the commands, change nothing
setup --yes            # everything, no prompts
setup --sync           # update the lists from what you installed/removed by hand
```

A daily job runs `setup --sync`: install something by hand (`brew install`, `pnpm add -g`, `npx skills add`) and it lands in the lists under **Inbox**; uninstall something and it drops out. You get a notification and commit when ready.

## Private values

This repo is public. Everything personal (git identity, work folder, notes vaults, SMB shares, VPN gateways, machine-only aliases) lives in a **private** repo, `<you>/setthemacup-private`, cloned to `~/.config/setthemacup`:

- **New Mac:** run the one-liner. After CLI tools, the *Private settings* step logs in with `gh` and clones that repo. Nothing to type.
- **Very first time:** there's no such repo yet, so it asks each value once ([what it asks](private.env.example)) and creates the private repo from your answers.
- **Changes:** edit files in `~/.config/setthemacup`; the daily sync commits and pushes them.

The flowd database is backed up daily to a private release on your journal repo and restored from there on a new Mac.

## Layout

```
bootstrap.sh          entry point
installer/            the installer package (package.json, node_modules)
  src/                steps/, lib/, data/ (apps.json, pnpm.json, skills.json, macOS defaults, keybinds)
  swift/              Swift tools compiled on install
bin/                  helper commands, linked into ~/.local/bin
dotfiles/             configs, stowed into $HOME
docs/                 the generated details page, ADRs, tickets
```

Change packages in `installer/src/data/apps.json` (or let the sync do it) and macOS settings in `installer/src/data/defaults.ts`, then `pnpm run docs` (from `installer/`) to refresh the page.

## Commands it adds

| Command | What |
|---|---|
| `v` | Neovim (LazyVim) |
| `lg` / `ld` | lazygit / lazydocker |
| `dev` | tmux dev session for a project; [worktree usage](docs/workmux.md) |
| `a` | pi coding agent |
| `vpn` | FortiGate VPN with SSO (`vpn <name>`, or pick with fzf) |
| `theme` | cycle the terminal/editor theme |
| `note` | quick note to your notes folder |
| `pokemon-bg` / Alt+Q | new Ghostty background |
| `z <dir>` | jump to a frequent directory |
| `update` | pull this repo, relink dotfiles, reload the shell |
