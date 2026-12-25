# Clean tree, record private values

- **Status:** done
- **Owner:** human
- **Size:** S
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** —

## Do
1. Review the uncommitted changes in `~/.setup`; commit or discard them. Agents need a clean tree.
2. Commit these tickets.
3. Commit and push the old stack's repo to a private remote, as a fallback.
4. In the private values repo (`server.md`), note (used by ticket 36): data disk UUID (`lsblk -f`), data mount point, config dir, timezone.

## Done when
- [x] `git -C ~/.setup status --short` prints nothing.
- [x] The old stack is on GitHub.
