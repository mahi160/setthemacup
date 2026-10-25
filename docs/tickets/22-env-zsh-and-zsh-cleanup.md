# Shell values from generated env.zsh, zsh cleanup

- **Status:** ready-for-agent
- **Owner:** agent
- **Parent:** [19-config-json-and-simplify.md](19-config-json-and-simplify.md)
- **Blocked by:** [20](20-config-json-drives-git-identity.md)

The installer (Dotfiles step) writes `~/.config/setthemacup/env.zsh` from the merged config: the values the shell and `bin/` scripts need (work dir, work GH user, notes dirs, …). `.zshenv` sources it instead of `private.env`. `note`, `vpn`, `flowd-backup` and the gh work-account hook use those variables.

Cleanup in the same slice: drop `gp`/`gw`, drop the `local.zsh` link and its `.zshrc` comment, remove the `.cargo/env` line from tracked `.zshenv`. `.zprofile` stays untracked and machine-owned; the Homebrew step only ensures its `brew shellenv` line.

## Acceptance
- [ ] Fresh shell has the work/notes variables with no `private.env` present
- [ ] `env.zsh` regenerates on every Dotfiles run and is never committed
- [ ] Tracked zsh files: `.zshenv`, `.zshrc`, theme. No app-installer lines in them
- [ ] `cd` into the work dir still switches `gh` to the work account
