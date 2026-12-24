# Git, SSH, Neovim, AI and private steps on Linux

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [32](32-pacman-and-system-step.md), [34](34-dotfiles-linux.md)

## Read first
`steps/{git-ssh,neovim,ai,private}.ts`, `lib/private.ts`.

## Do
1. `git-ssh.ts`: on Linux no `--apple-use-keychain`, and word prompts without Keychain or Mac.
2. `private.ts`: GitHub login must work headless (`gh auth login --web` prints a code; make sure it stays visible).
3. Check `neovim` and `ai` need no macOS tool; fix what does.
4. Update each step's `details` text where it differs by platform.

## Done when
- [x] `test:arch` dry run of all four steps has no errors and no macOS command.
- [x] A test covers the ssh-add arguments per platform.

## Notes
- On Linux `ssh-add` runs only when `SSH_AUTH_SOCK` is set; a server with no agent would otherwise fail the key task.
- A dry run no longer fails `SSH keys` for keys it did not create (also on macOS). A real `--yes` run with no key still fails, as before.
- `neovim` and `ai` need no macOS tool. A real `--only dotfiles,git,nvim,ai --yes` in a container passed, apart from that expected missing key.
- `gh auth login --web` in a container printed its one-time code. A complete login, key creation and upload were not run.
