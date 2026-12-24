# Off-site backup

- **Status:** open
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [42](42-restore.md)

## Do
Optional `restic` upload of `backupDir` and any extra folders listed in private config, to a repository URL and password also held privately. Daily after the local backup, with `forget --keep-daily 7 --keep-weekly 4`. Document restore. Human supplies the target.

## Done when
- [ ] Not configured → nothing installed.
- [ ] Backup and restore proven against a local test repository in the container.
