# Off-site backup

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [42](42-restore.md)

## Do
Optional `restic` upload of `backupDir` and any extra folders listed in private config, to a repository URL and password also held privately. Daily after the local backup, with `forget --keep-daily 7 --keep-weekly 4`. Document restore. Human supplies the target.

## Done when
- [x] Not configured → nothing installed.
- [x] Backup and restore proven against a local test repository in the container.

## Notes
- Config: `server.resticRepo`, and `server.resticPaths` (comma-separated extra folders). Password: `RESTIC_PASSWORD` in `server-secrets.env`, chosen by the human, never generated. Backend credentials: `restic.env` next to it.
- Part of the Backups step. `OnSuccess=` of the backup service starts `setthemacup-offsite.service`, so the upload cannot delay the containers or touch the local archives.
- The repository is created by setup (`restic init`, only when there is none), never by the timer. restic's own output is discarded because it can name the repository; the journal has the exit status.
- `forget` also prunes, and only touches snapshots tagged `setthemacup`.
- Not tried: a real remote target, and `OnSuccess`/`OnFailure` under a running systemd.
