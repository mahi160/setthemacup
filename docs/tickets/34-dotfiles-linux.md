# Dotfiles and helper commands on Linux

- **Status:** done
- **Owner:** agent
- **Size:** S
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [32](32-pacman-and-system-step.md)

## Read first
`steps/dotfiles.ts`, `steps/extras.ts` (how `bin/` is linked), `dotfiles/ssh/.ssh/config`, `dotfiles/zsh/`, `bin/theme`.

## Do
1. `dotfiles.ts`: skip the `ghostty` package on Linux.
2. On Linux, also link the portable `bin/` commands: `dev note quick-note quick-learn theme tmux-git tmux-pi claude-tmux tmux-tokensbal pi-qna pi-prune`.
3. SSH config: add `IgnoreUnknown UseKeychain` above `UseKeychain` (without it Linux `ssh` refuses the whole file).
4. `.zshrc`: load the `brew` plugin only on macOS.
5. Guard `osascript` in `bin/theme`.

## Done when
- [x] In the test container, `setup --only dotfiles --yes` runs for real, `zsh -ic exit` prints no errors, and `ssh -G github.com` succeeds.
- [x] macOS links are unchanged.

## Notes
- `bin/tmux-pi` was never committed (`tmux.conf` binds it, AGENTS.md describes it). It is in the Linux list and gets linked once the file exists; `C-a /` does nothing until then.
- `test:arch` now does the real run (`installer/test/dotfiles.sh`, about 80s): `bootstrap.sh --only dotfiles --yes` with the required system step, then `zsh -lic exit` on a pty and `ssh -G`. It needs GitHub and the AUR. The system step needed no fix.
- `ssh` accepts the `Include` of the missing OrbStack file.
- `zsh -ic exit` prints nothing but returns 1: the last test in `.zshrc` (work CA file) is false. Same on macOS; left as is.
- On Linux `theme` does not live-reload running nvim: it looks for sockets under `$TMPDIR`, not `$XDG_RUNTIME_DIR`.
