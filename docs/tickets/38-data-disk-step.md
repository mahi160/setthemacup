# Data disk step

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [36](36-server-config.md)

## Do
`steps/disk.ts` (Linux):
1. `check`: `dataDir` is a mount point of the filesystem with UUID `dataDisk`.
2. `run`: create `dataDir`; append `UUID=… <dataDir> <fstype> defaults,nofail 0 2` to `/etc/fstab` once; mount.
3. `dataDisk` empty → just create the folders. UUID not present → fail with a clear message.
4. Create the media, downloads, share and backup folders if missing. Never chown or chmod existing data.
5. Never call `mkfs`, `parted`, `wipefs` or `rm`.

## Done when
- [x] The fstab edit is a pure function with tests: add, already present, same mount point with another UUID (error).
- [x] `test:arch` dry run shows the commands.
