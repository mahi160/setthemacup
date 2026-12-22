# Child model routing

`child-models.ts` resolves a model tier against the parent session's current provider. Orca, Spawn, and Recap share this routing. Switching the session provider changes future launches; already-running jobs keep their model.

## Presets

| Tier | `anthropic` | `openai-codex` | `tokensbd` |
|---|---|---|---|
| cheap | `claude-haiku-5-5` | `gpt-6-luna` | `claude-haiku-5-5` |
| balanced | `claude-sonnet-5-6` | `gpt-6.1-terra` | `deepseek-ai/deepseek-v4.1-flash-1017` |
| strongest | `claude-opus-5-6` | `gpt-6.2-sol` | `openai/gpt-6-luna` |

These are exact provider IDs. `tokensbd` is an OpenAI-compatible gateway configured in the tracked `models.json` (its `apiKey` is `$TOKENSBD_API_KEY`, resolved at request time from `private.env`); its ids keep the upstream slash, so `tokensbd/claude-haiku-5-5` splits only at the provider. An `openai` API-key session, Bedrock, and other providers require a session selection, even if their model names resemble the presets.

## Jobs

`providers.ts` owns the main models, shared child tiers and Orca role policies; `orca-policy.ts` handles selection and switching. Workers always run on the main session's subscription:

| Role | Claude model | Codex model | tokensbd model | Thinking |
|---|---|---|---|---|
| scout | Haiku 5.5 (cheap, medium) | Luna (cheap) | Claude Haiku 5.5 (cheap) | low |
| tester | Haiku 5.5 (cheap, medium) | Luna (cheap) | Claude Haiku 5.5 (cheap) | low |
| coder | Sonnet 5.6 (balanced) | Terra 6.1 (balanced) | GPT-6 Luna (strongest, low) | medium |
| reviewer | Opus 5.6 (strongest, medium) | Sol 6.2 (strongest) | GPT-6 Luna (strongest, low) | high |

tokens.bd is pay-per-use, so everything on it runs at low effort: Orca roles, Spawn commands (`thinkings`), and the main session (`modelThinkingLevels`).

The Codex set targets the Plus plan. Terra stays on bounded coder work only: in Codex Terminal-Bench 4.1 runs, Terra 6.1 passed fewer tasks than Sol 6.2 (53.3% vs 61.5%) while using about twice the output tokens per task, so a Terra main session would not save quota. Sol 6.2 is both the main model and the strongest tier. Fable and Astra are never preset.

Role defaults are declared once, with only provider-specific deviations listed. Orca selects the policy from the current parent provider on every launch. It rejects cross-subscription inherited routing; missing models or authentication fail explicitly. Moving the whole session to another subscription always asks first (`SWITCH_PROVIDERS`, Claude ↔ Codex; tokens.bd is pay-per-use and never offered): at session start when the startup subscription's quota is used up, and after a main-session run settles with a usage-limit error (`isLimitError`), then it continues on the new subscription. A "no" is kept for the session. Workers never fall back to another subscription. Other providers retain their explicit session selection and cheap/cheap/balanced/balanced role tiers with low/low/medium/high effort.

An `ORCA_MAIN_MODELS` entry may set `disabled: true`. Ctrl+L also skips subscriptions whose main model has no authentication. `disabled` keeps the provider out of Ctrl+L and out of the default when a session starts without a provider, while `/orca-model` can still pin it and its `POLICIES` worker routes stay available. No provider is currently disabled.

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

Scouts and testers omit MCP servers and skill discovery; repository context, permission controls and usage extensions remain enabled. Other roles and fast commands keep their usual resources.

Role tools and prompts stay in Orca; Spawn's `commands.json` assigns tiers and thinking levels, with an optional `thinkings` map that overrides the thinking level per parent provider (Claude runs `/review` and `/pr-check` on Opus 5.6 at medium). Claude's main session is Sonnet 5.6 at high (`modelThinkingLevels` in `settings.json`), with Opus kept for review; `/orca-model opus` pins Opus for hard sessions. The main session accounts for most Claude spend, while reviews are rare and benefit most from the stronger model. Pi applies each model's supported thinking levels.

The Orca main session retains design, judgment, and tightly coupled implementation. It delegates on explicit request or for substantial, bounded tasks when isolation, parallelism, or reduced context outweigh coordination overhead; `coder` handles well-specified, independently checkable changes, not a line-count threshold. Assignments include a concrete correctness check and explicit verification owner; the caller owns final verification and reuses worker evidence without duplicate checks. Coders run serially; independent read-only roles may run in parallel, and reviews remain request-only. The prompt directs diagnosis before retry, retry only after correcting the cause, and main-session takeover on demonstrated capability failure or after at most two failed attempts. This is prompted takeover, not automatic retry or escalation machinery; fixed routing, models, and effort remain unchanged. See the [model-efficiency research](../../../../../../docs/research/model-efficiency.md) for vendor effort guidance and subscription-accounting caveats.

## Compaction policy diagnostics

Orca checks effective merged global/project settings when pinning a model. A model without an exact `provider/modelId` override gets one informational notice per extension instance showing the global reserve and recent-token values. No thresholds are changed. To inspect the applied policy, compare that exact key with `compaction.modelOverrides` in Pi settings; overrides for a different provider do not apply.

## Explicit startup models

Pi does not expose CLI model-selection provenance through the extension context. Orca therefore does not guess whether the current model was explicit or a default. Use `pi --orca-off --model <id>` to preserve an explicit selection at startup without model pinning or delegation; `/orca` can enable it later. The Q&A launcher uses this opt-out. Ordinary launches honor Pi's configured Claude or Codex provider and pin that subscription's Orca main model. The configured default is Codex GPT-6.2 Sol.

## Other providers

The first explicit operation asks for an authenticated child provider and a model for each tier. All three tiers use that provider; the same model may fill several tiers. The selection is shared across these extensions for this session only, without changing settings or writing a config file. A new session starts without that selection.

Automatic recap skips quietly until a selection exists and never opens a picker. Explicit operations fail clearly on cancellation, a missing model, missing configured authentication, or a required selection without UI. There is no silent provider or model fallback. Configured authentication does not establish account-level model access; request failures remain errors.

## Nested children

`child-pi.ts` passes the resolved routing as `PI_CHILD_MODELS` and exposes `PI_CHILD_CHEAP_MODEL`, `PI_CHILD_BALANCED_MODEL`, and `PI_CHILD_STRONGEST_MODEL` for nested shell commands. Nested children inherit the resolved tiers rather than choosing again. RPC and nested shell launches constrain `--provider` as well as `--model` to prevent cross-provider resolution. `PI_CHILD=1` still disables Orca and Recap inside children. `PI_USAGE_SOURCE` labels Orca roles and Spawn commands, and `PI_USAGE_PARENT_SESSION` links worker sessions to their caller. Nested shell children inherit those labels. See [usage history](../../../../../../docs/research/usage-history.md) for private per-response and subscription-quota recording.

## Focused checks

With Node.js 22.19 or later and Pi installed globally using pnpm, run the affected extension suites from the repository root:

```bash
node --import ./dotfiles/pi/.pi/agent/extensions/lib/pi-test-loader.mjs --test \
  dotfiles/pi/.pi/agent/extensions/lib/*.test.ts \
  dotfiles/pi/.pi/agent/extensions/lib/*.test.mjs \
  dotfiles/pi/.pi/agent/extensions/pi-footer/*.test.ts \
  dotfiles/pi/.pi/agent/extensions/pi-stats/*.test.ts \
  dotfiles/pi/.pi/agent/extensions/pi-orca/*.test.mjs \
  dotfiles/pi/.pi/agent/extensions/pi-permissions/*.test.mjs
```

The tests use external registry/UI fixtures, local fake `pi` executables, synthetic HTTP responses and isolated databases/settings; they do not call a model provider or access real account history.

For the footer layout suite, install Pi globally with pnpm (`pnpm add -g @earendil-works/pi-coding-agent`) and use Node.js 22.19 or later. From the repository root:

```bash
node --import ./dotfiles/pi/.pi/agent/extensions/lib/pi-test-loader.mjs --test dotfiles/pi/.pi/agent/extensions/pi-footer/layout.test.ts
```

The loader resolves Pi host modules from the globally installed Pi package; the layout and width assertions use the real Pi TUI.
