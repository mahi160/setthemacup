# Arch test container and CI

- **Status:** done
- **Owner:** agent
- **Size:** M
- **Parent:** [27-server-blueprint.md](27-server-blueprint.md)
- **Blocked by:** [29](29-tests-on-linux.md)

## Goal
A safe place to try the installer, and checks on every push.

## Do
1. `installer/test/arch.Dockerfile`: `archlinux:latest`, `nodejs npm git sudo stow onefetch` (and any other tool the tests call), a user `tester` with passwordless sudo, repo copied to `/home/tester/.setup`.
2. `package.json` script `test:arch`: build the image, then `docker run --rm` it running typecheck and tests. After ticket 31 it also runs `node src/index.ts --dry-run --yes`.
3. `.github/workflows/ci.yml`: `pnpm typecheck && pnpm test` on `macos-latest`, and `test:arch` on `ubuntu-latest`.
4. No secrets in the image or the workflow.

## Done when
- [x] `pnpm run test:arch` passes locally.
- [x] The workflow passes `actionlint`, or a note says it couldn't be run.

## Notes
- onefetch 3.5.0 rejects `--disabled-fields license` (renamed `licenses`). `bin/tmux-git` no longer passes it, which works on 3.2.0 and 3.5.0.
- The image and the macOS job set `SETTHEMACUP`, which the widget tests need.
- The macOS job has not run yet; it first runs on GitHub.
