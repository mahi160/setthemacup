#!/bin/bash
# Installed as a root-owned copy by `setup` (steps/backup.ts); setthemacup-offsite.service runs that copy, never this file.
# usage: offsite.sh init | offsite.sh upload BACKUP_DIR [PATH...]
set -euo pipefail
export LC_ALL=C
umask 077

ENV_FILE=/etc/setthemacup/restic.env

die() {
  echo "offsite: $*" >&2
  exit 1
}

# restic's messages can name the repository, which is private: none of them reach the journal
quiet() { restic "$@" >/dev/null 2>&1; }

init() {
  local status=0
  quiet cat config || status=$?
  # 10 is "there is no repository"; a wrong password or an unreachable one must not create another
  if ((status == 10)); then
    status=0
    quiet init || status=$?
  fi
  ((status == 0)) || die "restic cannot open or create the repository (exit $status)"
}

upload() {
  local backup=$1 path file status=0 missing=0
  local present=()
  shift
  # Only the newest archive (the names sort by date): restic keeps the history
  for file in "$backup"/configs_*.tar.gz; do
    [[ ! -f $file ]] || present=("$file")
  done
  ((${#present[@]})) || die "no configs_*.tar.gz in $backup"
  for path; do
    if [[ -e $path ]]; then
      present+=("$path")
    else
      echo "offsite: $path is missing" >&2
      missing=1
    fi
  done

  # Only removes stale locks, which an interrupted upload leaves behind
  quiet unlock || true
  # The archive's name changes daily: the previous snapshot is found by host, so unchanged files are not read again
  quiet backup --tag setthemacup --group-by host -- "${present[@]}" || status=$?
  # 3 is "snapshot made, but some files could not be read"
  ((status == 0 || status == 3)) || die "restic backup failed (exit $status)"
  quiet forget --tag setthemacup --group-by host --keep-daily 7 --keep-weekly 4 --prune || die "restic forget failed (exit $?)"
  ((status == 0)) || die 'some files could not be read'
  ((missing == 0)) || die 'uploaded, but not every path'
  echo 'offsite: uploaded'
}

main() {
  [[ -r $ENV_FILE ]] || die "$ENV_FILE is missing; run \`setup --only backup\`"
  set -a
  # shellcheck source=/dev/null
  . "$ENV_FILE"
  set +a
  case ${1:-} in
    init) init ;;
    upload)
      shift
      (($#)) || die 'usage: offsite.sh upload BACKUP_DIR [PATH...]'
      upload "$@"
      ;;
    *) die 'usage: offsite.sh init | upload BACKUP_DIR [PATH...]' ;;
  esac
}

main "$@"
