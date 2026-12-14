# Child model routing

`child-models.ts` resolves a model tier against the parent session's current provider. Orca, Spawn, and Recap share this routing. Switching the session provider changes future launches; already-running jobs keep their model.

## Presets

| Tier | `anthropic` | `openai-codex` | `tokensbd` |
|---|---|---|---|
| cheap | `claude-haiku-5-5` | `gpt-6-luna` | `claude-haiku-5-5` |
| balanced | `claude-sonnet-5-5` | `gpt-6.1-terra` | `deepseek-ai/deepseek-v4.1-flash-1017` |
| strongest | `claude-opus-5-5` | `gpt-6.2-sol` | `openai/gpt-6-luna` |

These are exact provider IDs. `tokensbd` is an OpenAI-compatible gateway configured in the tracked `models.json` (its `apiKey` is `$TOKENSBD_API_KEY`, resolved at request time from `private.env`); its ids keep the upstream slash, so `tokensbd/claude-haiku-5-5` splits only at the provider. An `openai` API-key session, Bedrock, and other providers require a session selection, even if their model names resemble the presets.

## Jobs

Orca has independent provider policies in `orca-policy.ts`:

| Role | Claude model | Codex model | tokensbd model | Thinking |
|---|---|---|---|---|
| scout | Haiku 5.5 (cheap) | Luna (cheap) | Claude Haiku 5.5 (cheap) | low |
| tester | Haiku 5.5 (cheap) | Luna (cheap) | Claude Haiku 5.5 (cheap) | low |
| coder | Sonnet 5.5 (balanced) | Sol 6.2 (strongest) | GPT-6 Luna (strongest) | medium |
| reviewer | Sonnet 5.5 (balanced) | Sol 6.2 (strongest) | GPT-6 Luna (strongest) | high |

Each provider's tiers and thinking levels are configured separately, even where effort currently matches. Orca selects the policy from the current parent provider on every launch. It rejects cross-subscription inherited routing; missing models or authentication fail explicitly. No automatic switch between subscriptions occurs. Other providers retain their explicit session selection and cheap/cheap/balanced/balanced role tiers with low/low/medium/high effort.

An `ORCA_MAIN_MODELS` entry may set `disabled: true`. That keeps the provider out of Ctrl+L and out of the default when a session starts without a provider, while `/orca-model` can still pin it and its `POLICIES` worker routes stay available. Codex is currently disabled this way.

Other jobs retain the shared tier presets above:

| Job | Tier | Thinking |
|---|---|---|
| `/spawn` | cheap | low |
| `/commit` | cheap | medium |
| `/pr` | balanced | medium |
| `/css-audit` | balanced | medium |
| `/pr-check` | strongest (balanced on `anthropic`) | high |
| `/review` | strongest (balanced on `anthropic`) | high |
| Optional bounded bulk reading in `/pr-check` and `/review` | cheap | low |
| Nested candidate verification in `/pr-check` | balanced | high |
| `/recap` and automatic recap (in-process, not a subprocess) | cheap | low |

Role tools and prompts stay in Orca; Spawn's `commands.json` assigns tiers and thinking levels, with an optional `tiers` map that overrides the tier per parent provider. Pi applies each model's supported thinking levels.

The Orca main session retains design, judgment, and tightly coupled implementation. It delegates on explicit request or for substantial, bounded tasks when isolation, parallelism, or reduced context outweigh coordination overhead; `coder` handles well-specified, independently checkable changes, not a line-count threshold. Assignments include a concrete correctness check and explicit verification owner; the caller owns final verification and reuses worker evidence without duplicate checks. Coders run serially; independent read-only roles may run in parallel, and reviews remain request-only. The prompt directs diagnosis before retry, retry only after correcting the cause, and main-session takeover on demonstrated capability failure or after at most two failed attempts. This is prompted takeover, not automatic retry or escalation machinery; fixed routing, models, and effort remain unchanged. See the [model-efficiency research](../../../../../../docs/research/model-efficiency.md) for vendor effort guidance and subscription-accounting caveats.

## Other providers

The first explicit operation asks for an authenticated child provider and a model for each tier. All three tiers use that provider; the same model may fill several tiers. The selection is shared across these extensions for this session only, without changing settings or writing a config file. A new session starts without that selection.

Automatic recap skips quietly until a selection exists and never opens a picker. Explicit operations fail clearly on cancellation, a missing model, missing configured authentication, or a required selection without UI. There is no silent provider or model fallback. Configured authentication does not establish account-level model access; request failures remain errors.

## Nested children

`child-pi.ts` passes the resolved routing as `PI_CHILD_MODELS` and exposes `PI_CHILD_CHEAP_MODEL`, `PI_CHILD_BALANCED_MODEL`, and `PI_CHILD_STRONGEST_MODEL` for nested shell commands. Nested children inherit the resolved tiers rather than choosing again. RPC and nested shell launches constrain `--provider` as well as `--model` to prevent cross-provider resolution. `PI_CHILD=1` still disables Orca and Recap inside children. `PI_USAGE_SOURCE` labels Orca roles and Spawn commands, and `PI_USAGE_PARENT_SESSION` links worker sessions to their caller. Nested shell children inherit those labels. See [usage history](../../../../../../docs/research/usage-history.md) for private per-response and subscription-quota recording.

## Focused checks

From the repository root:

```bash
node --test dotfiles/pi/.pi/agent/extensions/lib/child-models.test.ts dotfiles/pi/.pi/agent/extensions/lib/orca-policy.test.ts dotfiles/pi/.pi/agent/extensions/lib/child-usage.test.ts dotfiles/pi/.pi/agent/extensions/lib/usage-history.test.ts dotfiles/pi/.pi/agent/extensions/lib/usage-migration.test.ts
```

The tests use an external registry/UI fixture and a local fake `pi` executable; they do not call a model provider.
