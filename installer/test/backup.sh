#!/usr/bin/env bash
# Run by test:arch in a throwaway container: server/backup.sh against a fake docker, then a real restore of its archive
set -euo pipefail
[[ -f /.dockerenv ]] || { echo 'containers only' >&2; exit 1; }
cd ~/.setup

work=$(mktemp -d)
chmod 755 "$work"
config=$work/config data=$work/data backup=$work/data/backup
mkdir -p "$work/bin" "$config"/{app/logs,ollama/models,jellyfin/cache,adguard} "$backup"
# Downloaded or regenerated, and the DNS query history; `keep` files sit next to them
mkdir -p "$config"/jellyfin/config/{data/{subtitles,attachments},metadata/{People,library}} "$config/adguard/work/data"
for skipped in jellyfin/config/data/subtitles jellyfin/config/data/attachments jellyfin/config/metadata/People; do echo skipped >"$config/$skipped/x"; done
echo skipped >"$config/adguard/work/data/querylog.json"
echo skipped >"$config/adguard/work/data/querylog.json.1"
echo kept >"$config/adguard/work/data/stats.db"
echo kept >"$config/jellyfin/config/metadata/library/keep"

# Records every call; `ps` lists the running containers
cat >"$work/bin/docker" <<FAKE
#!/bin/sh
echo "\$*" >>$work/docker.log
[ "\$1" != ps ] || printf 'aaa\nbbb\n'
FAKE
# Fails, or hangs, when asked; otherwise the real tar
cat >"$work/bin/tar" <<FAKE
#!/bin/sh
[ ! -e $work/tar-fails ] || { echo partial >"\$3"; exit 2; }
[ ! -e $work/tar-hangs ] || { echo partial >"\$3"; exec sleep 60; }
exec /usr/bin/tar "\$@"
FAKE
printf '#!/bin/sh\necho 1111-aaaa\n' >"$work/bin/findmnt"
chmod +x "$work"/bin/*

: >"$work/docker.log" # root appends to it, this user reads it
echo hello >"$config/app/db"
echo skipped >"$config/app/logs/x"
echo skipped >"$config/ollama/models/x"
echo skipped >"$config/jellyfin/cache/x"
ln -s db "$config/app/link"
sudo sh -c "echo secret >'$config/adguard/conf' && chmod 600 '$config/adguard/conf' && chown 999:998 '$config/app/db'"

run() { sudo env "PATH=$work/bin:$PATH" bash server/backup.sh "$config" "${1:-$backup}" "$data" "${2:-}"; }
fail() { echo "backup test: $*" >&2; exit 1; }
archives() { sudo find "$backup" -name 'configs_*' -printf '%f\n' | sort; }
partial() { archives | grep partial >/dev/null; }
# The eight old ones and nothing else
untouched() { [[ $(archives | wc -l) == 8 ]] && ! partial; }
# The folder is root's: this user cannot expand a glob in it
empty_backups() { sudo find "$backup" -type f -delete; }
restarted() { [[ $(tail -n 1 "$work/docker.log") == 'start aaa bbb' ]]; }

# Refusals leave the containers alone and write nothing
run "$backup" 2222-bbbb 2>/dev/null && fail 'accepted an unmounted data disk'
mkdir "$config/backup"
run "$config/backup" 2>/dev/null && fail 'accepted a backup folder inside configDir'
rmdir "$config/backup"
run "$work" 2>/dev/null && fail 'accepted a backup folder that holds configDir'
mv "$config" "$config.full"
run 2>/dev/null && fail 'accepted a missing configDir'
mkdir -p "$config/empty"
run 2>/dev/null && fail 'accepted a configDir without files'
rm -r "$config" && mv "$config.full" "$config"
[[ ! -s $work/docker.log && -z $(archives) ]] || fail 'a refusal touched something'

# Retention: seven are kept, the new one among them, and only after success
for day in 01 02 03 04 05 06 07 08; do sudo touch "$backup/configs_2000-01-$day.tar.gz"; done
touch "$work/tar-fails"
run 2>/dev/null && fail 'ignored a tar failure'
restarted || fail 'no restart after a tar failure'
untouched || fail 'a tar failure pruned or left a partial'
rm "$work/tar-fails"

touch "$work/tar-hangs"
run 2>/dev/null &
job=$!
for _ in {1..100}; do partial && break; sleep 0.1; done
sudo pkill -TERM -f 'bash server/backup.sh'
wait "$job" && fail 'SIGTERM: exit status 0'
restarted || fail 'no restart after SIGTERM'
untouched || fail 'SIGTERM left a partial'
rm "$work/tar-hangs"

run >/dev/null
restarted || fail 'no restart after success'
grep -qx 'stop -t 60 aaa bbb' "$work/docker.log" || fail 'containers not stopped'
new=configs_$(date +%F).tar.gz
[[ $(archives | wc -l) == 7 && $(archives | head -n 1) == configs_2000-01-03.tar.gz && $(archives | tail -n 1) == "$new" ]] || fail "retention: $(archives)"
[[ $(sudo stat -c '%a %U' "$backup/$new") == '600 root' && $(stat -c '%a %U' "$backup") == '700 root' ]] || fail 'modes'
list=$(sudo tar -tzf "$backup/$new")
grep -qx './adguard/conf' <<<"$list" || fail 'the root-only file is missing'
grep -qE 'logs/|ollama/models|jellyfin/cache|data/subtitles|data/attachments|metadata/People|querylog' <<<"$list" && fail 'an excluded folder is in the archive'
for kept in ./adguard/work/data/stats.db ./jellyfin/config/metadata/library/keep; do
  grep -qx "$kept" <<<"$list" || fail "$kept is missing"
done

# Restore: the real step, over the newest archive made corrupt and into a missing folder
snapshot() { sudo find "$1" -mindepth 0 ! -path '*/logs*' ! -path '*/ollama/models*' ! -path '*/jellyfin/cache*' ! -path '*/data/subtitles*' ! -path '*/data/attachments*' ! -path '*/metadata/People*' ! -path '*/querylog*' -printf '%P %y %m %U:%G %l\n' | sort; }
before=$(snapshot "$config")
sudo mv "$config" "$config.orig"
sudo sh -c "head -c 40 '$backup/$new' >'$backup/configs_2999-01-01.tar.gz'"
restore() {
  CONFIG_DIR=$1 BACKUP_DIR=$backup timeout 60 node --input-type=module -e '
    import { loadConfig } from "./installer/src/lib/config.ts";
    import { Logger } from "./installer/src/lib/log.ts";
    import { Shell } from "./installer/src/lib/sh.ts";
    import { restore, restoreFailed } from "./installer/src/steps/restore.ts";
    const config = loadConfig(".", []);
    Object.assign(config.server, { configDir: process.env.CONFIG_DIR, backupDir: process.env.BACKUP_DIR });
    const ctx = {
      config, dryRun: false, sh: new Shell(new Logger("/tmp/restore-logs"), false),
      warn: (m) => console.log(m), confirm: async () => true,
      task: (title, fn) => fn(() => {}).then((d) => (console.log(title, d), true), (e) => (console.log(title, e.message), false)),
    };
    await restore.prepare(ctx);
    await restore.run(ctx);
    process.exit(restoreFailed() ? 1 : 0);
  '
}
restore "$config"
[[ $(snapshot "$config") == "$before" ]] || fail "restore differs: $(diff <(echo "$before") <(snapshot "$config"))"
[[ $(cat "$config/app/db") == hello && $(sudo cat "$config/adguard/conf") == secret && ! -e $config.setthemacup-restore ]] || fail 'restored content'

# A second run touches nothing
echo changed | sudo tee "$config/app/db" >/dev/null
restore "$config" >/dev/null
[[ $(sudo cat "$config/app/db") == changed ]] || fail 'overwrote a config folder in use'

# The old script's archive (relative ./ paths, made by the user), into a folder of empty folders
empty_backups
/usr/bin/tar -czf "$work/old.tar.gz" -C "$config.orig/app" .
sudo mv "$work/old.tar.gz" "$backup/configs_2001-01-01.tar.gz"
mkdir -p "$work/fresh/sftpgo"
restore "$work/fresh" >/dev/null
[[ $(sudo cat "$work/fresh/db") == hello && ! -e $work/fresh/sftpgo ]] || fail 'old archive'

# Absolute and .. paths are refused, and nothing is left behind
empty_backups
echo x >"$work/evil"
/usr/bin/tar -czPf "$work/abs.tar.gz" "$work/evil"
/usr/bin/tar -czPf "$work/dots.tar.gz" -C "$work/bin" ../evil
sudo mv "$work/abs.tar.gz" "$backup/configs_2001-01-01.tar.gz"
sudo mv "$work/dots.tar.gz" "$backup/configs_2001-01-02.tar.gz"
restore "$work/unsafe" >/dev/null && fail 'restored an unsafe archive'
[[ ! -e $work/unsafe && ! -e $work/unsafe.setthemacup-restore ]] || fail 'an unsafe archive left something'
echo 'backup and restore: ok'
