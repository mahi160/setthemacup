# Dotfiles and helper commands on Linux

- **Status:** open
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
- [ ] In the test container, `setup --only dotfiles --yes` runs for real, `zsh -ic exit` prints no errors, and `ssh -G github.com` succeeds.
- [ ] macOS links are unchanged.
