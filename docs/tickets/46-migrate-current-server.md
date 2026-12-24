# Move the current server over

- **Status:** open
- **Owner:** human + agent
- **Size:** L
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [45](45-vm-rehearsal.md)

## Do (you run every command; the agent only prepares them)
1. Take a fresh backup, plus a copy of the named volumes `portainer_data`, `ollama-webui-data`, `sharer_data`.
2. Set server values in the private config, including `shareDir` if it should be wider than the default.
3. `setup --dry-run`, review.
4. Stop the old stack and sharer, copy each volume into `configDir/{portainer,ollama-webui,sharer}`, run `setup`.
5. Remove old user timers (`config-backup`, `docker-cleanup`). Keep the old volumes and folder for two weeks.

## Done when
- [ ] Services work, existing sharer links and logins included.
- [ ] Public access is off (`tailscale serve status` shows no Funnel).
