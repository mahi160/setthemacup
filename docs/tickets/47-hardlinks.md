# One /data mount for the arr apps

- **Status:** blocked
- **Owner:** agent + human
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [46](46-migrate-current-server.md)

## Problem
Downloads and libraries are separate bind mounts, so Sonarr and Radarr copy files instead of hardlinking.

## Do
1. Agent: mount `<dataDir>:/data` in transmission, radarr, sonarr and bazarr, **in addition to** their existing mounts, so restored settings with old paths keep working; other services stay as they are. Write the exact old→new path table and the clicks needed in each app.
2. Human: back up, deploy, change the paths in each app.

## Done when
- [x] `config -q` passes.
- [ ] After a new import, `stat` shows 2 links on the file.

## Notes
Blocked: the agent part is done, the human part (below) remains.

### What is mounted
A hardlink only works inside one mount, so `Media` and `Downloads` can't be mounted separately: the whole `dataDir` is `/data`. `/data/Backup` and `/data/Share` are covered by empty read-only tmpfs mounts, so these containers can neither read the shared files nor rename or replace the backup folder (the archives are root-only, but the folder above them is yours, and restore unpacks what it finds there as root). Anything else you keep in `dataDir` is visible and writable to the four apps, and so is a `backupDir` or `shareDir` moved to another folder inside `dataDir`. If `dataDir/Share` or `dataDir/Backup` does not exist, Docker creates it, empty.

### Paths

| App | Old | New |
|---|---|---|
| Transmission, Radarr, Bazarr | `/movies` | `/data/Media/Movies` |
| Transmission | `/series` | `/data/Media/Series` |
| Sonarr, Bazarr | `/tv` | `/data/Media/Series` |
| Transmission | `/books` | `/data/Media/Books` |
| Transmission | `/music` | `/data/Media/Music` |
| Transmission, Radarr, Sonarr, Bazarr | `/new` | `/data/Downloads/New` |
| Transmission, Radarr, Sonarr | `/downloads` | `/data/Downloads/Downloads` |

A subfolder keeps its name: `/downloads/x` is `/data/Downloads/Downloads/x`.

### Human steps
Nothing here moves or downloads a file.

1. Check that both folders are on one filesystem (two btrfs subvolumes count as two): `stat -c %d <dataDir>/Media <dataDir>/Downloads` must print the same number twice. If not, hardlinks can't work.
2. Back up (`sudo systemctl start setthemacup-backup`), then `setup --only stack`. It adds `data` to the env file and recreates the four containers.
3. **Transmission** (port 9091):
   - Preferences → Torrents → *Download to*: the `/data/...` form of what is there now. Do the same for an incomplete or watch folder in `settings.json`, with the container stopped.
   - Existing torrents keep working on the old paths. To move one over without moving data: `docker exec transmission transmission-remote -l` for the ids, `... -t <id> -i` for its *Location*, then `... -t <id> --find '<the /data/... form of that location>'`. Do **not** use *Set location* in the web page or `--move`.
4. **Sonarr** (port 8989):
   - Settings → Media Management → Root Folders → Add `/data/Media/Series` (and the `/data/...` form of any other old root folder).
   - Settings → Media Management → Show Advanced → *Use Hardlinks instead of Copy* is on.
   - Series → Select Series → select those under one old root folder → Edit → Root Folder: its new form → Apply Changes → **No, I'll Move the Files Myself**.
   - Settings → Media Management → remove the old root folders.
   - Settings → Download Clients → the Transmission client: a *Directory* set there gets its `/data/...` form; delete Remote Path Mappings that point at old paths. Settings → Import Lists: set each root folder to the new one.
5. **Radarr** (port 7878): the same with `/data/Media/Movies`: Movies → Select Movies → Edit → Root Folder → **No, I'll Move the Files Myself**. Also set the root folder of each entry under Collections and Settings → Import Lists.
6. **Bazarr** (port 6767): no path mapping is needed, it sees the same `/data/...` paths. Settings → Sonarr and Settings → Radarr → Path Mappings: delete any. Then System → Tasks → run the Sonarr and Radarr sync tasks and check that a series and a movie show their new path.
7. After the next import, `stat -c %h <the file under Media>` prints `2`. Tick the box above and set the status to `done`.
