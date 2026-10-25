# Private overlay: clone, ask to create, or skip; migrate private.env

- **Status:** ready-for-agent
- **Owner:** agent
- **Parent:** [19-config-json-and-simplify.md](19-config-json-and-simplify.md)
- **Blocked by:** [20](20-config-json-drives-git-identity.md), [21](21-feature-flags.md), [22](22-env-zsh-and-zsh-cleanup.md)

Rewrite the Private settings step around the overlay:
1. `<login>/setthemacup-private` exists → clone it to `~/.config/setthemacup`.
2. Otherwise ask "Create private overlay?". Yes → ask only the private fields (work identity, work GH user, work SSH key, SMB, flowd remote), write the overlay `config.json`, create and push the private repo. No → continue with public config only.
3. One-time migration: an existing `private.env` is converted to the overlay `config.json`, `local.zsh` aliases are printed for hand-moving, both files are deleted from the private repo. Mark the migration code with a removal note.

Contract: delete the `private.env` parser, FIELDS and the old env on the step context.

## Acceptance
- [ ] No overlay + "No" → run completes; only steps needing missing fields report `set <field> in config.json`
- [ ] Your current `private.env` migrates to an equivalent overlay (tested with a fixture)
- [ ] No code reads `private.env` except the migration
- [ ] Private repo contents after migration: `config.json`, `vpn-gateways`, `work-mcp.json`, `README.md`
