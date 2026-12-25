# Compose file

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [36](36-server-config.md)

## Read first
`~/homelab-stack/docker-compose.yml` (all of it), ticket 36's key list.

## Do
Copy it to `server/compose.yml`, then change only this:
1. A `profiles:` entry per service: media (jellyfin), arr (transmission prowlarr flaresolverr radarr sonarr bazarr), books (calibre calibre-web), ai (ollama ollama-webui), infra (adguardhome portainer watchtower), files (sftpgo).
2. Named volumes → `${config}/portainer`, `${config}/ollama-webui`.
3. No hard-coded host paths: sftpgo uses `${media}:/srv/media:ro`.
4. Ollama publishes `127.0.0.1:11434:11434`.
5. Keep container names, image tags and the other ports.
6. `server/env.example` with dummy values.

## Done when
- [x] `docker compose --env-file server/env.example -f server/compose.yml config -q` passes (add to CI).
- [x] Each profile alone passes `config -q`.
- [x] A diff against the old file shows only the changes above.
