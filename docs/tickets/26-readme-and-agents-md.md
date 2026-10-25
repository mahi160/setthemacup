# README for forkers, AGENTS.md update

- **Status:** ready-for-agent
- **Owner:** agent
- **Parent:** [19-config-json-and-simplify.md](19-config-json-and-simplify.md)
- **Blocked by:** [20](20-config-json-drives-git-identity.md)–[25](25-docs-via-ci.md)

README explains forking: edit `config.json`, optional private overlay, features, bootstrap. AGENTS.md: replace the "no private data" hard rule with the public/private field split, update zsh, private repo, sync, docs and Extras sections, drop `pnpm run docs` instructions. Delete `private.env.example`.

## Acceptance
- [ ] A forker can go from fork to working setup using only README
- [ ] AGENTS.md matches the code (no `private.env`, no sync LaunchAgent, no `local.zsh`)
- [ ] `private.env.example` deleted
