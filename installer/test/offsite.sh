#!/usr/bin/env bash
# Run by test:arch in a throwaway container: the real off-site install, upload and restore against a local restic repository
set -euo pipefail
[[ -f /.dockerenv ]] || { echo 'containers only' >&2; exit 1; }
cd ~/.setup

work=$(mktemp -d)
chmod 755 "$work"
repo=$work/repository backup=$work/data/backup extra=$work/data/extra
units=/etc/systemd/system
mkdir -p "$backup" "$extra" ~/.config/setthemacup
echo old >"$backup/configs_1999-12-31.tar.gz"
echo archive >"$backup/configs_2000-01-01.tar.gz"
echo unrelated >"$backup/notes.txt"
echo half >"$backup/configs_2000-01-02.tar.gz.partial"
echo photo >"$extra/photo"
sudo chown -R root:root "$backup"
sudo chmod 700 "$backup"
# Quotes, $ and spaces must survive the trip into the root-owned env file
printf '%s\n' "RESTIC_PASSWORD=\"it's a \\\$ecret\"" >~/.config/setthemacup/server-secrets.env
# No systemd in a container
printf '#!/bin/sh\nexit 0\n' | sudo tee /usr/local/bin/systemctl >/dev/null
sudo chmod 755 /usr/local/bin/systemctl

fail() { echo "offsite test: $*" >&2; exit 1; }
# The real Backups step, with the repository given or not
step() {
  RESTIC_REPO=${1:-} BACKUP_DIR=$backup EXTRA=${EXTRA-$extra} timeout 120 node --input-type=module -e '
    import { loadConfig } from "./installer/src/lib/config.ts";
    import { Logger } from "./installer/src/lib/log.ts";
    import { Shell } from "./installer/src/lib/sh.ts";
    import { backup } from "./installer/src/steps/backup.ts";
    const config = loadConfig(".", []);
    Object.assign(config.server, { backupDir: process.env.BACKUP_DIR, resticRepo: process.env.RESTIC_REPO, resticPaths: process.env.EXTRA });
    let failed = false;
    const ctx = {
      repo: process.cwd(), home: process.env.HOME, config, dryRun: false, sh: new Shell(new Logger("/tmp/offsite-logs"), false),
      warn: (m) => console.log(m),
      task: (title, fn) => fn(() => {}).then((d) => console.log(title, d), (e) => { failed = true; console.log(title, e.message); }),
    };
    await backup.run(ctx);
    process.exit(failed ? 1 : 0);
  '
}
# What the installed unit runs
upload() { eval "sudo $(sed -n 's/^ExecStart=//p' $units/setthemacup-offsite.service)"; }
restic_() { sudo bash -c 'set -a; . /etc/setthemacup/restic.env; exec restic "$@"' _ "$@"; }
snapshots() { restic_ snapshots --json | node -e 'console.log(JSON.parse(require("fs").readFileSync(0)).length)'; }

step >/dev/null
[[ ! -e /usr/local/lib/setthemacup/offsite.sh && ! -e /etc/setthemacup/restic.env && ! -e $units/setthemacup-offsite.service ]] || fail 'installed without a repository'

step "$repo" >/dev/null || fail 'install'
[[ $(sudo stat -c '%a %U' /etc/setthemacup/restic.env) == '600 root' ]] || fail 'env file mode'
[[ $(stat -c '%U' /usr/local/lib/setthemacup/offsite.sh) == root ]] || fail 'script owner'
grep -rqF -e "$repo" -e ecret $units /tmp/offsite-logs && fail 'the repository or password is in a unit or log'
step "$repo" >/dev/null || fail 'second install'

out=$(upload 2>&1) || fail "upload: $out"
# 30 older days of ours, and one snapshot of someone else's that retention must not touch
for day in $(seq -w 1 30); do restic_ backup --quiet --tag setthemacup --time "2000-01-$day 12:00:00" "$extra"; done
restic_ backup --quiet --time '1999-01-01 12:00:00' "$extra"
upload >/dev/null 2>&1 || fail 'second upload'
# 7 daily and 4 weekly overlap; restic may also keep the oldest
kept=$(snapshots)
((kept >= 8 && kept <= 13)) || fail "retention: $kept snapshots"
[[ $(restic_ snapshots) == *1999-01-01* ]] || fail 'retention removed an untagged snapshot'

# Restore, the way the README says
sudo mv "$backup" "$backup.orig"
restic_ restore "latest:$backup" --tag setthemacup --target "$backup" >/dev/null
[[ $(sudo cat "$backup/configs_2000-01-01.tar.gz") == archive ]] || fail 'restored archive'
[[ $(sudo ls -A "$backup") == configs_2000-01-01.tar.gz ]] || fail "more than the newest archive was uploaded: $(sudo ls -A "$backup")"
restic_ restore latest --tag setthemacup --target "$work/all" >/dev/null
[[ $(sudo cat "$work/all$extra/photo") == photo ]] || fail 'restored extra folder'

# A missing path still uploads the rest, and fails
mv "$extra" "$extra.gone"
upload >/dev/null 2>&1 && fail 'ignored a missing path'
mv "$extra.gone" "$extra"

# No archive is a failure, and nothing is uploaded
before=$(snapshots)
sudo mv "$backup" "$backup.restored"
sudo mkdir -m 700 "$backup"
out=$(upload 2>&1) && fail 'uploaded without an archive'
[[ $out == *'no configs_*.tar.gz'* && $(snapshots) == "$before" ]] || fail "no archive: $out"
sudo rmdir "$backup"
sudo mv "$backup.restored" "$backup"

# Failures leave the archives, say nothing about the repository, and never create another one
sudo sed -i 's/^RESTIC_PASSWORD=.*/RESTIC_PASSWORD=wrong/' /etc/setthemacup/restic.env
out=$(upload 2>&1) && fail 'accepted a wrong password'
[[ $out != *"$repo"* && $out != *wrong* ]] || fail "leaked: $out"
sudo sed -i "s|^RESTIC_REPOSITORY=.*|RESTIC_REPOSITORY=$work/nowhere|" /etc/setthemacup/restic.env
out=$(upload 2>&1) && fail 'uploaded to a missing repository'
[[ $out != *nowhere* ]] || fail "leaked: $out"
sudo test ! -e "$work/nowhere" || fail 'created a repository during an upload'
sudo test -f "$backup/configs_2000-01-01.tar.gz" || fail 'a failure removed an archive'

# Unconfigured again: removed, the repository left alone
step >/dev/null
[[ ! -e /usr/local/lib/setthemacup/offsite.sh && ! -e /etc/setthemacup/restic.env && ! -e $units/setthemacup-offsite.service ]] || fail 'not removed'
sudo test -f "$repo/config" || fail 'the repository was removed'
# rclone: a local remote stands in for the cloud one
rclone=~/.config/setthemacup/rclone.conf root_copy=/etc/setthemacup/rclone.conf remote=rclone:test:$work/cloud
out=$(step "$remote") && fail 'installed an rclone repository without rclone.conf'
[[ $out == *'rclone.conf is missing'* ]] || fail "missing rclone.conf: $out"
sudo test ! -e $root_copy || fail 'installed a copy of nothing'
printf '[test]\ntype = local\ndescription = first-token\n' >$rclone
EXTRA='' step "$remote" >/dev/null || fail 'rclone install'
[[ $(sudo stat -c '%a %U' $root_copy) == '600 root' && $(stat -c '%a' $rclone) == 600 ]] || fail 'rclone.conf mode'
[[ $(sudo cat $root_copy) == "$(cat $rclone)" ]] || fail 'rclone.conf content'
grep -rqF first-token $units /tmp/offsite-logs && fail 'rclone.conf is in a unit or log'
upload >/dev/null 2>&1 || fail 'upload through rclone, without extra folders'
[[ $(snapshots) == 1 ]] || fail 'no rclone snapshot'
# What rclone does on a token refresh survives a re-run; a changed source replaces it
sudo sed -i 's/first-token/refreshed-token/' $root_copy
step "$remote" >/dev/null || fail 'rclone re-run'
sudo grep -q refreshed-token $root_copy || fail 'a re-run overwrote the refreshed token'
sed -i 's/first-token/new-token/' $rclone
step "$remote" >/dev/null || fail 'rclone update'
sudo grep -q new-token $root_copy || fail 'a changed rclone.conf was not installed'
# Another kind of repository, or none, leaves no copy behind
step "$repo.other" >/dev/null || fail 'back to a local repository'
sudo test ! -e $root_copy -a ! -e $root_copy.sha256 || fail 'rclone.conf kept for another repository'
step "$remote" >/dev/null || fail 'rclone again'
step >/dev/null
sudo test ! -e $root_copy -a ! -e $root_copy.sha256 || fail 'rclone.conf not removed'
echo 'off-site backup and restore: ok'
