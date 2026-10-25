# 19 — config.json, forkable setup, simplification

## Goal

Make the repo forkable: a forker edits one `config.json` and runs `bootstrap.sh`. Personal values move out of
code and the 12-question wizard. Only sensitive values stay in the private repo. Features that only matter to
mahi become opt-in. Fewer moving parts overall.

## Decisions

| Topic | Decision |
|---|---|
| Audience | Forkable by others |
| Config format | `config.json` at repo root, plain JSON, documented in README |
| Layers | Public `config.json` (repo) deep-merged with private `~/.config/setthemacup/config.json` (same schema, private wins) |
| Public | name, GitHub login, personal email (noreply), work dir path, notes dirs, theme, `features` |
| Private | work git name/email, work GH user, work SSH key name, SMB shares, flowd journal remote, `vpn-gateways`, `work-mcp.json` |
| Private repo | Kept, shrunk: `config.json`, `vpn-gateways`, `work-mcp.json`, `README.md`. `local.zsh` and `private.env` go |
| No overlay found | Ask "Create private overlay?" Yes: ask the private fields, write the overlay, create and push `<login>/setthemacup-private`. No: continue; steps that need a missing field fail with `set <field> in config.json`, others run |
| Migration | One-time auto-migrate: `private.env` → overlay `config.json`, `local.zsh` aliases reported for hand-moving, old files deleted. Removed in a later release |
| Shell values | Installer writes `~/.config/setthemacup/env.zsh` from the merged config; `.zshenv` sources it. No `jq`, no bash-sourcing parser |
| zsh | Tracked: `.zshenv` (SETTHEMACUP, PATH, `env.zsh`) + `.zshrc` (interactive). Theme file stays. `local.zsh` goes. `gp`/`gw` dropped |
| `.zprofile` | Untracked, machine-owned: where app installers (OrbStack, rustup, …) append. The installer only ensures the `brew shellenv` line. App lines never go in tracked files (the `.cargo/env` line moves out of `.zshenv`) |
| Package lists | `apps.json` / `pnpm.json` / `skills.json` stay separate, one entry per line |
| Daily sync | `setup --sync` stays as a manual command; LaunchAgent and baseline state file go. It adds new installs and drops list items no longer installed on this Mac |
| Features | `features` in config; disabled = hidden from checklist, its `bin/` scripts not linked, its LaunchAgents not created |
| Opt-in (default off) | `flowd`, `vpn`, `pokemon`, `display` (Swift), `piNotifyIcon`, `claudeTmux`; SMB is on when the `smb` map is non-empty |
| Kept as is | sudo askpass flow, 3 themes + `bin/theme` |
| Docs | `docs.ts` stays; GitHub Action builds and deploys to Pages on push to main; `docs/index.html` leaves git |

## config.json schema (draft)

```json
{
  "git": { "name": "mahi160", "email": "…@users.noreply.github.com", "githubUser": "mahi160" },
  "work": { "dir": "~/Documents/Coding/Work", "gitName": "", "gitEmail": "", "githubUser": "", "sshKey": "work_ed25519" },
  "notes": { "journalDir": "~/Documents/Notes/QuickNotes", "projectDir": "" },
  "theme": "kanagawa-wave",
  "smb": {},
  "flowd": { "journalRemote": "", "machine": "" },
  "features": { "flowd": false, "vpn": false, "pokemon": false, "display": false, "piNotifyIcon": false, "claudeTmux": false }
}
```

Required: `git.name`, `git.email`. Work identity is on when `work.gitEmail` is set. `~` is expanded by the installer.

## Tickets

20 config core + git → 21 features, 22 env.zsh + zsh (both after 20) → 23 private overlay + migration (after 20–22).
24 manual sync and 25 docs CI can start any time. 26 README/AGENTS.md comes last.

## Phases

1. **Config core**: `lib/config.ts` (load, deep-merge, validate required fields, expand `~`, typed `Config`);
   `Ctx.env` → `ctx.config`; tests for merge and validation. Remove `lib/private.ts` FIELDS/parser.
2. **Private step**: clone overlay, else ask to create (private fields only), else skip; one-time migration
   from `private.env`.
3. **Consumers**: git-ssh, flowd, extras (SMB), `bin/note`, `bin/vpn`, `bin/flowd-backup` read `ctx.config` /
   `env.zsh`. The installer writes `env.zsh`.
4. **Features**: `Step.feature?` gate in `plan.ts`; extras sub-actions and `bin/` links gated per feature.
5. **zsh**: trim `.zshenv` (drop the `.cargo/env` line), drop `gp`/`gw`, drop the `local.zsh` link.
6. **Sync**: remove the LaunchAgent and baseline state; `setup --sync` diffs the lists against what's installed now
   (adds and drops).
7. **Docs CI**: `.github/workflows/docs.yml` (build + `actions/deploy-pages`), untrack `docs/index.html`.
8. **Docs**: rewrite README for forkers; update AGENTS.md (hard rule "no private data" → "only private-layer
   fields go in the private repo"; zsh, sync, private sections); delete `private.env.example`.
