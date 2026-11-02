# Local usage and subscription history

Pi records new observations in the `requests` and `quota` tables of `~/.pi/agent/pi-stats.db`, next to the prompt-level `runs` and `compactions` tables. The database is private (`0600`) and gitignored. `/stat` shows all of it in one dashboard. Reload or restart existing Pi sessions to activate the updated extensions. Old transcripts are not backfilled into `requests`.

The earlier standalone `~/.pi/agent/usage-history/history.db` is imported on session start and on `/stat`. Before each import, consistent SQLite backups of both databases are written to `~/.pi/agent/usage-backups/` (`0700` directory, `0600` files). The import is transactional and idempotent, and the original file is kept. Delete the legacy file and backups by hand once you no longer need them. If an import fails, Pi warns and retries next time.

## What is recorded

The `requests` table stores one row for each completed assistant response observed by Pi Stats, including error and aborted responses. Each row contains its request-start timestamp in UTC milliseconds, session and parent-session IDs, working directory, source, actual provider/model, requested thinking level, stop reason, sanitized error category, input/output/cache tokens, optional reasoning-token breakdown, and API-equivalent cost estimate. Reasoning tokens, when reported, are a breakdown and must not be added to output again.

Sources distinguish `main`, `orca:<role>`, `spawn`, `spawn:<command>`, and `recap`. Nested shell children inherit the command source and parent-session label; they are not separately identified as discovery versus candidate verification. Root-session labels associate workers with their caller without storing their task text. Agent-loop requested thinking is taken from the response when available, then the active context; unavailable levels are marked `unrecorded`.

Worker extensions record their own responses even under `--no-session`. Parent tool-result usage is deliberately excluded, avoiding double counting worker tokens. In-process recap responses are explicitly recorded, including failed responses returned by the provider. Transport failures that throw without a response cannot supply token usage and are not reconstructed. Compaction events and their cost stay in `compactions`; they are not included in `requests`. `runs` (one row per prompt) and `requests` (one row per response) cover overlapping usage. Never add their totals together; the dashboard shows them as separate panels.

The `quota` table stores provider, original fetch timestamp, window (`5h` or `7d`), and percentage remaining. Root Pi sessions sample both Claude and Codex on session start, before/after agent runs, and every five minutes while the TUI is open. The existing quota reader supplies validated, cached values with five-minute freshness, authentication-change checks, request coalescing and failure backoff. Repeated cached snapshots are deduplicated by provider, fetch timestamp and window. Failed refreshes do not invent a fresh timestamp or zero allowance. No new quota polling is performed by worker sessions.

Missing quota windows, unsupported authentication, expired credentials or provider errors produce gaps, not evidence of full or empty allowance. The recorder warns if local history cannot be written. It does not record prompts, responses, tool arguments, raw error messages, credentials, account identifiers or raw quota responses. Project paths and usage metadata are still private information; keep backups private too.

## Useful queries

Open the database with a read-only SQLite client. Project and model workload:

```sql
SELECT cwd, provider, model, thinking, source,
       count(*) AS requests,
       sum(input) AS input, sum(output) AS output,
       sum(cache_read) AS cache_read, sum(cache_write) AS cache_write,
       sum(cost) AS estimated_cost
FROM requests
GROUP BY cwd, provider, model, thinking, source
ORDER BY estimated_cost DESC;
```

Limit/error timeline:

```sql
SELECT datetime(timestamp / 1000, 'unixepoch') AS request_started_utc,
       provider, model, cwd, source, error_kind
FROM requests
WHERE error_kind IS NOT NULL
ORDER BY timestamp;
```

Observed allowance timeline:

```sql
SELECT datetime(fetched_at / 1000, 'unixepoch') AS observed_utc,
       provider, window, remaining
FROM quota
ORDER BY fetched_at, provider, window;
```

## Estimating what a subscription provides

Compare workload between real quota observations, separately for each provider and window. For Claude, group weekly analysis around the account's Sunday 21:00 UTC+6 reset, not calendar weeks. Codex has its own reset schedule; do not assume it shares Claude's. Reset times are not currently retained by the quota reader, so percentage increases are possible reset signals, not authoritative reset timestamps. Account changes and provider adjustments can also cause discontinuities.

For a clean measurement, note plan changes and avoid concurrent usage in Claude/ChatGPT/Codex outside Pi during the interval. Compare several complete cycles, separated by model, thinking, project and worker source. Short requests and long-context tasks are not equivalent units. Five-minute sampling cannot assign an allowance change exactly to one task when projects or sessions overlap. Provider percentages can lag or be rounded, and provider quota weighting is not exposed. API dollar estimates are not subscription-credit balances.

This history supports empirical statements such as “this workload used roughly 20 percentage points of the weekly allowance.” It cannot establish a guaranteed token cap or recover unobserved usage from other applications. Keep at least two or three complete weekly cycles before drawing conclusions about a stable workload capacity.

This is metadata collection, not a replacement dashboard. `/stat` continues to show the existing run-based statistics. Preserve both databases with a SQLite-aware backup if you need longer-term retention; copying only a live database file can omit WAL transactions. No automatic upload, public commit or deletion is configured.
