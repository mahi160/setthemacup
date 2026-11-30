---
name: test-strategy
description: Test strategy covering which level to test at, what to assert, what to mock and which edge cases to cover. Use when writing, changing or reviewing tests in any repo.
---

A test proves a behaviour. It fails when that behaviour breaks and passes through any refactor that keeps the behaviour. Write the fewest tests that cover every behaviour and edge case in the change, each at the lowest level that can prove it.

Repo rules win: a repo's `AGENTS.md`, test skill or existing test layout overrides anything here. Find where each level lives by reading the repo's test config and existing specs before writing one.

## Choose the level

| Level   | Use for                                                                                                                                                         |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit    | Pure logic with many input combinations (parsers, scoring, formatters). No DB, network or app wiring.                                                           |
| Feature | **The default.** One feature through its public surface: HTTP routes, socket/queue events, CLI commands, or a screen as the user sees it (full app, only network mocked). Real app wiring and real owned infrastructure (DB, cache) where the repo runs them in tests. |
| E2E     | Flows across apps or services, and route wiring that only the deployed shape exercises.                                                                         |

- Start at feature. Drop to unit only when driving every edge case through a feature test is slow or combinatorial. Go up to E2E only when the behaviour crosses apps.
- Smoke tags (if the repo has them) mark critical journeys only.
- A new or changed public route gets its happy path and response shape covered once at the highest level that already exercises routes; its edge cases live in the feature test.

## Test behaviour

- Assert what a user or caller observes: role and text on screen, HTTP status and body, DB state after the call, emitted events, process output and exit code. Leave alone private methods, call counts on internals, CSS classes, component state and markup snapshots.
- Query UI by role, label and text, the way a user finds it.
- Test our use of third-party code, never the library itself. Example: "the endpoint rejects an empty title" (one test per validation rule we chose), not "the validator decorator works"; "saving from the dialog updates the list", not "the library `Dialog` renders".
- Each test sets up its own data and leaves nothing behind; tests pass in any order and in isolation.
- Control time and randomness explicitly. Wait for observable state; never sleep for a fixed time.

## Mock only at the boundary

- Client network: an HTTP-level interceptor (MSW or the repo's equivalent). Handlers return the real API shape, including `null` for nullable fields; fixtures that fill every field hide null bugs.
- Third-party SDKs with no interceptable HTTP layer may be mocked at the module boundary.
- Server: only third-party services over the network. Infrastructure the repo owns and can run in tests (DB, cache, sockets) runs for real.
- Repo-owned modules (services, repositories, hooks, stores, components) always run real. A test that needs one mocked is a test at the wrong level.

## Edge cases

For each behaviour, go through this list and test every item that applies:

1. **Empty, null, missing**: empty list, nullable field reaching the caller as `null`, absent optional field.
2. **Boundaries**: zero, one, min, max, max + 1.
3. **Invalid input**: wrong type or format, extra fields; in UI, the validation message the user sees.
4. **Auth and permissions**: unauthenticated, wrong role or tenant, another user's resource by ID.
5. **Failure paths**: every error status and response variant, timeouts, a dependency failing; in UI, what the user sees and can do next.
6. **State transitions**: actions in an invalid state (editing a closed item, starting something already running).
7. **Concurrency and idempotency**: double submit, two clients racing, retries.
8. **Real-time**: disconnect and reconnect, late joiner, events out of order.
9. **Async UI**: loading state, control disabled while submitting, success feedback.

## Keep the set minimal

- One test per behaviour or user flow; one flow test can carry several assertions about its outcome.
- Edge cases of one pure function go in one table-driven test.
- Each behaviour is tested at one level only. A test that would fail for the same reason as an existing one gets merged into it or deleted.
- A failing test means the code or the test's understanding of the behaviour is wrong. Fix the code, or correct the test only when the expected behaviour itself changed; loosening an assertion to go green is a bug.

## Run

Run only the test files you touched or that cover the changed code (commands from the repo's `AGENTS.md` or `package.json`/build config). After a fix, rerun only what failed.

## Done

Every behaviour in the change and every applicable edge case has exactly one test that fails when it breaks. No coverage percentage target. These rules bind new and touched tests; existing tests are audited only when asked.

When reviewing, flag tests that break any rule above: wrong level, assertions on implementation, mocks of repo code, duplicates, missing edge cases, or the failure the change guards against left untested.
