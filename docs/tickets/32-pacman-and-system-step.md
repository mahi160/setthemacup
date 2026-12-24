# pacman library and system step

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [31](31-platform-support.md)

## Read first
`lib/brew.ts`, `steps/{homebrew,packages}.ts`, `data/{apps.json,manifest.ts}`.

## Do
1. `lib/pacman.ts`: `missing(sh, names)`, `install(ctx, names, title)` (`sudo pacman -S --needed --noconfirm`), `installAur(ctx, names, title)` (via `yay`, installing `yay-bin` first if absent).
2. `lib/pkg.ts`: `ensurePackages(ctx, names)` takes the Homebrew names used in `step.requires`, calls brew on macOS; on Linux maps them (`gh`→`github-cli`, others unchanged) and calls pacman. `index.ts` uses it.
3. `data/arch.json`: `{"pacman":[{name,category,desc}],"aur":[...]}`. Base: base-devel git openssh curl github-cli git-delta lazygit neovim tree-sitter-cli ripgrep fd tmux fzf stow fastfetch zsh mosh lazydocker onefetch docker docker-compose tailscale. AUR: herdr-bin. No `nodejs`: Node comes from fnm (bootstrap).
4. `steps/system.ts` (`platforms: ['linux']`, `required: true`, first): `pacman -Syu`, install the lists, `pnpm add -g` from `pnpm.json`, make zsh the login shell.

## Done when
- [x] Tests for name mapping and no duplicate packages.
- [x] `test:arch` dry run prints the pacman commands.
- [x] In the test container, every package name resolves with `pacman -Si` (AUR: note how checked). All 22 pacman names resolve; `herdr-bin` and `yay-bin` checked with the AUR RPC (`/rpc/v5/info`).
