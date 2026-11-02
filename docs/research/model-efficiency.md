# Model effort, efficiency and limits

Research date: 2026-11-01. The configured tier assignments are in [`child-models.ts`](../../dotfiles/pi/.pi/agent/extensions/lib/child-models.ts). Vendor API documentation verifies the six exact IDs below; this does not establish access through a particular account or pi subscription integration.

## Models and API effort

Prices are standard, uncached text input / output in USD per million tokens, not subscription quota.

| Configured tier | Exact vendor model ID | Vendor effort values and API default | API input / output |
|---|---|---|---|
| Claude cheap | [`claude-haiku-5-5`](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide#use-the-claude-haiku-5-5-model-id) | `low`, `medium`, `high`, `xhigh`, `max`; default `medium` [1] | $0.10 / $0.50 up to 100k prompt tokens; $0.50 / $2.50 above 100k [2] |
| Claude balanced | [`claude-sonnet-5-5`](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide) | Same five; default `high` [1] | $2 / $10 [3] |
| Claude strongest | [`claude-opus-5-5`](https://platform.claude.com/docs/en/models/opus-5-5/migration-guide) | Same five; default `medium` [1] | $4 / $20 [3] |
| OpenAI cheap | [`gpt-6-luna`](https://platform.openai.com/docs/models/gpt-6-luna) | `none`, `low`, `medium`, `high`, `xhigh`, `max`; default `medium` | $0.10 / $0.50 |
| OpenAI balanced | [`gpt-6.1-terra`](https://platform.openai.com/docs/models/gpt-6.1-terra) | Same six; default `medium` | $1 / $5 |
| OpenAI strongest | [`gpt-6.1-sol`](https://platform.openai.com/docs/models/gpt-6.1-sol) | `low`, `medium`, `high`, `xhigh`, `max`; default `medium` | $2 / $10 |

[1] [Anthropic effort documentation](https://platform.claude.com/docs/en/build-with-claude/effort). [2] [Haiku model page](https://platform.claude.com/docs/en/models/haiku-5-5/overview). [3] [Anthropic models overview](https://platform.claude.com/docs/en/models/overview). OpenAI's model pages linked in the table also specify higher rates above 272k input tokens and separate cache and processing-mode rates.

Claude's `adaptive` is a thinking mode, not an effort value. Opus thinking is always on; Sonnet defaults to adaptive and supports `between_tools` at `high` or below; Haiku defaults to adaptive and can disable thinking under the documented constraints. Effort controls the whole response, including tool calls and thinking, rather than a fixed thinking-token budget. [Anthropic effort](https://platform.claude.com/docs/en/build-with-claude/effort), [Opus](https://platform.claude.com/docs/en/models/opus-5-5/overview), [Sonnet](https://platform.claude.com/docs/en/models/sonnet-5-5/overview), [thinking documentation](https://platform.claude.com/docs/en/build-with-claude/thinking).

## Pi mapping is not vendor capability

Installed `@earendil-works/pi-ai` 1.4.0 source (`dist/providers/data/anthropic.json`, `dist/providers/data/openai-codex.json`, `dist/api/anthropic-messages.js`, and `dist/api/openai-codex-responses.js`) describes pi's mappings, not an independent vendor guarantee:

- For the three Claude IDs, pi maps `low` through `max` to identically named vendor efforts and marks `minimal` unsupported; `off` is explicitly unsupported for Sonnet and Opus. The adaptive provider maps levels via model metadata and sends Anthropic effort configuration; pi's generic fallback maps `minimal` to `low` only when no model-specific mapping takes precedence.
- For Codex Sol and Luna, pi maps `minimal` to vendor `low`, and `low` through `max` to their namesakes. `off` maps to `none` for Luna and is unsupported for Sol. The Codex request builder uses these mappings for `reasoning.effort`.
- **Unverified in installed pi metadata:** `gpt-6.1-terra` has no entry in this installed `openai-codex` provider data. Its vendor API support above does not prove that this pi installation can select it, or what mapping a dynamically supplied or custom definition would use. No authenticated request was made.

## Recommended balanced policy

Use Sonnet 5.5 at `medium` for well-specified coding and Sol 6.1 at `medium` for complex coding; increase effort for demonstrated difficulty rather than using `high` or `xhigh` for every task. Sonnet's coding recommendation is explicit vendor guidance; Sol's is a conservative starting point based on its documented purpose and default, not a measured optimum. For cheaper bounded work, try Haiku or Luna at `low` for discovery and running named checks. Keep human-requested reviews at `high`. These are policies to evaluate, not claims of equivalent quality or guaranteed quota savings. Sources: [Sonnet migration guide](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide), [effort guide](https://platform.claude.com/docs/en/build-with-claude/effort), [Sol](https://platform.openai.com/docs/models/gpt-6.1-sol), [Luna](https://platform.openai.com/docs/models/gpt-6-luna).

Applied to Orca through separate provider policies: Claude uses Haiku 5.5 at `low` for scout/tester and Sonnet 5.5 at `medium` for coder / `high` for reviewer. Codex uses Luna at `low` for scout/tester and Sol 6.1 at `medium` for coder / `high` for reviewer. Workers stay on the parent subscription, with no automatic cross-provider fallback. Main-session default models remain unchanged. Startup effort is now `medium` for Haiku, Sonnet, Opus, Terra and Sol, and `low` for Luna. Explicit worker effort remains separate from startup settings. Other extensions retain the shared Terra balanced tier; its installed-provider availability needs verification before claiming it works through Codex.

## Practical policy and limits

- Anthropic recommends starting Sonnet at `medium` for well-specified agentic coding and moving to `high` for harder or longer work; its general guidance describes `medium` as balanced and `low` for simple, speed-sensitive tasks. Start Opus and Haiku at their documented `medium` defaults, reducing or raising effort after task-specific evaluation. [Sonnet migration guide](https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide), [effort guide](https://platform.claude.com/docs/en/build-with-claude/effort).
- **Conservative policy, not a measured optimum:** start OpenAI models at their documented `medium` API default; try `low` for routine tasks and increase for failures. Check quality and usage on representative work rather than assuming equal effort names mean equal work across vendors. The vendor model pages above establish the defaults, not this policy's optimality.
- Lower Claude effort trades capability for token savings; changes to top-level effort can invalidate cached prefixes, while supported per-message changes can preserve them. Haiku 5.5's tokenizer counts the same input text approximately 30% higher than Haiku 4.5, content dependent: a lower per-token price alone is not a task-cost comparison. [Effort guide](https://platform.claude.com/docs/en/build-with-claude/effort), [Haiku migration guide](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide).
- Claude Pro and Max have five-hour and weekly limits shared between Claude and Claude Code; Ultra has a weekly limit, with no five-hour limit for verified accounts. Actual message capacity varies; monitor plan usage rather than converting API prices to messages. [Claude Code plan limits](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-max-or-ultra-plan), [usage best practices](https://support.claude.com/en/articles/9797557-usage-limit-best-practices).
- OpenAI states ChatGPT Work and Codex share usage; its Plus and Standard Business five-hour local-message estimates are 15–160 for Sol, 35–285 for Terra, and 350–3,000 for Luna, not fixed limits. Context, reasoning, tools and caching affect usage; weekly limits may apply. API prices are separate from included subscription usage. [Codex pricing and limits](https://developers.openai.com/codex/pricing).

**Gaps:** No account-specific entitlement, quota, measured token efficiency, or successful pi request was verified. Official subscription estimates describe the vendors' named products, not a guarantee that third-party pi OAuth use is supported or charged identically.
