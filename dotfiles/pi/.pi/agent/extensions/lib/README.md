# Child model routing

`child-models.ts` resolves a model tier against the parent session's current provider. Orca, Spawn, and Recap share this routing. Switching the session provider changes future launches; already-running jobs keep their model.

## Presets

| Tier | `anthropic` | `openai-codex` |
|---|---|---|
| cheap | `claude-haiku-5-5` | `gpt-6-luna` |
| balanced | `claude-sonnet-5-5` | `gpt-6.1-terra` |
| strongest | `claude-opus-5-5` | `gpt-6.1-sol` |

These are exact provider IDs. An `openai` API-key session, Bedrock, and other providers require a session selection, even if their model names resemble the presets.

## Jobs

| Job | Tier | Thinking |
|---|---|---|
| Orca scout | cheap | low |
| Orca tester | cheap | medium |
| Orca coder | balanced | high |
| Orca reviewer | balanced | high |
| `/spawn` | cheap | low |
| `/commit` | cheap | high |
| `/pr` | balanced | medium |
| `/css-audit` | balanced | medium |
| `/pr-check` | strongest | high |
| `/review` | strongest | high |
| Nested bulk reading in `/pr-check` and `/review` | cheap | high |
| Nested candidate verification in `/pr-check` | balanced | high |
| `/recap` and automatic recap (in-process, not a subprocess) | cheap | not explicitly set |

Role tools and prompts stay in Orca; Spawn's `commands.json` assigns tiers and thinking levels. Pi applies each model's supported thinking levels.

## Other providers

The first explicit operation asks for an authenticated child provider and a model for each tier. All three tiers use that provider; the same model may fill several tiers. The selection is shared across these extensions for this session only, without changing settings or writing a config file. A new session starts without that selection.

Automatic recap skips quietly until a selection exists and never opens a picker. Explicit operations fail clearly on cancellation, a missing model, missing configured authentication, or a required selection without UI. There is no silent provider or model fallback. Configured authentication does not establish account-level model access; request failures remain errors.

## Nested children

`child-pi.ts` passes the resolved routing as `PI_CHILD_MODELS` and exposes `PI_CHILD_CHEAP_MODEL`, `PI_CHILD_BALANCED_MODEL`, and `PI_CHILD_STRONGEST_MODEL` for nested shell commands. Nested children inherit the resolved tiers rather than choosing again. RPC and nested shell launches constrain `--provider` as well as `--model` to prevent cross-provider resolution. `PI_CHILD=1` still disables Orca and Recap inside children.

## Focused checks

From the repository root:

```bash
node --test dotfiles/pi/.pi/agent/extensions/lib/child-models.test.ts
```

The tests use an external registry/UI fixture and a local fake `pi` executable; they do not call a model provider.
