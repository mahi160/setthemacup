# Clean tree, publish sharer, record private values

- **Status:** done
- **Owner:** human
- **Size:** S
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** —

## Do
1. Review the uncommitted changes in `~/.setup`; commit or discard them. Agents need a clean tree.
2. Commit these tickets.
3. Put the `sharer` source in a private GitHub repo. Check `.env` and `data/` stay ignored.
4. Commit and push the old stack's repo to a private remote, as a fallback.
5. In the private values repo (`server.md`), note (used by ticket 36): data disk UUID (`lsblk -f`), data mount point, config dir, timezone, sharer repo.

## Done when
- [x] `git -C ~/.setup status --short` prints nothing.
- [x] sharer and the old stack are on GitHub.
