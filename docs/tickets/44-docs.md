# Docs

- **Status:** done
- **Owner:** agent
- **Size:** S
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [40](40-stack-step.md), [42](42-restore.md)

## Do
1. `README.md`: the Arch one-liner, prerequisites, what it does, restore, ports table.
2. `AGENTS.md`: platforms, `server/`, server rules (localhost/tailnet exposure, no named volumes, never format).
3. `CONTEXT.md`: its scope now covers the server.
4. Make `docs.ts` show each step's platform, then `pnpm run docs`.

## Done when
- [x] Every command in the docs exists. No private values.
