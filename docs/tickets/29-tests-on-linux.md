# Tests pass on Linux

- **Status:** open
- **Owner:** agent
- **Size:** S
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [28](28-human-prerequisites.md)

## Problem
`pnpm test` on Arch: 47 pass, 3 fail:
- `shell streams output lines, including \r-redrawn ones`
- `real Onefetch statistics are cached privately and compact tmux output is preserved`
- `project widget ranks and groups file types, ignores generated files, and caches scans`

## Read first
`installer/src/*.test.ts` for those names, and the code they test (`lib/sh.ts`, `project-stats.ts`).

## Do
Find each cause (likely GNU vs BSD tools, `/bin/bash`, or a missing binary) and fix the code. If a test needs a tool that isn't installed, skip it with a reason. Don't weaken assertions.

## Done when
- [ ] `cd installer && pnpm test` has 0 failures on Arch.
- [ ] `pnpm typecheck` passes.
