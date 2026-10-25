# config.json drives git identity

- **Status:** done
- **Owner:** agent
- **Parent:** [19-config-json-and-simplify.md](19-config-json-and-simplify.md)
- **Blocked by:** none (can start immediately)

Introduce the config: a public `config.json` at the repo root and an optional private overlay at `~/.config/setthemacup/config.json` (same schema, deep-merged, private wins). Schema draft is in ticket 19. The installer loads, merges, expands `~` and validates it once into a typed config on the step context.

Expand, don't contract: the config lives beside the existing `private.env` values so every other consumer keeps working. Only the Git + SSH step moves over in this ticket.

## Acceptance
- [x] Missing `git.name` or `git.email` fails the Git + SSH step with `set git.<field> in config.json`; other steps still run
- [x] `setup --only git` writes `~/.gitconfig.local` with `[user]` from config and, when `work.gitEmail` is set, the `includeIf` for `work.dir` → `~/.gitconfig.work` with the work identity and `work.sshKey`
- [x] Overlay values override public ones (tested); no overlay file is fine (tested)
- [x] Work identity off when `work.gitEmail` is empty: no includeIf, no work key
- [x] `pnpm test && pnpm typecheck` pass
