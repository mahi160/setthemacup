# Feature flags gate steps, scripts and LaunchAgents

- **Status:** done
- **Owner:** agent
- **Parent:** [19-config-json-and-simplify.md](19-config-json-and-simplify.md)
- **Blocked by:** [20](20-config-json-drives-git-identity.md)

`features` in config turns personal extras on. Default off: `flowd`, `vpn`, `pokemon`, `display`, `piNotifyIcon`, `claudeTmux`. A disabled feature is hidden: not in the checklist or `--list`, its `bin/` scripts not linked (links from an earlier run are removed), its tasks and LaunchAgents skipped. flowd and SMB read their values (`flowd.*`, `smb`) from config instead of `private.env`.

Decisions made while building it:
- No `features.smb`: a non-empty `smb` map (name → `smb://…`) is the switch.
- `features` belongs in the public `config.json`. The step list is chosen before the Private settings step restores the overlay, so a feature turned on only in the overlay shows up from the second run.
- `--only <disabled step>` errors with the flag to set; `--skip` of a hidden step is a no-op.
- Swift is compiled only by the macOS step's display task (`features.display`); Extras no longer compiles it.
- `flowd-backup` reads the machine name from the generated `~/.config/flowd/config.yaml`, not `private.env`.
- Guards so disabled features don't break shared config: Alt+Q in `.zshrc` only binds when `pokemon-bg` exists; the tmux status runs `claude-tmux` only if it is linked.

## Acceptance
- [x] With all features off, the checklist has no flowd step and Extras links no vpn/pokemon-bg/flowd-backup/pi-notify-icon/claude-tmux, compiles no Swift, creates no SMB agents
- [x] Turning a feature on makes it appear and run (in `config.json`; overlay-only from the second run, see above)
- [x] Step selection by feature is unit-tested in plan tests
- [x] flowd and SMB no longer read `private.env`
