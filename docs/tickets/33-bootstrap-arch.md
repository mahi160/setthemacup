# bootstrap.sh on Arch

- **Status:** open
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [32](32-pacman-and-system-step.md)

## Read first
`bootstrap.sh`, `bin/setup`.

## Do
1. Branch on `uname -s`. Keep the macOS path as it is.
2. Arch path: refuse root and non-Arch; read the password as today; `sudo pacman -Syu --needed --noconfirm git curl base-devel`; clone; fnm, Node LTS, pinned pnpm (`PNPM_HOME=~/.local/share/pnpm`); hand off with the same arguments.
3. All prompts read `/dev/tty`. Re-running is safe.

## Done when
- [ ] `bash -n bootstrap.sh` and `shellcheck bootstrap.sh` pass.
- [ ] In a fresh Arch container as a sudo user, `bash bootstrap.sh --dry-run --yes` reaches the installer's summary. Add this to `test:arch`.
- [ ] A second run in the same container succeeds.

## Notes
- Found in ticket 32: with newer npm, `npm install -g pnpm@<pinned>` can leave a placeholder that a shell runs but Node `spawn` cannot (`ENOEXEC`), because install scripts are blocked. It breaks the pnpm globals check. Make both `bootstrap.sh` (Arch path) and `installer/test/arch.Dockerfile` install a pnpm that `node -e` can spawn, and test that.
