# Monitoring

- **Status:** done
- **Owner:** agent
- **Size:** S
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [41](41-backups.md)

## Do
1. Add `smartmontools` to `arch.json`; enable `smartd`.
2. Enable the monthly `btrfs-scrub@-.timer` when `/` is btrfs.
3. New optional config `server.ntfyUrl` (private). When set, `OnFailure=` on the backup unit and smartd send a message there.

## Done when
- [x] Empty `ntfyUrl` installs no notifier.
- [x] `test:arch` dry run shows the commands.
