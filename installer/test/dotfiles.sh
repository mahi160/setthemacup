#!/usr/bin/env bash
# Run by test:arch in a throwaway container: a real `--only dotfiles` run (with the system step), then what it must leave working
set -euo pipefail
cd ~/.setup

run() {
  bash bootstrap.sh --only dotfiles --yes </dev/null >/tmp/run.log 2>&1 || { tail -c 4000 /tmp/run.log; exit 1; }
  sed -n '/Summary/,$p' /tmp/run.log
  if ! grep -qF 'All set.' /tmp/run.log; then
    tail -c 4000 /tmp/run.log
    exit 1
  fi
}

# Without server.personal: nothing of the author's, but `setup` works from bash
run
[[ ! -e ~/.zshrc && ! -e ~/.oh-my-zsh && ! -e ~/.local/bin/theme && "$(getent passwd tester)" != */zsh ]]
env -u SETTHEMACUP PATH=/usr/bin bash -lic 'setup --help' </dev/null >/dev/null

mkdir -p ~/.config/setthemacup
echo '{"server":{"personal":true}}' >~/.config/setthemacup/config.json
run

[[ -L ~/.zshrc && -L ~/.local/bin/theme && ! -e ~/.config/ghostty ]]
# A login shell on a terminal must start silently; its status is just the last test in .zshrc
errors="$(script -qec 'zsh -lic exit' /dev/null </dev/null || true)"
if [[ -n "$errors" ]]; then
  printf 'zsh printed:\n%s\n' "$errors" >&2
  exit 1
fi
# The Git + SSH step links this file; ssh must accept it (UseKeychain, the missing OrbStack include)
ssh -G -F dotfiles/ssh/.ssh/config github.com >/dev/null
echo 'dotfiles: ok'
