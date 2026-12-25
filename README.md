# setthemacup

One command from a fresh Mac to my full dev environment.

```bash
curl -fsSL https://raw.githubusercontent.com/mahi160/setthemacup/main/bootstrap.sh | bash
```

**Everything it installs and changes: [mahi160.github.io/setthemacup](https://mahi160.github.io/setthemacup/)**

The same command on a minimal Arch install sets up a [home server](#arch-home-server). The next section is about the Mac.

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
| Private settings | Restores your private values from your private GitHub repo (or asks once) |
| Dotfiles + theme | oh-my-zsh, then zsh, git, ghostty, tmux, nvim, lazygit, fastfetch and pi configs via GNU stow |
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

On macOS a daily job runs `setup --sync`: install something by hand (`brew install`, `pnpm add -g`, `npx skills add`) and it lands in the lists under **Inbox**; uninstall something and it drops out. You get a notification and commit when ready.

## Private values

This repo is public. Everything personal (git identity, work folder, notes vaults, SMB shares, VPN gateways, machine-only aliases) lives in a **private** repo, `<you>/setthemacup-private`, cloned to `~/.config/setthemacup`:

- **New Mac:** run the one-liner. After CLI tools, the *Private settings* step logs in with `gh` and clones that repo. Nothing to type.
- **Very first time:** there's no such repo yet, so it asks each value once ([what it asks](private.env.example); a server only asks git name and email) and creates the private repo from your answers. On a server with no git identity yet, that commit (and later ones setup makes there) uses those values, without touching the git config.
- **Changes:** edit files in `~/.config/setthemacup`. On a Mac the daily sync commits and pushes them; on a server, do it yourself.

The flowd database is backed up daily to a private release on your journal repo and restored from there on a new Mac.

## Staying up to date

Every 15 minutes each machine fast-forwards its checkout (`~/.setup`) to GitHub `main` (`installer/src/pull.ts`: a LaunchAgent on macOS, installed by Extras; a systemd user timer on Arch, installed by Dotfiles). It only fast-forwards: it never commits, pushes or merges, and pauses on any other branch. Whatever needs you is printed by the next shell. It does not re-run `setup`, so run that to apply changes to packages, containers or system files.

**Whoever can push to this repo can run code on your machines.** Pulled files are live: the shell reads them and the timer itself runs `pull.ts` from the checkout. On the server your user is in the `docker` group, so that is as good as root. Protect the GitHub account, and if this isn't your repo, fork it and change the clone URL in `bootstrap.sh` and the one-liner.

## Arch home server

```bash
curl -fsSL https://raw.githubusercontent.com/mahi160/setthemacup/main/bootstrap.sh | bash
```

It sets up a data disk, Tailscale and SSH, a Docker stack ([`server/compose.yml`](server/compose.yml)), daily backups and monitoring.

### Quick start

You need a minimal Arch install, a normal user with `sudo`, a GitHub account with your SSH key, and a Tailscale account ([details](#before-you-start)).

Run the command above. It asks:

- your password, and which steps to run;
- a GitHub login, and your git name and email the first time;
- the data folder, and the data disk (one that already has files on it, or none; nothing is formatted);
- which services to run, and the sharer source repo if you pick `sharer`;
- your timezone, and an ntfy URL if you want messages;
- whether to install the author's shell, editor and AI tool settings (default: no);
- SSH key passphrases and a Tailscale login.

You get the services you picked, SSH over Tailscale with your keys, daily backups, disk checks and a `setup` command to run it again. Your answers are saved in a private repo, `<you>/setthemacup-private`, so a rebuilt server finds them.

The author's settings (zsh, dotfiles, theme, helper commands, auto-update from GitHub, Neovim plugins, pi and its skills) are only installed with `server.personal: true`. Turning it off later removes nothing.

### Before you start

- A minimal Arch install with networking.
- A normal user (not root) who can `sudo`.
- A GitHub account that already has the public SSH key of the computer you connect from. Setup copies the keys of the account you log in to; without one from another machine, password login stays on.
- A Tailscale account. For the `sharer` profile, Serve (HTTPS certificates) must be enabled on the tailnet.
- A data disk, optional, **already formatted**. Setup only mounts it: it never formats, partitions or deletes.
- A fixed LAN address (a DHCP reservation). It is written into the stack's env file; if it changes, run `setup --only stack`.

### Private values

You don't have to write anything by hand: the first run asks and saves a `config.json` in the root of `<you>/setthemacup-private`. Edit it to change a setting, or write it before the first run; with a `server` section there, nothing is asked. It is merged over the repo's [`config.json`](config.json); unknown keys stop the run. Placeholders only here:

```json
{
  "server": {
    "personal": false,
    "dataDir": "/mnt/data",
    "dataDisk": "00000000-0000-0000-0000-000000000000",
    "configDir": "~/docker",
    "backupDir": "",
    "shareDir": "",
    "timezone": "Etc/UTC",
    "profiles": "media,arr,books,ai,infra,files,sharer",
    "sharerRepo": "your-github-username/your-sharer-repo",
    "ntfyUrl": "https://ntfy.example.com/your-topic",
    "resticRepo": "s3:s3.example.com/your-bucket",
    "resticPaths": ""
  }
}
```

| Key under `server` | Meaning (default) |
|---|---|
| `personal` | `true` adds the author's shell, editor and AI tool settings (`false`) |
| `dataDir` | Root of media, downloads, share and backups (`/mnt/data`) |
| `dataDisk` | Filesystem UUID from `lsblk -f`, mounted on `dataDir`; empty = no disk, folders go on the system disk |
| `configDir` | All app data, bind mounted (`~/docker`) |
| `backupDir` | Empty = `<dataDir>/Backup/homelab` |
| `shareDir` | What sharer serves; empty = `<dataDir>/Share` |
| `timezone` | For the containers (`UTC`) |
| `profiles` | Which parts of the stack run: `media`, `arr`, `books`, `ai`, `infra`, `files`, `sharer` (all) |
| `sharerRepo` | `owner/name` of the sharer source; empty leaves `sharer` out, `tailscale serve` included |
| `ntfyUrl` | Where failed backups and disk warnings are sent; empty = no messages |
| `resticRepo` | A [restic repository](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html) for off-site backups, or `rclone:<remote>:<path>` ([below](#google-drive--onedrive--dropbox)); empty = none |
| `resticPaths` | Extra folders to upload, comma-separated |

Your git identity comes from `private.env` (`GIT_NAME`, `GIT_EMAIL`), asked once on the first run; a `git` block in `config.json` overrides it. `ADMIN_PASSWORD` and `SESSION_SECRET` for sharer are generated into `server-secrets.env` in the same private repo.

### First run

Run the one-liner as your user. In order:

1. Press Enter, then type your password (not asked if `sudo` needs none), then pick steps.
2. **System packages** upgrades the system and installs everything. This takes a while. If the upgrade brought a new kernel, setup stops here: reboot and run `bash ~/.setup/bootstrap.sh`.
3. The questions, which need you:
   - **GitHub login:** open the URL on any device and enter the code. The first time, also your git name and email.
   - **Server settings**, unless your `config.json` already has them (see [Quick start](#quick-start)).
   - **SSH key passphrases**, and whether to upload the new keys.
   - **Tailscale login:** open the URL it prints.
   - Whether to **restore** a backup, when one is found or the data disk isn't mounted yet.
4. The rest runs on its own: data disk, SSH, restore, the stack, backups, monitoring (with `server.personal`, also dotfiles, Neovim and AI skills).
5. Afterwards, check that a new SSH login with your key works before closing the session, log in again (for `docker` without `sudo`), and finish the first-run pages listed under "What's next": AdGuard's wizard (keep its admin page on port 3000 there) and Portainer's admin user.

`--yes` skips the questions, logins and new keys. Re-run any time with `setup`.

### Ports

| Service | Profile | Port | Reachable from |
|---|---|---|---|
| SSH (keys only) | - | 22 | LAN, tailnet |
| AdGuard DNS | `infra` | 53, 853, 5443 (TCP+UDP), 784/udp, 8853/udp | LAN, tailnet |
| AdGuard DHCP | `infra` | 67/udp | LAN |
| AdGuard admin | `infra` | 3000 | LAN, tailnet |
| AdGuard HTTPS | `infra` | 443 (TCP+UDP) | LAN address only |
| Portainer (HTTPS) | `infra` | 9443 | LAN, tailnet |
| Jellyfin | `media` | 8096, 7359/udp | LAN, tailnet |
| Transmission | `arr` | 9091, 51413 (TCP+UDP) | LAN, tailnet |
| Prowlarr / FlareSolverr | `arr` | 9696 / 8191 | LAN, tailnet |
| Radarr / Sonarr / Bazarr | `arr` | 7878 / 8989 / 6767 | LAN, tailnet |
| Calibre | `books` | 8082, 8181, 8081 | LAN, tailnet |
| Calibre-Web | `books` | 8083 | LAN, tailnet |
| Open WebUI | `ai` | 1234 | LAN, tailnet |
| Ollama | `ai` | 11434 | localhost only |
| SFTPGo (web) | `files` | 38427 | LAN, tailnet |
| Sharer | `sharer` | 8080 on localhost, served over HTTPS by `tailscale serve` | tailnet only |

Ports marked "LAN, tailnet" listen on every interface, and Docker's rules bypass a host firewall. Some have no password (Transmission by default, FlareSolverr), so never forward them from your router. Tailscale Funnel is never enabled.

### Backups and restore

Every day at 03:30 the stack's containers are stopped, `configDir` is archived to `configs_<date>.tar.gz` in the backup folder (root only, newest 7 kept), and they are started again. Media, shares, caches, logs, Ollama models, what can be downloaded or generated again (posters, trickplay images, Jellyfin subtitles, attachments and people metadata) and AdGuard's DNS query history (`querylog.json*`) are not in it, and by default the archive is on the data disk: set up the off-site backup below if you need to survive that disk. Run one now with `sudo systemctl start setthemacup-backup`.

Restore happens by itself in the **Restore** step: when `configDir` is missing or has no files and the backup folder has an archive, it asks, then unpacks the newest usable one.

- **New machine, same data disk:** set `dataDisk` and run the one-liner.
- **Archive from elsewhere:** mount the disk first with `curl -fsSL https://raw.githubusercontent.com/mahi160/setthemacup/main/bootstrap.sh | bash -s -- --only private,disk`, copy the archive into the backup folder (`sudo cp`), then run `bash ~/.setup/bootstrap.sh`.
- **Roll back a running server:** `docker compose -p homelab-stack down`, move `configDir` aside (`sudo mv ~/docker ~/docker.old`), then `setup --only restore,stack`.

#### Off-site

With `resticRepo` set, each successful backup is followed by a [restic](https://restic.net) upload of the newest archive in the backup folder and of `resticPaths`, keeping 7 daily and 4 weekly snapshots. It runs after the containers are back up, and a failure leaves the local archives alone; it is sent to `ntfyUrl` when that is set.

1. Choose a repository password and keep a copy outside this server (a password manager). **Without it the backup cannot be restored**; setup never generates it.
2. In `~/.config/setthemacup/`, add `RESTIC_PASSWORD="..."` to `server-secrets.env`. A backend that needs credentials gets them in `restic.env` next to it, for example `AWS_ACCESS_KEY_ID="..."` and `AWS_SECRET_ACCESS_KEY="..."` (S3), or `B2_ACCOUNT_ID` and `B2_ACCOUNT_KEY` (B2). Commit and push both.
3. `setup --only system,backup`. It opens the repository, creating it if there is none.

Upload now with `sudo systemctl start setthemacup-offsite`. The journal only has restic's exit status, since its messages can name the repository; to see them, or to list snapshots:

```bash
sudo bash -c 'set -a; . /etc/setthemacup/restic.env; exec restic snapshots'
```

Restore on a new machine (`dataDir` below; use your backup folder):

1. `curl -fsSL https://raw.githubusercontent.com/mahi160/setthemacup/main/bootstrap.sh | bash -s -- --only private,disk,backup`
2. Fetch the newest archive into the backup folder:
   ```bash
   sudo bash -c 'set -a; . /etc/setthemacup/restic.env; exec restic restore latest:/mnt/data/Backup/homelab --tag setthemacup --target /mnt/data/Backup/homelab'
   ```
3. `bash ~/.setup/bootstrap.sh`: the Restore step unpacks it. For an older one, restore that snapshot's ID instead of `latest` (`restic snapshots` lists them).

The extra folders come back with `restic restore latest --tag setthemacup --include <folder> --target /`, run the same way.

##### Google Drive / OneDrive / Dropbox

restic reaches these through [rclone](https://rclone.org). Free tiers are small: Google Drive 15 GB (shared with Gmail and Photos), OneDrive 5 GB, Dropbox 2 GB. Media libraries are far too big; this is for app data and small folders in `resticPaths`.

1. On any computer with a browser, run `rclone config` (or `rclone authorize`) to make a remote and get its token.
2. Copy the resulting `rclone.conf` to `~/.config/setthemacup/rclone.conf` on the server, then commit and push it.
3. Set, for example, `"resticRepo": "rclone:gdrive:setthemacup"`, add `RESTIC_PASSWORD` as above, and run `setup --only system,backup`.

Setup keeps a root-only copy in `/etc/setthemacup/rclone.conf`, which rclone updates when tokens refresh; it is replaced only when your file changes. The token in your file can expire meanwhile (OneDrive rotates them), so on a new machine you may have to run step 1 again.

For Google Drive, choose the scope `drive.file` (rclone only sees files it created). rclone's shared Google `client_id` is being retired during 2026, so [make your own](https://rclone.org/drive/#making-your-own-client-id) and set the OAuth app to "In production"; otherwise tokens expire after a week. Setup tells rclone to delete pruned backups for good, so they do not fill the Drive trash.

### Monitoring

`smartd` watches the disks, and `/` is scrubbed monthly when it is btrfs. With `ntfyUrl` set, a daily check also sends a message when the filesystem holding `dataDir` or `/` is 90% full or more. With `ntfyUrl` set, a failed backup run and SMART warnings are sent there by root-owned files under `/usr/local/lib/setthemacup` and `/etc/setthemacup`; `smartd` then reads `/etc/setthemacup/smartd.conf` instead of `/etc/smartd.conf`. With `dataDisk` set, a data disk that can't be mounted fails the backup run, so it is reported too; without it, a mount of your own on `dataDir` that fails keeps the backup from starting, and nothing is sent. After changing the address, run `setup --only monitor`.

### Moving an existing Docker server over

The plan is in [ticket 46](docs/tickets/46-migrate-current-server.md); it has not been run yet. In short, for the old `homelab-stack`:

1. Take a fresh backup, and copy the named volumes (`docker volume ls`; `portainer_data`, `ollama-webui-data`, and sharer's).
2. Set the private values above, with `configDir` pointing at the old app data.
3. To keep sharer logins and links, put its old values in `~/.config/setthemacup/server-secrets.env` (0600) first, as `ADMIN_PASSWORD="..."` and `SESSION_SECRET="..."`.
4. `setup --dry-run`, and read what it would do.
5. Stop the old stacks with `docker compose down` (**without** `-v`). Setup refuses to start while another stack owns containers with the same names.
6. Copy each volume into `configDir/portainer`, `configDir/ollama-webui` or `configDir/sharer`, for example `docker run --rm -v portainer_data:/from:ro -v "$HOME/docker/portainer":/to alpine cp -a /from/. /to/`. Then run `setup`.
7. Remove the old timers: `systemctl --user disable --now config-backup.timer docker-cleanup.timer`.
8. Keep the old volumes and folder for two weeks.

## Layout

```
bootstrap.sh          entry point
installer/            the installer package (package.json, node_modules)
  src/                steps/, lib/, data/ (apps.json, pnpm.json, skills.json, macOS defaults, keybinds)
  swift/              Swift tools compiled on install
bin/                  helper commands, linked into ~/.local/bin
server/               compose file, env example and backup script for the Arch server
dotfiles/             configs, stowed into $HOME
docs/                 the generated details page, ADRs, tickets
```

Change packages in `installer/src/data/apps.json` (or let the sync do it) and macOS settings in `installer/src/data/defaults.ts`, then `pnpm run docs` (from `installer/`) to refresh the page.

## Commands it adds

The Arch server gets the same ones except `vpn` and `pokemon-bg`.

| Command | What |
|---|---|
| `v` | Neovim (LazyVim) |
| `lg` / `ld` | lazygit / lazydocker |
| `dev` | tmux dev session for a project |
| `a` | pi coding agent |
| `vpn` | FortiGate VPN with SSO (`vpn <name>`, or pick with fzf) |
| `theme` | cycle the terminal/editor theme |
| `note` | quick note to your notes folder |
| `pokemon-bg` / Alt+Q | new Ghostty background |
| `z <dir>` | jump to a frequent directory |
| `update` | pull this repo, relink dotfiles, reload the shell |

## License

[MIT](LICENSE). `dotfiles/nvim` comes from the LazyVim starter and keeps its own [Apache-2.0 license](dotfiles/nvim/.config/nvim/LICENSE).
