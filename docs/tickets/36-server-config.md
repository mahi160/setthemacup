# Server config and generated env

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [31](31-platform-support.md)

## Read first
`lib/config.ts`, `config.json`, `~/homelab-stack/.env.example`.

## Do
1. Add to `Config`, all strings, with these defaults:
   `server.dataDir` `/mnt/data` · `dataDisk` `""` (filesystem UUID) · `configDir` `~/docker` · `backupDir` `""` (means `<dataDir>/Backup/homelab`) · `shareDir` `""` (means `<dataDir>/Share`) · `timezone` `UTC` · `profiles` `media,arr,books,ai,infra,files,sharer` · `sharerRepo` `""`.
2. `lib/server-env.ts`: pure function `serverEnv(config, host)` returning the env file text. `host` = `{uid, gid, lanIp, renderGid}`.
   Keys: `config movies series books music downloads new media share_dir backup_dir server_ip tz puid pgid gpu_render_device gpu_render_group sharer_src COMPOSE_PROFILES`.
   Media paths stay `<dataDir>/Media/{Movies,Series,Books,Music}` and `<dataDir>/Downloads/{Downloads,New}`.
3. Secrets (`ADMIN_PASSWORD`, `SESSION_SECRET`) come from `server-secrets.env` in the private repo; generate random values into it if missing. Never log them.

## Done when
- [x] Tests: defaults, overrides, unknown key rejected, secrets generated once and kept.
- [x] No IP, UUID or private path in the repo.
