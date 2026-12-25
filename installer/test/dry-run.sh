#!/usr/bin/env bash
# Run by test:arch in the test container, from installer/: the dry run has no failed step and plans no macOS command
set -euo pipefail

# A placeholder key, so the dry run reaches the keys-only commands (containers only)
if [[ -f /.dockerenv ]]; then
  mkdir -p ~/.ssh && chmod 700 ~/.ssh
  echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA test' >~/.ssh/authorized_keys
  # run() writes a placeholder repo there, so the dry run reaches the sharer clone
  mkdir -p ~/.config/setthemacup
fi

# Planned by the author's settings only, so never without server.personal
PERSONAL=('pnpm add --global' 'chsh -s' 'ohmyzsh/ohmyzsh.git' 'stow --dir=' 'bin/theme ' 'nvim --headless' 'npx --yes')

# run <server.personal>: one dry run, its output in $out and its commands in ../logs
run() {
  if [[ -f /.dockerenv ]]; then
    rm -f ../logs/*.log
    local personal=''
    # Absent for false: that is the default
    [[ $1 == false ]] || personal='"personal":true,'
    echo '{"git":{"name":"tester","email":"tester@example.invalid"},"server":{'"$personal"'"sharerRepo":"example/sharer","ntfyUrl":"https://ntfy.example.invalid/topic-placeholder","resticRepo":"rest:https://restic.example.invalid/repo-placeholder"}}' >~/.config/setthemacup/config.json
  fi
  out="$(timeout 120 node src/index.ts --dry-run --yes </dev/null)"
  printf '%s\n' "$out"
  if grep -qF '✗' <<<"$out"; then
    echo 'dry run: a step failed' >&2
    exit 1
  fi
  if grep -E '\[dry-run\] .*(\bbrew\b|osascript|launchctl|defaults |--apple-)' ../logs/*.log; then
    echo 'dry run: planned a macOS command' >&2
    exit 1
  fi
}

want() {
  for want in "$@"; do
    if ! grep -qF -- "$want" ../logs/*.log; then
      echo "dry run: missing command: $want" >&2
      exit 1
    fi
  done
}

no_leaks() {
  if grep -E 'ADMIN_PASSWORD=|SESSION_SECRET=|ntfy\.example\.invalid|restic\.example\.invalid' <<<"$out" ../logs/*.log; then
    echo 'dry run: printed a secret or a private address' >&2
    exit 1
  fi
}

if [[ -f /.dockerenv ]]; then
  run false
  no_leaks
  want 'link ' '/.local/bin/setup -> ' '/.bashrc' 'git config --global --add include.path' 'systemctl enable --now docker' 'up -d --build'
  for unwanted in "${PERSONAL[@]}"; do
    if grep -F -- "$unwanted" ../logs/*.log; then
      echo "dry run: planned a personal command without server.personal: $unwanted" >&2
      exit 1
    fi
  done
fi

run true
[[ ! -f /.dockerenv ]] || want "${PERSONAL[@]}"
want 'install -d -o ' 'systemctl enable --now sshd tailscaled' 'tailscale up' 'of=/etc/ssh/sshd_config.d/00-keys-only.conf' 'sshd -t' 'systemctl reload sshd' 'tailscale serve --bg 8080' \
  'systemctl enable --now docker' 'usermod -aG docker' 'clone --progress https://github.com/example/sharer.git' 'sysctl -q -p' \
  'sudo -A docker compose -p homelab-stack --env-file ' 'up -d --build' 'systemctl enable --now setthemacup-docker-prune.timer' \
  'of=/usr/local/lib/setthemacup/backup.sh' 'systemctl enable --now setthemacup-backup.timer' \
  'of=/usr/local/lib/setthemacup/notify.sh' 'install -m 600 /dev/null /etc/setthemacup/ntfy.curl' 'of=/etc/systemd/system/setthemacup-backup.service.d/50-notify.conf' 'systemctl enable smartd' 'of=/usr/local/lib/setthemacup/disk-space.sh' 'systemctl enable --now setthemacup-disk-space.timer' \
  'of=/usr/local/lib/setthemacup/offsite.sh' 'of=/etc/setthemacup/restic.env' 'of=/etc/systemd/system/setthemacup-offsite.service'
no_leaks
if [[ -f /.dockerenv && (-e ~/.local/state/setthemacup/server.env || -e ~/.config/setthemacup/server-secrets.env || -e ~/.local/share/setthemacup/sharer) ]]; then
  echo 'dry run: wrote the env file, the secrets or cloned' >&2
  exit 1
fi
