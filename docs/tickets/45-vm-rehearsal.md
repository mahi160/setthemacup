# Rehearse on a blank VM

- **Status:** blocked
- **Owner:** human
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [42](42-restore.md), [43](43-monitoring.md), [44](44-docs.md)

## Do
On a new Arch VM with a second virtual disk: push the branch, run the one-liner, reboot, run it again. Then copy one real backup over and test restore.

## Done when
- [ ] All chosen services answer after a reboot, with no manual fix.
- [ ] The second run changes nothing.
- [ ] Restored apps keep logins and libraries.
- [ ] Each failure is filed as a new ticket.

## Notes

Rehearsed on the official Arch cloud image in QEMU/KVM (4 vCPU, 4.5 GB, 60 GB btrfs root, second disk formatted ext4 by hand), inside an unprivileged container. Ran `bash ~/.setup/bootstrap.sh --yes` from a bundle of the `server` branch, not the `curl` one-liner. No GitHub or Tailscale login; `private.env`, `config.json` and the `id_ed25519` key were made by hand, sharer was cloned from a local bare repo, and every profile was on.

Verified:

- Full run on a fresh VM: stops once for the kernel reboot, then finishes. The only failure left is `tailscale serve` (not logged in).
- After a reboot: data disk mounted from fstab, host name lookups work, all 17 containers up, every web port and Ollama answer (sharer on localhost only). Jellyfin runs with `/dev/null` for the GPU.
- AdGuard answers DNS from outside the VM, after its wizard was completed through its API.
- Second run: containers, config, units, secrets and fstab unchanged (only the sshd drop-in is rewritten, same content). `setup --list`: all done but `private` (no repo) and `access` (no login).
- Keys-only SSH: with a fake `gh` and key fetch, the key was added, a new key login works, password login is refused.
- Backup: archive written, the same 16 running containers started again. Restore with `configDir` moved aside: marker file and owners/modes of the sampled config files match.
- Hardlink from `Downloads` to `Series` inside the sonarr container.
- User pull timer and backup, prune, scrub timers enabled; `smartd` enabled and skipped (no SMART disk) with no failed unit.

Bugs fixed:

1. A kernel upgrade during setup removed the running kernel's modules, and Docker failed to start on an iptables error. **System packages** now stops with "reboot, then run again" (only when Docker is not already running).
2. cloud-init's `50-cloud-init.conf` (`PasswordAuthentication yes`) sorted before `50-keys-only.conf`, so password login stayed on. The drop-in is now `00-keys-only.conf`.
3. Pulling failed twice with ghcr.io's burst limit (`retry-after` of microseconds). `compose up` is now tried up to 3 times. The retry has a unit test but was not triggered again in the VM.

Seen, not changed: the Neovim step's `Lazy! sync` can modify the tracked `lazy-lock.json`, leaving `~/.setup` dirty.

Blocked: a human still has to check

- The `curl` one-liner from GitHub after the branch is pushed, on a real Arch install, with the interactive checklist, password and questions.
- GitHub login: private repo created or cloned, pushed server secrets, SSH key upload, keys fetched from the real account.
- `tailscale up`, `tailscale serve` for sharer (HTTPS login), access over LAN and tailnet.
- AdGuard's wizard in a browser, DHCP, and LAN clients using it for DNS.
- A real backup restored: apps keep logins and libraries.
- Real hardware: GPU transcoding, SMART warnings, ntfy messages, off-site restic (none were configured).
