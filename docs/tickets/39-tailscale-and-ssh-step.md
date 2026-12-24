# Tailscale and SSH access step

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [32](32-pacman-and-system-step.md), [36](36-server-config.md)

## Do
`steps/access.ts` (Linux):
1. Enable `sshd` and `tailscaled`.
2. `prepare`: `tailscale up` if logged out (prints a URL).
3. Add the keys from `https://github.com/<git.name>.keys` to `authorized_keys` without removing any.
4. **Only if `authorized_keys` is non-empty**, write `/etc/ssh/sshd_config.d/50-keys-only.conf` (`PasswordAuthentication no`, `PermitRootLogin no`), check with `sshd -t`, reload.
5. If profile `sharer` is on: `tailscale serve --bg 8080`. If Funnel is on, turn it off and warn.

## Done when
- [x] Test: no keys → password login is never disabled.
- [x] `test:arch` dry run shows the commands. No `tailscale funnel … on` path exists.
