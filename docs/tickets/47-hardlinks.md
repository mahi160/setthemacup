# One /data mount for the arr apps

- **Status:** open
- **Owner:** agent + human
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [46](46-migrate-current-server.md)

## Problem
Downloads and libraries are separate bind mounts, so Sonarr and Radarr copy files instead of hardlinking.

## Do
1. Agent: mount `<dataDir>:/data` in transmission, radarr, sonarr and bazarr; keep other services as they are. Write the exact old→new path table and the clicks needed in each app.
2. Human: back up, deploy, change the paths in each app.

## Done when
- [ ] `config -q` passes.
- [ ] After a new import, `stat` shows 2 links on the file.
