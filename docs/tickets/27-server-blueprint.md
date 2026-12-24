# Arch server blueprint

- **Status:** open
- **Owner:** map

One command turns a fresh Arch install into a working home server:

```bash
curl -fsSL https://raw.githubusercontent.com/mahi160/setthemacup/main/bootstrap.sh | bash
```

"Fresh" means a minimal Arch install with networking and a non-root user who can `sudo`.

## Decisions
- **One repo.** The server is a second platform of this installer, not a new project. macOS behaviour must not change.
- **Steps** declare `platforms`. Linux means Arch server.
- **Stack:** one `server/compose.yml` with compose profiles `media, arr, books, ai, infra, files, sharer`.
- **State:** all app data is a bind mount under `server.configDir`. No named volumes.
- **Restore:** if `configDir` is empty and a backup exists, restore it; otherwise start fresh.
- **Exposure:** LAN and tailnet, except Ollama (localhost) and sharer (tailnet only, via `tailscale serve`). Funnel is never enabled.
- **Private values** (IPs, disk UUID, paths that identify me, secrets, private repo names) live in `<login>/setthemacup-private`. This repo is public.
- **Never format, partition or delete user data.** The installer only mounts.

## Rules for agents
You are probably working **on the live server**.
- Run the installer only with `--dry-run`, or inside the test container from ticket 30.
- Never run `docker compose up/down/stop`, `sudo`, `systemctl` or `tailscale` against the host. `docker run --rm` and `docker compose config` are fine.
- Old stack, for reference only, read-only: `~/homelab-stack`. Never print or copy values from its `.env`.
- One ticket at a time. Don't commit or push. Don't change behaviour outside the ticket.
- If the ticket is wrong or you're blocked: add `## Notes`, set **Status: blocked**, stop.
- Done means: every box ticked, `cd installer && pnpm test && pnpm typecheck` pass, status `done`, box ticked below.

## Size
`S` small model, `M` small or mid model, `L` mid or strong model. **Owner: human** needs you.

## Tickets
Foundation
- [x] [28 — Clean tree, publish sharer, record private values](28-human-prerequisites.md) · human
- [x] [29 — Tests pass on Linux](29-tests-on-linux.md) · S
- [x] [30 — Arch test container and CI](30-arch-test-container-and-ci.md) · M
- [x] [31 — Platform support in the runner](31-platform-support.md) · M

Arch dev environment
- [x] [32 — pacman library and system step](32-pacman-and-system-step.md) · M
- [x] [33 — bootstrap.sh on Arch](33-bootstrap-arch.md) · M
- [x] [34 — Dotfiles and helper commands on Linux](34-dotfiles-linux.md) · S
- [x] [35 — Git, SSH, Neovim, AI and private steps on Linux](35-remaining-shared-steps-linux.md) · M

Server
- [x] [36 — Server config and generated env](36-server-config.md) · M
- [x] [37 — Compose file](37-compose-file.md) · M
- [x] [38 — Data disk step](38-data-disk-step.md) · M
- [x] [39 — Tailscale and SSH access step](39-tailscale-and-ssh-step.md) · M
- [x] [40 — Stack step](40-stack-step.md) · L
- [x] [41 — Backups](41-backups.md) · M
- [x] [42 — Restore](42-restore.md) · M
- [x] [43 — Monitoring](43-monitoring.md) · S

Finish
- [x] [44 — Docs](44-docs.md) · S
- [ ] [45 — Rehearse on a blank VM](45-vm-rehearsal.md) · human
- [ ] [46 — Move the current server over](46-migrate-current-server.md) · human + L
- [ ] [47 — One /data mount for the arr apps](47-hardlinks.md) · M · blocked: mounts are in, the path changes in each app are the human's
- [x] [48 — Off-site backup](48-offsite-backup.md) · M
