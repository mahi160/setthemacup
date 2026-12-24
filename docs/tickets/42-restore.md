# Restore

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [41](41-backups.md)

## Do
`steps/restore.ts` (Linux), ordered before `stack`:
1. If `configDir` is missing or empty and `backupDir` has `configs_*.tar.gz`: show the newest, `confirm` (default yes), extract with `sudo tar --same-owner -p`.
2. If `configDir` has anything in it: report `done` and touch nothing.
3. Verify the archive (`tar -tzf`) first; if it is corrupt, try the next one and warn.

## Done when
- [x] Tests: empty, non-empty, no backup, corrupt newest.
- [x] In the container, backup then restore reproduces files and owners.
