# One /data mount for the arr apps

- **Status:** dropped
- **Owner:** agent + human
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)

## Problem
Downloads and libraries are separate bind mounts, so Sonarr and Radarr copy files instead of hardlinking.

## Decision
Each service sees only the folders its job needs. A hardlink only works inside one mount, so it needs a mount of the folder holding both `Media` and `Downloads`. That is `dataDir` itself, with everything else kept there. The owner chose narrow mounts over hardlinks: an import is a copy, and takes double space until the torrent is removed.

Hardlinks would come back with a folder that holds only `Media` and `Downloads`.
