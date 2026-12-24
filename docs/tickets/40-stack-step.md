# Stack step

- **Status:** done
- **Owner:** agent
- **Size:** L
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [37](37-compose-file.md), [38](38-data-disk-step.md), [39](39-tailscale-and-ssh-step.md)

## Read first
`~/homelab-stack/setup.sh`, `lib/{sh,fs}.ts`, `steps/dotfiles.ts` as a model.

## Do
`steps/stack.ts` (Linux):
1. Enable docker, add the user to the `docker` group. Use `sudo docker` until the next login.
2. Refuse to continue if `dataDisk` is set but not mounted.
3. Write the env file (ticket 36) to `~/.local/state/setthemacup/server.env`, mode 0600.
4. Clone or pull `sharerRepo`. If empty, drop profile `sharer` with a warning.
5. Create missing folders under `configDir` owned by puid:pgid; never recurse into existing ones.
6. Set sysctl `net.ipv4.ip_nonlocal_bind=1` in `/etc/sysctl.d/` (AdGuard binds the LAN IP before DHCP finishes).
7. If `systemd-resolved` holds port 53 and `infra` is on, disable its stub listener.
8. `docker compose -p homelab-stack --env-file … -f server/compose.yml up -d`.
9. Enable a weekly image prune timer. `nextSteps`: first-run URLs.

## Done when
- [x] Each sub-action is a `ctx.task` and safe to repeat.
- [x] `test:arch` dry run lists all commands, with no secret in output or log.
- [x] Test: unmounted data disk stops the step before `up`.

## Notes
- The disk and folder check runs first, so nothing changes on a machine without its data disk. A dry run only warns.
- `sftpgo/` is created for uid 1000 (the image's user), not puid:pgid.
- Without `/dev/dri/renderD128` the env file maps `/dev/null` there, so Jellyfin still starts.
- A container with one of our names but from another project or compose file stops the step; moving over is ticket 46.
- New secrets are pushed with `pushPrivate`, which commits the whole private repo (as the daily sync does).
- `up` gets `--build` with the `sharer` profile, so a pulled checkout is rebuilt.
