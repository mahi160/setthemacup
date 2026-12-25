#!/bin/bash
# Installed as a root-owned copy by `setup` (steps/backup.ts); setthemacup-backup.service runs that copy, never this file.
# usage: backup.sh CONFIG_DIR BACKUP_DIR DATA_DIR [DATA_DISK_UUID]
set -euo pipefail
export LC_ALL=C
umask 077

PROJECT=homelab-stack
KEEP=7
running=()
partial=
tar_pid=

die() {
  echo "backup: $*" >&2
  exit 1
}

# Runs on every exit: no half archive stays, and what was running runs again
cleanup() {
  local status=$?
  trap '' HUP INT TERM
  if [[ -n $tar_pid ]]; then
    kill "$tar_pid" 2>/dev/null || true
    wait "$tar_pid" 2>/dev/null || true
  fi
  if [[ -n $partial ]]; then rm -f -- "$partial" || true; fi
  if ((${#running[@]})) && ! docker start "${running[@]}" >/dev/null; then
    echo "backup: could not restart all of: ${running[*]}" >&2
    status=1
  fi
  exit "$status"
}

main() {
  (($# >= 3)) || die 'usage: backup.sh CONFIG_DIR BACKUP_DIR DATA_DIR [DATA_DISK_UUID]'
  local config=$1 backup=$2 data=$3 uuid=${4:-} mounted ids dest status=0 file excess
  local others=()
  [[ $config == /* && $backup == /* && $data == /* ]] || die 'the folders must be absolute paths'

  # Unmounted, the archive would land on the system disk
  if [[ -n $uuid ]]; then
    mounted=$(findmnt -n -o UUID --mountpoint "$data" | tail -n 1) || die "the data disk is not mounted on $data"
    [[ ${mounted,,} == "${uuid,,}" ]] || die "the data disk is not mounted on $data"
  fi
  [[ -d $config ]] || die "$config is missing"
  [[ -d $backup ]] || die "$backup is missing; run \`setup --only disk\`"
  config=$(realpath -e -- "$config")
  backup=$(realpath -e -- "$backup")
  data=$(realpath -m -- "$data")
  [[ $backup/ != "$config"/* ]] || die "$backup is inside $config"
  # It is made root-only below: it must be a folder of its own
  [[ $backup != / && $config/ != "$backup"/* && $data/ != "$backup"/* ]] || die "$backup holds the config or data folder"
  # An archive of nothing would rotate out the good ones
  [[ -n $(find "$config" -type f -print -quit) ]] || die "no files in $config"

  exec 9<"$backup"
  flock -n 9 || die 'another backup is running'
  # The archives hold secrets
  chown root:root "$backup"
  chmod 700 "$backup"
  rm -f -- "$backup"/configs_*.tar.gz.partial

  ids=$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter status=running --filter status=restarting)
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if [[ -n $ids ]]; then
    mapfile -t running <<<"$ids"
    docker stop -t 60 "${running[@]}" >/dev/null
  fi

  dest=$backup/configs_$(date +%F).tar.gz
  partial=$dest.partial
  # Left out: caches, logs, DNS query history, and what is downloaded again or regenerated (posters, trickplay images, subtitles,
  # Ollama models). --rsyncable lets restic deduplicate one day's archive against the next
  tar --numeric-owner -cf "$partial" -I 'gzip --rsyncable' \
    --exclude='jellyfin/cache' \
    --exclude='jellyfin/config/data/trickplay' \
    --exclude='jellyfin/config/data/subtitles' \
    --exclude='jellyfin/config/data/attachments' \
    --exclude='jellyfin/config/metadata/People' \
    --exclude='adguard/work/data/querylog.json*' \
    --exclude='jellyfin/config/log' \
    --exclude='*/MediaCover' \
    --exclude='*/logs' \
    --exclude='*/log' \
    --exclude='calibre/config/.cache' \
    --exclude='ollama/models' \
    -C "$config" . &
  tar_pid=$!
  # In the background, so a signal is handled at once
  wait "$tar_pid" || status=$?
  tar_pid=
  # 1 is "a file changed while being read"
  ((status < 2)) || die "tar failed with status $status"
  sync -- "$partial"
  mv -f -- "$partial" "$dest"
  partial=

  # Oldest first; the new one is never a candidate
  for file in "$backup"/configs_*.tar.gz; do
    [[ $file == "$dest" ]] || others+=("$file")
  done
  excess=$((${#others[@]} - (KEEP - 1)))
  if ((excess > 0)); then rm -f -- "${others[@]:0:excess}"; fi
  echo "backup: $dest ($(du -h -- "$dest" | cut -f1))"
}

main "$@"
