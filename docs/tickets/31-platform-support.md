# Platform support in the runner

- **Status:** open
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [30](30-arch-test-container-and-ci.md)

## Read first
`installer/src/{index,plan,types}.ts`, `steps/index.ts`, `installer.test.ts`.

## Do
1. `types.ts`: add `platforms?: NodeJS.Platform[]` to `Step`. Absent means all.
2. `plan.ts`: `available` and `select` take a `platform` argument and filter on it. `--only` on a wrong-platform step errors with a clear message.
3. Mark `homebrew, cli, apps, macos, extras, flowd` as `['darwin']`.
4. `index.ts`: replace the macOS-only guard with `darwin | linux` (linux requires `/etc/arch-release`). Guard everything macOS-specific by platform: `brewEnv`, `ensureFormulae`, `loginBrowser`, the restart, `osascript`/`terminal-notifier`, `--sync`. `PNPM_HOME` is `~/.local/share/pnpm` on Linux. Say "password", not "Mac password", on Linux.
5. `lib/askpass`: on Linux, exit 1 instead of calling `osascript`.
   Skip the password prompt when `sudo -n true` succeeds (test container, CI).
6. Add the dry-run line to `test:arch`.

## Done when
- [ ] Tests cover filtering for both platforms.
- [ ] macOS step list and order are unchanged (asserted by a test).
- [ ] `pnpm run test:arch` dry run completes and lists no macOS step.
