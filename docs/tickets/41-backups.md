# Backups

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [40](40-stack-step.md)

## Problem with the old script
It runs as the user, so files owned by containers (including AdGuard's config) are skipped while the job reports success. It copies databases while apps write to them, and misses named volumes.

## Read first
`~/homelab-stack/scripts/backup-configs.sh` and `systemd/`.

## Do
1. `server/backup.sh`: stop the stack's containers, tar `configDir` with the old excludes, start them again (also on failure, via `trap`). Exit non-zero on tar status ≥ 2. Keep 7, mode 0600. Write to a `.partial` file and rename.
2. `steps/backup.ts`: install it as a **root** system service and daily timer.
3. Allow this shell script as an exception in `AGENTS.md`.

## Done when
- [x] `shellcheck` passes.
- [x] A test in the container with a fake `docker` on PATH shows: containers restart after a tar failure, retention keeps 7, a root-only file is included.
