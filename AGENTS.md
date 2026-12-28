# setthemacup

macOS dev environment and Arch home server from one installer. Linux here always means Arch server. `bootstrap.sh` is the entry point; `setup` re-runs the installer (`installer/`). User docs: `README.md`.

## Safety

- **The repo is public.** Emails, names, work hosts and URLs, LAN IPs, disk UUIDs, private repo names and secrets go in the private repo cloned to `~/.config/setthemacup`.
- **`~/.setup` is live.** Every machine fast-forwards `main` every 15 minutes, so a push runs code on them (root on the server). Commit and push only when asked. Do branch work in a `git worktree`.
- **You may be on the live server.** Run the installer there only with `--dry-run`, or in the test container. Leave `sudo`, `systemctl`, `tailscale` and `docker compose up/down/stop` on the host to the user.
- **Server disks:** the installer only mounts. Never format, partition or delete user data.
- **Server exposure:** LAN and tailnet only, Ollama on `127.0.0.1`, Funnel off.
- **Root jobs** run installed root-owned copies, never files from the repo or the home folder.

## Installer

Run from `installer/`: `pnpm test`, `pnpm typecheck`, `pnpm run test:arch` (needs Docker).

- One file per checklist item in `src/steps/`; run order in `steps/index.ts`; new ids also go in `HELP` in `plan.ts`.
- Step contract (`types.ts`): `check()` is read-only, `prepare()` asks every question, `run()` is safe to repeat and never prompts.
- System changes go through `ctx.sh.run` so `--dry-run` skips them.
- After editing `src/data/` or steps, run `pnpm run docs`.
- A daily sync rewrites `src/data/*.json` to match installed packages: keep one entry per line.
- A new server service needs `profiles:` and `container_name` in `server/compose.yml`, its folders in `CONFIG_DIRS` (`steps/stack.ts`) and a row in the README ports table.

## Conventions

- Setup logic is TypeScript in `installer/`. The only shell scripts for setup are `bootstrap.sh`, `server/backup.sh` and `server/offsite.sh`.
- Paths use `$HOME` or `~`. `bin/` scripts find the repo via `$SETTHEMACUP`, since they run through symlinks.
- `.stow-global-ignore` takes Perl regex (`.*\.md$`), not globs.
- Pi packages in `settings.json` are pinned to exact versions. Keep `node-linker=hoisted` in its `npmCommand`.
- Local pi extensions import only host-provided modules (`@earendil-works/*`, `typebox`).
- Chosen out: starship, zoxide, atuin, tmux plugins (TPM).

## Read when relevant

- Changing child models or delegation: `dotfiles/pi/.pi/agent/extensions/lib/README.md`
- Issues and triage labels (GitHub, `gh`): `docs/agents/`
- Past design decisions: `docs/adr/`
