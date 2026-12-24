#!/usr/bin/env bash
# Run by test:arch in the test container, from installer/: the dry run has no failed step and plans no macOS command
set -euo pipefail

# A placeholder key, so the dry run reaches the keys-only commands (containers only)
if [[ -f /.dockerenv ]]; then
  mkdir -p -m 700 ~/.ssh
  echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA test' >~/.ssh/authorized_keys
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
for want in 'install -d -o ' 'systemctl enable --now sshd tailscaled' 'tailscale up' 'of=/etc/ssh/sshd_config.d/50-keys-only.conf' 'sshd -t' 'systemctl reload sshd' 'tailscale serve --bg 8080'; do
  if ! grep -qF -- "$want" ../logs/*.log; then
    echo "dry run: missing command: $want" >&2
    exit 1
  fi
done
