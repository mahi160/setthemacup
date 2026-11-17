# pi-flowd private journal

Issue #13 defines the private journal/task foundation; #14 adds incremental session ingestion, fixed-model journal generation, durable replay, and status reading. The implementation is self-contained Node TypeScript under `dotfiles/pi/.pi/agent/extensions/lib/flowd/`, with a dependency-free `package.json` ESM boundary and no `index.ts` (which would trigger extension autoload). Production domain modules have no host imports except the type-only structural registration interfaces and remain pure. Issue #15 adds scheduling in the separate flowd repository; #16 adds the shared Markdown-authoritative task service. Issue #17 adds a standalone Node CLI, shared command/snapshot service, and explicit `/flowd` extension views and decisions. Issue #18 adds the executable helper, on-demand readline popup, private installer configuration, and Alt-j tmux integration.

## Configuration and publication boundary

Read `~/.config/pi-flowd/config.json`, or the absolute/home-relative filename in `PI_FLOWD_CONFIG`. An explicit `vaultDir` is required; there is no guessed vault or per-project opt-in.

```json
{
  "vaultDir": "~/Documents/private-journal",
  "stateDir": "~/.local/state/pi-flowd",
  "sessionsDir": "~/.pi/agent/sessions",
  "publishedJournalDir": "~/.local/share/flowd/journal"
}
```

Only `vaultDir` is required. The other values shown are defaults. `PI_FLOWD_PUBLISH_DIR` overrides `publishedJournalDir`; the flowd integration passes its actual configured journal `repoPath`, rather than assuming the default. Configuration validation rejects unknown keys, invalid values, relative paths, and dangling symlinks. It expands `~` and resolves existing symlink parents even when the destination does not exist. Symlink resolution precedes `..` traversal.

Neither vault nor state may equal, contain, or be contained by the canonical published journal. State must not equal or be inside the vault. State identifiers, watermarks, receipts, and raw session material must never be stored in the published journal. The vault is private too: Markdown there is not a publication input. Keep configuration, vault, and state outside this public setup repository. `sessionsDir` is read-only input, never an output destination.

`PrivateStore` takes an already validated `FlowdConfig`. It rechecks canonical roots and publication isolation on access, rejects path escapes, symlink destinations/parents, and hardlinked files, and fails if a configured root has changed through a symlink. Do not bypass it for private pipeline outputs. Direct `withLock` callers must pass the validated private state directory. The directories must be private, locally owned storage; these checks do not defend against a malicious process replacing filesystem ancestors between system calls or uploading private files independently.

## First use and lifecycle

`openState(store)` atomically creates `<stateDir>/state.json` with version 1 and an immutable `startedAt` timestamp. Reopening retains it; corrupt or unsupported state is an error, not a reason to reset/import. Initialization does not read sessions or write vault Markdown. Concurrent initialization keeps the winning timestamp.

First use means **start tracking current/new activity**, not historical bulk import. The session reader skips complete records timestamped before `startedAt` when initializing any source, checkpointing the skipped prefix without sending it to AI. Retain eligible current/new records even if they arrived between state creation and the first scan. A source with only older entries can be baselined at its complete-record EOF. File modification time is not eligibility evidence. Resuming an old session allows its new activity, not its old transcript. An explicit future backfill operation would need separate user authorization. Deleting private state restarts this boundary; it is not a backfill request.

The explicit extension command and daemon CLI call the same `syncJournal` service, sharing config, identity, parser, state, and locks. The whole pipeline is serialized separately from individual storage writes. No interactive Pi session is required. The adapter owns bounded subprocess input/output and timeouts; the flowd scheduler owns invocation timing and subsequent retry attempts. Failures leave affected watermarks unadvanced and surface bounded sanitized status, without logging prompts, transcripts, configuration contents, or credentials.

## Project identity

`identifyProject(cwd, sessionId)` resolves the directory realpath and invokes Git through `execFile` argv, never shell interpolation. Git discovery environment overrides are removed and diagnostics use the C locale. The canonical realpath of `git rev-parse --path-format=absolute --git-common-dir` is hashed with the `git` namespace. Linked worktrees and nested worktree directories therefore share one project. Branch comes separately from `git symbolic-ref --quiet --short HEAD`; detached HEAD is `null`, and unborn branches retain their name. `cwd`, branch, and session ID remain separate provenance, never components of the Git project ID.

A confirmed non-Git directory uses its directory realpath hashed in the `directory` namespace. Distinct non-Git directories are distinct projects; symlink aliases are not. Missing Git, permission errors, dubious ownership, and other Git failures do not silently become directory projects. No remotes or network operations are involved. Moving a repository/common directory changes its ID; there is no remote-based relocation heuristic.

The argv options were checked against the installed Git manuals while implementing this foundation. The focused identity tests build isolated real Git repositories and linked worktrees.

## Sources, watermarks, provenance, and replay

`stableId(...parts)` is SHA-256 over a JSON array of strings, so tuple boundaries are unambiguous. IDs are opaque lowercase 64-character hex values, not paths or content summaries.

- `sourceId(sessionId)` identifies a Pi session independently of its filename, active leaf, branch, and cwd.
- `eventId(sessionId, entryId)` identifies an original persisted entry. Resumption and repeated scans retain it.
- A `Watermark` is a complete JSONL record boundary byte `offset` and SHA-256 `prefixHash` of the exact bytes before that offset. Do not advance over a partially written line. Never use line number, mtime, or active model context as the sole cursor.
- `PrivateState.watermarks` maps source IDs to watermarks. Verify the prefix before seeking; truncation or rewriting invalidates the cursor. Rescan eligible persisted entries using stable event IDs, not blind offset continuation.
- `PrivateState.receipts` maps output/decision IDs to `Provenance[]`: project ID, original session ID, entry ID, canonical cwd, branch or null, and source timestamp. It stores no transcript text. `parseState` validates persisted JSON at the boundary.

The session reader consumes persisted entries, not the reconstructed model context. A compaction summary is not fresh evidence for all summarized tasks; its own entry ID may be recorded as context, but it must not replay summarized activity as new events. Active-leaf changes do not erase receipts. For forked/copied history, resolve inherited entries to their original source session using the parent-session lineage before computing event IDs; only genuinely new entries use the fork's session ID. If origin cannot be established, do not invent fresh confirmations from copied history. `sessions.ts` implements v3 parsing and parent-session entry-ID comparison. Copied entries are left to their original session for processing, rather than re-attributed to a fork. An unavailable parent makes the affected source visibly pending; the reader does not follow arbitrary external lineage paths outside the configured source inventory.

Output IDs must be deterministic: for example, `stableId("timeline", eventId(...))`, `stableId("proposal", projectId, ...sortedEvidenceEventIds)`, `stableId("completion", acceptedTaskId, ...sortedEvidenceEventIds)`, `stableId("task", proposalId)`, and `stableId("focus", date, acceptedTaskId)`. Persist resolved/dismissed proposal receipts too. A reworded model suggestion is not a new identity. A proposal and its accepted task have separate IDs. Replayed confirmations must not create multiple accepted tasks or completions.

Commit Markdown first, then receipts/watermarks using their own observed state snapshot. There is no multi-file transaction. After a crash before checkpointing, an existing Markdown marker deduplicates the replay without replacing user text or checkbox state; the checkpoint can then catch up. Once receipted, a user-deleted entry stays deleted: do not resurrect it from transcript replay. If a file or marker is missing during uncertain crash recovery, surface the ambiguity instead of silently recreating a commitment. Never advance a watermark past a failed output write. Concurrent state conflicts require rereading and merging deterministic receipts/cursors, not retrying an old whole-state string.

## Editable Markdown

The following paths are relative to `vaultDir`. Dates are local calendar dates in `YYYY-MM-DD`, chosen by the reader/UI and kept stable during replay.

| Path | Entry kind | Ownership and meaning |
| --- | --- | --- |
| `daily/YYYY-MM-DD.md` | `timeline` | Append-only generated activity summaries; existing entries become user-owned. |
| `projects/<projectId>/resume.md` | `resume` | One generated resumption block; all surrounding notes are user-owned. |
| `projects/<projectId>/tasks.md` | `task` | Accepted commitments only; text, checkbox, and any deadline are user-owned. |
| `inbox/tasks.md` | `proposal` | Suggestions awaiting explicit acceptance or dismissal, not commitments. |
| `inbox/completions.md` | `completion` | Proposed completion of a specific accepted task, awaiting confirmation. |
| `focus/YYYY-MM-DD.md` | `focus` | At most three explicitly selected accepted-task references for that day. |

Managed entries use unobtrusive comments and ordinary Markdown. The identifier below is illustrative; actual IDs come from `stableId`.

```markdown
My handwritten project notes stay here.

<!-- pi-flowd task aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->
- [ ] Review the migration plan
  My deadline: 2030-03-12
<!-- /pi-flowd -->
```

A timeline/resume body is free Markdown. Task, proposal, completion, and focus bodies begin with `- [ ] `, `- [x] `, or `- [X] ` and nonempty text. Multiline notes are preserved. Stable comments are reserved syntax and must remain intact; malformed, duplicate, or nested markers cause an error rather than destructive repair. Handwritten material outside markers need not follow a schema and is preserved byte-for-byte, including line endings. `parseMarkdown` returns the original `text`, entry ranges, exact body strings, and checkbox/text views; it does not normalize or re-render user content.

`appendEntry` appends a new block or leaves an existing ID completely unchanged. It cannot reset a checkbox or regenerate wording on replay. Caller policy must distinguish receipts from genuinely new entries before appending. The three-item focus cap counts all focus blocks, including checked ones; freeing a slot is a deliberate user removal, not an automatic carry-forward. References to accepted task IDs and proposal/completion targets belong in the entry's Markdown body (for example a relative link to the task marker); their private evidence mapping lives in receipts.

`replaceResume` requires the exact previously generated body, including its trailing newline, or `null` for first creation. Save that baseline privately as `<stateDir>/resume/<projectId>.md` using `PrivateStore`. If the current block differs from the baseline or was deleted, preserve the edit and return an error for explicit reconciliation. Do not pass the freshly read block as the baseline: doing so would authorize overwriting a user edit. Only an unchanged generated block can be replaced. Write the new baseline after the Markdown commit. The pending job retains both the prior baseline and exact intended body: replay can recognize an already-installed intended body and finish the baseline write. Any other edit requires reconciliation, never unconditional replacement.

Markdown is authoritative. Checking an accepted task externally is user confirmation of completion; never uncheck it because a model disagrees. Checking a proposal is explicit acceptance; checking a completion proposal confirms its linked accepted task. `TaskService.reconcile()` validates those links, records the decision receipt, and applies the deterministic accepted-task update against a fresh snapshot. Neither AI inference nor an unchecked inbox item creates an accepted commitment. Focus selection is explicit, does not itself accept a proposal, and is capped at three. Deadlines are supplied/edited by the user, never inferred by AI. Unfinished tasks and focus do not automatically roll over to another day. Handwritten unmarked checkboxes remain notes. To capture one as a commitment, pass its text to `TaskService.addTask` with the project ID and a fresh request ID; the original note is not removed or implicitly adopted.

## Concurrency and filesystem guarantees

`PrivateStore.read(area, relativeName)` returns a `Snapshot` containing text (or `null` for absence) and a revision covering device, inode, size, nanosecond modification time, and change time. Reads detect concurrent changes. `replace(area, relativeName, expectedSnapshot, candidateText)` acquires the shared private-state lock, prepares a 0600 same-directory temporary file, flushes it, revalidates paths, and compares both revision and exact text immediately before commit. An observed external edit, deletion, or same-content inode replacement causes `ConflictError`; callers must reread, reparse, and recompute or surface the error. Never retry an unchanged candidate against a new snapshot.

New files are installed with an exclusive hardlink so an external creator cannot be overwritten. Existing files use atomic rename, so readers do not see partial output. All cooperating processes use `stateDir/writer.lock`, not a lock in the vault or publication repository. Candidate lock files are fully written before an exclusive hardlink publishes ownership. Defaults are a two-second acquisition bound and a 30-second stale age. Only an old lock whose owner PID demonstrably no longer exists can be recovered; a live/PID-reused owner is never evicted merely because it is slow. PID checks use signal 0, not termination. A separate exclusive recovery guard serializes stale removal. Corrupt locks fail closed. A crash while holding the recovery guard can require manual removal of `writer.lock.recovery` after verifying all writers have stopped; the implementation does not guess that an in-progress recovery is abandoned. Orphan `.lock-*` and `*.tmp` files are not authoritative state and can be removed while writers are stopped.

**Unavoidable boundary:** portable Node/filesystem APIs do not offer an atomic compare-and-swap of an existing pathname against an editor that ignores locks. Such an editor can write after the final comparison but before rename. The implementation minimizes that interval and never overwrites an *observed* edit, but cannot guarantee preservation of an unobserved write in that interval. Editors cooperating with `withLock` eliminate this race. Network filesystems and adversarial filesystem mutation are not supported. Rename atomicity is not a multi-file transaction or a guarantee against power-loss directory metadata loss.

## Standalone and AI invocation contract

The Node entrypoint is `extensions/lib/flowd/cli.ts`. Executable `bin/pi-flowd` finds this repository via `SETTHEMACUP` (default `~/.setup`), selects Node from PATH or the installed fnm default alias, and forwards arguments unchanged to that entrypoint. With no arguments it shows Today; `pi-flowd popup` opens the planner. Domain modules are shared by that CLI, popup, and Pi extension. No standalone SDK package installation/resolution is required; the CLI has only Node/domain imports.

The flowd daemon invokes that executable as a separate private pipeline and supplies `PI_FLOWD_PUBLISH_DIR` from its actual journal `repoPath`. It must not pass the private vault/state to flowd's journal renderer, staging, commit, push, or backup/publication code. No private pipeline output is automatically published. The CLI fails configuration validation before reading sources, creating state, or making model calls.

Background AI uses the installed **Pi CLI print mode**, fixed to provider `anthropic` and model **Anthropic Haiku 5.5**, exact ID `claude-haiku-5-5`. The required argv shape is:

```text
pi --provider anthropic --model claude-haiku-5-5
   --no-session --no-extensions --no-tools --no-mcp --no-skills
   --no-prompt-templates --no-context-files --system-prompt <explicit domain prompt> -p
```

Send the bounded private input over stdin, use argv without shell interpolation, and launch in a controlled private working directory. Do not add extension, skill, template, session, resume, or context arguments. Pi resolves credentials; do not read/serialize credentials or pass tokens on argv. Missing authentication/model availability or a nonzero print-mode exit is an explicit failure: no provider fallback, model fallback, or background picker. Validate the returned domain payload before any Markdown writes. `summarizer.ts` implements this adapter.

This contract was checked against installed `pi --help` and Pi 1.5.2 documentation: `docs/sdk.md` distinguishes embedding from isolated subprocesses; `docs/cli-integration.md` documents print mode, stdin/piped input, stdout results, stderr failures, and nonzero status for error, aborted, or truncated output. These are documentation references, not SDK imports. The implemented adapter enforces process timeouts, input/output limits, and structured output validation.

## Exported foundation APIs

| Module under `extensions/lib/flowd/` | Exports |
| --- | --- |
| `config.ts` | `FlowdConfig`, `loadConfig`, `parseConfig`, `canonicalPath`, `containsPath`; internal-boundary helpers `record`, `hasCode`. |
| `identity.ts` | `ProjectIdentity`, `identifyProject`, `stableId`. |
| `storage.ts` | `Snapshot`, `ConflictError`, `PrivateStore` (`read`, `replace`), `withLock`. |
| `state.ts` | `Watermark`, `Provenance`, `PrivateState`, `sourceId`, `eventId`, `parseState`, `openState`. |
| `markdown.ts` | `EntryKind`, `MarkdownEntry`, `MarkdownDocument`, `parseMarkdown`, `appendEntry`, `replaceResume`. |

Foundation tests live alongside the modules in `config.test.ts`, `identity.test.ts`, `markdown.test.ts`, and `storage.test.ts`. They use temporary directories, real Git fixtures, and independent Node processes, with no host imports or model calls. They cover path/publication isolation, symlinks, linked worktrees/non-Git identity, user-edited checkbox roundtrips, resume ownership, focus limits, state initialization/watermarks, external edits, cross-process conflicts, bounded locks, and dead-owner recovery. The focused `typecheck.mjs` dynamically resolves installed host declarations and checks production domain modules and the extension against them. It inherits the installer's strict and `noUncheckedIndexedAccess` flags, using preserve/bundler mode for jiti, with no new dependencies.

## #14 journal service APIs and integration

Import these modules directly, without a CLI or SDK host dependency:

- `journal.ts`: `syncJournal(config: FlowdConfig, options?: SyncOptions): Promise<JournalStatus>` and read-only `readJournalStatus(config: FlowdConfig): Promise<JournalStatus>`. Config must come from `loadConfig`/`parseConfig`. Status includes `startedAt`, number of checkpointed sources, pending validated job IDs/project IDs, and failures (`id`, sanitized `code`, optional allowlisted `reason`, `attempts`, `at`). Reading status does not initialize state or read sessions.
- `SyncOptions`: optional `summarize: Summarizer` for an injected external summarizer; `acceptedTasks: AcceptedTask[]` (the full validated unfinished backlog, with no record/text truncation at this boundary); `focusIds: readonly string[]` for model-context priority; `excludedSessionIds: readonly string[]` for independently known child/generated traffic; `now: Date` for deterministic initialization/status timestamps. The production default always invokes the fixed Haiku subprocess. No provider override, model override, picker, or fallback exists.
- `summarizer.ts`: `AcceptedTask {id, projectId, text}`, `SummaryInput {projectId, evidence, acceptedTasks}`, `Summarizer = (input: SummaryInput) => Promise<unknown>`, `validateSummary`, and `createPiSummarizer({cwd, executable?, timeoutMs?})`. `executable` exists for external fake-executable tests; production `syncJournal` uses `pi` and a private `stateDir/worker` cwd. Timeout defaults to 60 seconds and cannot exceed 120 seconds. Input is stdin JSON only, capped at 48 KiB; stdout/stderr are each bounded by the subprocess's 32 KiB buffer limit. Failure details never copy subprocess stderr into status. Both `PI_CHILD=1` and `PI_FLOWD_JOB=1` are set, and `--no-session` prevents generated sessions entirely.
- `sessions.ts`: `sessionFiles`, `readSession`, `extractEvidence`, `watermark`, `redact`, and their source/evidence interfaces. These are read-only source helpers, not approval or scheduling APIs.

**#15 scheduler:** flowd launches the private CLI with the actual publication directory supplied through `PI_FLOWD_PUBLISH_DIR`. The CLI must load validated private configuration and await `syncJournal(config)`, then exit nonzero when returned `failures` or `pending` are nonempty, as well as on thrown configuration/storage/lock errors. A resolved `JournalStatus` is not necessarily success. Retry on a later scheduled pass, not with another provider. The pipeline lock waits up to 120 seconds; individual storage locks retain foundation bounds and serialize manual and daemon invocations. Do not publish the private outputs or state. The daemon scheduler and executable wrapper use this shared contract.

**#16 tasks:** call `TaskService.reconcile()` before reading planning state and deriving `unfinishedAcceptedTasks(planning)` for `syncJournal(config, {acceptedTasks})`. Omitting this option disables completion targets. The task service and helper return the entire actual backlog without truncating text or records. #17 bounds only model context per project: focus first, then stable task-ID order, at most 32 records and 16 KiB serialized task context, with text excerpted to 240 characters. Full backlog validation no longer rejects large lists or long task text. Command snapshots/status report omitted and excerpted counts; no task Markdown is rewritten. The journal service never reads task Markdown to infer acceptance, sets deadlines, creates accepted tasks, or checks any checkbox. Task decisions use separate private storage and deterministic proposal IDs.

**#17 commands:** call `readJournalStatus(config)` for status/pending display without initiating a scan; call `syncJournal(config, {acceptedTasks, excludedSessionIds})` for explicit synchronization. Commands own UI and error presentation. The service does not read live Pi context, inject memory, or register commands/extensions.

## Source evidence and windows

The reader inventories regular `.jsonl` files recursively, without following symlink directories. Only newline-terminated records are consumed. It streams source snapshots in 64 KiB chunks without a whole-file size ceiling. Individual JSONL records are capped at 32 MiB; oversized or invalid records remain visibly pending rather than advancing their cursor. Original-byte prefix hashes are retained at complete-record boundaries, not raw source buffers. Older entries retain lineage IDs and branch metadata without transcript payloads, while eligible evidence is redacted and bounded. It verifies each byte-offset/prefix-hash checkpoint. A changed/truncated prefix rescans from the beginning and uses event receipts to avoid replaying processed evidence. File appends after the snapshot wait for the next invocation. First-use old records advance the checkpoint without a model call; newly appended records on an old/closed session remain eligible.

Only persisted user/assistant/tool-result messages are evidence. Assistant/tool-result text arrays are supported; assistant tool calls contribute the tool name only, not arguments. Thinking, images, system messages/prompts, compactions, branch summaries, custom entries, custom messages (including recap/flowd content), and usage entries are never source evidence. Tool-result text can support an outcome, but merely attempting a tool call is not evidence of success. Extension metadata is reserved as:

```text
customType: pi-flowd-session
 data: {child: boolean, branch?: string | null, generated?: boolean, job?: boolean}
```

Any positive child/generated/job marker excludes that session. Branch metadata applies in persisted order; absent historical metadata means `branch: null` and a visible “branch unknown” label, never the Git branch observed during ingestion. `identifyProject` is used only for canonical repository/worktree grouping and canonical cwd provenance. Fork parents must be present in the source inventory; inherited entry IDs are not re-journaled. Unmarked legacy child sessions cannot reliably be identified from v3 message records alone; callers can supply `excludedSessionIds`. #14 does not inspect the private stats database or retrofit historical metadata.

Events are grouped by canonical project, local calendar day, and fixed roughly 30-minute timestamp bucket, across concurrent sessions/worktrees. Each group is further chunked to at most 32 events and 48 KiB of serialized model input. Every eligible event is chunked or left pending; the service never advances past an unsummarized event. Each event contributes a redacted excerpt of at most 4,000 characters plus an explicit truncation notice. Evidence extraction is intentionally not a full transcript export. Redaction removes recognizable credential assignments/tokens/private keys, credential-bearing URLs, email addresses, and IPv4 addresses before model input; generated text is redacted again and escaped for Markdown. Pattern redaction cannot detect arbitrary unlabeled secrets, so locally trusted source storage remains a prerequisite.

The structured response permits at most three facts, three task proposals, and three completion proposals. Every item needs nonempty known evidence references. The model sees short `E1` evidence and `T1` task labels rather than opaque provenance hashes; valid labels are mapped back to the original IDs before persistence. Source filenames, session IDs, and entry IDs are omitted from the model payload. Unknown labels are rejected, not guessed or repaired. Facts have `outcome`, `decision`, or `leftOff` kinds and concise single-line text (12–240 characters, at least three words). Extra fields, markup/URLs/control characters, deadline fields, explicit invented dates or schedules in task proposals, unknown evidence, and unknown completion targets are rejected. Procedural phrases such as “by running tests” and dependency order such as “before merging” are not deadlines; factual discussion of software deadline handling is allowed. A quiet response has all three arrays empty. Nonempty proposals require substantive facts. Semantic truth and decision rationale depend on the fixed-model prompt and source evidence; syntactic validation cannot prove a model's interpretation.

Timeline blocks normally have a heading, up to three fact lines, and a source-links line. The heading gives actual observed first/last source timestamps, not worked duration or inferred hours. Sources retain session/entry IDs and safe percent-encoded local `file:` links, with historical branch labels where known. Receipts retain canonical cwd, project, session, entry, branch/null, and timestamp. Resume pages derive from the successfully applied journal chunk with the newest source observation across runs, not ingestion order. Late catch-up chunks still get timeline/proposal receipts but cannot replace a newer resume. Resume pages link back to the private daily journal; they do not synthesize accepted commitments or durable model memory. Local timezone is the service process timezone; pending outputs retain their originally chosen day/path across replay. Uncommitted work rescanned after a timezone change may be regrouped.

## Pending jobs, crash recovery, and status

The whole synchronization uses `stateDir/pipeline/writer.lock`, separate from `stateDir/writer.lock`. It never holds the latter around `PrivateStore.replace`. `state.json` retains the foundation schema for start time, watermarks, and receipts. `stateDir/journal.json` version 1 stores validated pending summary jobs and up to 128 most recent sanitized failures. Failures use `source-unavailable`, `summary-failed`, or `output-conflict`, with optional fixed reasons such as `record-too-large`, `proposed-deadline`, or `invalid-model-json`. Provider output, exception text, and transcript fragments are never persisted as reasons. Summaries get one attempt per project per invocation before that project is deferred. Independent projects continue. Failed model evidence remains in the source behind the uncommitted cursor, rather than copying raw prompts/transcripts into pending state.

Before any output is applied, a validated job stores exact rendered output bodies, stable IDs, provenance, and the previous/intended resume baseline. Jobs contain no raw evidence text. IDs derive from sorted evidence event IDs: `journal-job` plus project for a job, `timeline` for a timeline, `proposal` plus project for a task suggestion, and `completion` plus accepted target for a completion suggestion. Rewording does not change identity. Multiple task suggestions with identical evidence share an ID and therefore one block; richer task-disambiguation is not invented here.

Replay installs the same stored bodies without another model call. Existing timeline/proposal/completion markers remain user-owned, including edited text and checkboxes. Receipted deleted blocks are never re-created. Before attempting a new output write, the job durably records `attempted: true`. If replay finds that attempted marker absent, it reports `output-conflict` rather than guessing whether the write never occurred or a user deleted it. This conservative uncertainty also applies to a crash immediately before first creation; explicit reconciliation is required. No automatic destructive recovery command is provided in #14.

Resume replacement uses the privately saved old baseline. An edited/deleted block is preserved with visible pending conflict. If a crash occurred after the exact intended resume body was installed but before its baseline was saved, replay recognizes that body and safely completes the baseline save. It accepts only the pending job's old or intended baseline, never an arbitrary freshly read body. Surrounding handwritten notes are preserved.

All Markdown and the resume baseline commit before event/output/job receipts. Receipts commit before cursor advancement. A crash after receipts but before pending removal or cursor advancement simply removes the saved job and catches up through receipts. Each fresh state write uses an observed snapshot; competing later task-service writes produce a visible conflict rather than lost state. Once all eligible events for a source are receipted, its complete-record EOF watermark advances. Partial records and failed evidence remain uncommitted. These are replay guarantees over atomic file writes, not a multi-file transaction or power-loss guarantee.

## Proposal metadata for #16

Proposals remain ordinary editable checkbox blocks in `inbox/tasks.md`; completion suggestions stay separately in `inbox/completions.md`. Human-readable project/target and evidence links accompany this exact reserved body line (two leading spaces):

```text
  pi-flowd-meta: project=<64-hex-project-id>; evidence=<sorted-event-id>,<sorted-event-id>
  pi-flowd-meta: project=<64-hex-project-id>; target=<64-hex-accepted-task-id>; evidence=<sorted-event-id>,<sorted-event-id>
```

Task proposals use the first form; completion proposals use the second. There is no deadline or acceptance field. `tasks.ts` validates exactly one reserved line, hex IDs, nonempty unique evidence, the deterministic proposal/completion identity, and the matching readable project/target link. Completion confirmation additionally requires the specific accepted task marker in the metadata's project. Metadata is the authority for target selection, never AI natural language; readable links must agree with it. Decisions retain evidence event IDs that can be joined to original source evidence in `state.json`, without modifying those journal receipts. User edits outside reserved metadata remain ordinary Markdown. Checking a proposal or completion is handled by the explicit confirmation service described below.

`journal.test.ts` adds temporary-source tests for first-use/quiet windows, incomplete records, incremental/resumed/rewritten sessions, receipts/deleted blocks, copied fork history, compaction/custom/child exclusion, bounded chunks and privacy, overlapping synchronization, independent-project progress on model failure, resume edits, replay after resume-before-baseline/cursor crashes, uncertain deleted output, proposal metadata/accepted targets, real Git worktree grouping, and a fake external Pi executable for argv/stdin/flags, unavailable-model, output-bound, and timeout behavior. No repository modules are mocked. The verification summary below includes these isolated fixtures.

## #15 flowd scheduling integration

Changes live in `~/Documents/Coding/Projects/flowd/internal/fw/`. `Config.PrivateJournalCommand` is the optional YAML `private_journal_command` argv list. Omitted, null, or empty disables only this pipeline. Config loading rejects non-string, blank, or NUL-containing arguments and expands `~/` only in the executable. There is no shell interpolation, vault setting, or configuration schema bump. `AICommand`, existing session usage ingestion, focus/stats, database, and journal publication paths are unchanged.

The installer writes `[<absolute path to setup bin/pi-flowd>, "sync"]` as JSON-quoted YAML argv only when private configuration validates. The Node CLI reads its own `~/.config/pi-flowd/config.json` and implements the nonzero-on-pending contract above. Go neither chooses a model nor reads sessions: the #14 service owns incremental closed/abrupt-session discovery, durable receipts, overlap locking, and the fixed isolated `anthropic` / `claude-haiku-5-5` invocation. No new daemon or LaunchAgent is needed.

`runPrivateJournal` is a fourth goroutine under the existing daemon context. It runs immediately on each startup and every 30 minutes, serially. `runPrivateJournalOnce` is the synchronous test seam, with a five-minute production deadline. It uses `exec.CommandContext` directly, overrides inherited `PI_FLOWD_PUBLISH_DIR` with canonical/expanded `cfg.RepoPath`, and sets `PI_FLOWD_JOB=1`. Stdin, stdout, and stderr use the null device; no summary or subprocess diagnostic is captured or logged. A separate Unix process group is killed on cancellation/deadline, including ordinary Node/Pi descendants that inherit the group. Execution failures get no immediate retry; subsequent ticks/startups retry through the same CLI and retained private pipeline state.

`private_journal_status.json` lives under flowd's existing `dataDir()` (`$XDG_DATA_HOME/flowd`, otherwise `~/.local/share/flowd`), never in its published repository or database. Writes use a synced 0600 temporary file and atomic rename. Canonical publication overlap fails closed before invoking the CLI or creating status files. Records contain only `status` (`disabled`, `running`, `ok`, `pending`), UTC `at`, and an optional fixed `code` (`unavailable`, `exit`, `timeout`, `canceled`, `path-invalid`, `status-unavailable`). `fw status` adds this sanitized state, timestamp, and code while preserving existing daemon/DB count behavior. Missing status shows `pending [not-run]`; malformed status shows `pending [status-unavailable]`. A crashed daemon may leave `running` with its last timestamp until the next startup pass; the existing daemon line independently shows whether flowd is alive.

New Go tests in `config_private_journal_test.go` and `private_journal_test.go` cover omitted/invalid argv, executable-only home expansion, literal argv/no shell, canonical environment override, discarded output, status permissions/sanitization and restart/retry, immediate/scheduled serialized execution, real shell-subtree timeout/cancellation, and unchanged publication/DB sentinel files. They use temporary fixtures only, without a live Pi model. The Node end-to-end fixtures below exercise the implemented CLI/session/lock/publication boundary. The Go suite has an unresolved readiness failure described in the verification summary.

## #16 task service APIs for #17

Import `TaskService` and `unfinishedAcceptedTasks` directly from `extensions/lib/flowd/tasks.ts`. Construct `new TaskService(config)` with validated `FlowdConfig`; an optional second `PrivateStore` argument supports isolated storage fault fixtures. There are no Pi host imports, LLM tools, UI registrations, session reads, or model calls.

| API | Contract |
| --- | --- |
| `readPlanning(date: string): Promise<PlanningState>` | Read-only inventory of all managed project tasks, both inboxes, that day's focus, and pending operation IDs. Does not initialize state, apply checked proposals, or hide resolved inbox items. |
| `addTask(input: ManualTask): Promise<string>` | Explicit manual commitment; returns its task ID. Input is `{requestId, projectId, text, deadline?}`. Use a fresh request ID for a new capture; reuse it only to retry the same capture. Text is nonempty single-line text, not model-bounded. A reused request ID cannot switch projects. |
| `acceptProposal(id: string): Promise<void>` | Explicitly create the deterministic accepted task and check the proposal. Edited proposal text, user-added deadline, and notes are copied; generated project/evidence/metadata lines stay in the inbox and private provenance records. |
| `dismissProposal(id: string, options?: {remove?: boolean}): Promise<void>` | Record a terminal dismissal. Default keeps the inbox block untouched; `remove: true` removes only that block as part of this decision. |
| `confirmCompletion(id: string): Promise<void>` | Explicitly check only the validated target in the same project, then check the completion proposal. Missing or wrong-project targets conflict, never become new tasks. |
| `dismissCompletion(id: string, options?: {remove?: boolean}): Promise<void>` | Terminal completion dismissal, with the same keep/remove policy and no target changes. |
| `completeTask(projectId: string, id: string): Promise<void>` | Explicitly check an existing accepted task, retaining all text, deadlines, notes, markers, and outside content. |
| `selectFocus(date: string, projectId: string, id: string): Promise<void>` | Explicitly reference an unfinished accepted task; repeat selection is idempotent. All focus blocks, including checked ones, count toward three. Does not alter the backlog or confirm completion. |
| `removeFocus(date: string, id: string): Promise<void>` | Remove that date's reference to the accepted task ID, preserving other blocks and outside notes. Does not remove or complete the task. |
| `reconcile(): Promise<void>` | Resume pending task operations, then accept externally checked proposals and confirm externally checked completion proposals. Accepted task checkbox/text/deadline edits are already authoritative on every read and need no write-back. |
| `abandonOperation(id: string): Promise<void>` | Explicitly end a pending conflicted/uncertain operation without modifying Markdown or undoing any installed output. Its terminal receipt suppresses future replay. |
| `unfinishedAcceptedTasks(planning: PlanningState): AcceptedTask[]` | Return all unchecked accepted `{id, projectId, text}` records, with no model-context truncation. `AcceptedTask` is a type-only import from `summarizer.ts`; there is no journal/task circular import. |

Exported types are `Task`, `TaskOutcome`, `TaskProposal`, `FocusItem`, `PlanningState`, and `ManualTask`. `Task` extends `AcceptedTask` with `checked`, exact `body`, and `deadline` (the raw user-edited `  Deadline: ...` value or `null`). `TaskProposal` contains `id`, `projectId`, `target` (null for task proposals), sorted `evidence`, `text`, exact `body`, `checked`, and terminal `outcome` or null. Outcomes are `accepted`, `dismissed`, `confirmed`, `manual`, and `abandoned`; pending operation IDs are separate from the outcome. `FocusItem` contains reference `id`, `projectId`, accepted `taskId`, exact `body`, and `checked`. `PlanningState` contains `date`, `tasks`, `proposals`, `completions`, `focus`, and `pending`.

Dates are explicit valid local calendar `YYYY-MM-DD` values. `addTask` validates an optional user-supplied deadline and writes `  Deadline: YYYY-MM-DD`; no other command invents a deadline. External deadline wording and any other body notes remain untouched, including nonstandard deadline text. There is no midnight processing, overdue projection, automatic focus selection, rollover, or automatic reopening. A later external uncheck is a user edit, not something reconciliation reverses. Checking a focus reference alone does not complete its target. New task blocks have Obsidian `^<taskId>` block references; focus links use `tasks.md#^<taskId>`. Existing managed comments remain the stable parsing/identity authority.

Handwritten unmarked checkboxes remain notes. The command and popup manual-capture interfaces call `addTask` explicitly to create a separate managed commitment; they do not scan and adopt unchecked notes. Acceptance, dismissal, completion, focus, and abandonment methods belong behind explicit human UI/CLI actions, never an LLM tool that can auto-accept commitments. `reconcile` treats a checked managed inbox checkbox as that human action, not as a new model decision.

### Private task metadata and recovery

Task operations serialize across processes on `stateDir/tasks/writer.lock`, initialized through `tasks/.keep`. This is separate from the per-replacement `stateDir/writer.lock`; the service never nests that non-reentrant store lock. Journal generation retains its separate pipeline lock and appends inbox items through `PrivateStore`, so concurrent generation/editor writes can still produce `ConflictError`. Callers must report the conflict and reread/reconcile, never retry a stale whole-file candidate. Read-only planning can show a durable pending operation while a multi-file decision is in progress.

`stateDir/tasks/decisions.json` is private version-1 JSON: `{version: 1, decisions: {[operationId]: {outcome, projectId, taskId, evidence, done, actions}}}`. Proposal/completion operation IDs are their marker IDs. Manual operation IDs are `stableId('manual', requestId)` and manual task IDs are `stableId('task', operationId)`; accepted proposal task IDs are `stableId('task', proposalId)`. Manual decisions have empty evidence, never fabricated session/entry provenance. Original journal `state.json`, its start boundary, watermarks, and receipts are never written by task operations.

Each pending action stores `path`, marker `id`, `kind`, `mode` (`append`, `check`, `remove`), intended `body`, original `expected` snapshot (`text` and `revision`), and `stage` (`ready`, `attempted`, `done`). Pending snapshots and intended bodies are private recovery data, not journal evidence. Decisions and each attempted action are durably stored before the corresponding Markdown write. All fresh actions require observed snapshot preconditions; no stale editor content is overwritten. Completed/abandoned decisions clear actions, retaining only outcome/project/target/evidence receipts.

After an append-before-check crash, an existing accepted marker completes the append action without replacing its edited text or status. Interrupted check/removal actions whose file changed are retired without touching the editor's version, including later unchecks or deletions. A ready action with stale inputs conflicts; an attempted append whose marker is absent also conflicts because a never-installed output and a user deletion cannot safely be distinguished. An explicitly abandoned operation leaves any already-installed task intact and never recreates missing tasks or proposals. It is terminal; capturing a replacement commitment requires a fresh explicit manual request. No automatic rollback or destructive repair is attempted. Resolved/dismissed/abandoned decisions are never replayed, so a regenerated checked inbox entry cannot loop or resurrect a deleted commitment. Keep/remove is chosen when making the decision; a repeated decision is idempotent, not a second cleanup request.

`tasks.test.ts` adds isolated fixtures for manual capture, provenance/evidence deduplication, acceptance/discard, same-project completion validation, checked inbox reconciliation, edited/deadlined/checked tasks, unchanged outside notes, crash/retry/deleted outputs, explicit abandonment, concurrent editor conflicts, independent-process acceptance and focus-cap serialization, date transitions, and full-backlog context. The verification summary below includes these isolated fixtures.

## #17 commands, extension, and #18 popup contract

`commands.ts` exports `runFlowdCommand(args: readonly string[], options: FlowdCommandOptions): Promise<FlowdCommandResult>`. Required `options.config` is validated `FlowdConfig`; optional `cwd`, `date` (local calendar date), `now`, and `requestId` support deterministic callers. Reuse `requestId` only for retrying the same manual capture. Optional `summarize` and `recommend` inject external functions for tests, not model selection. Production uses the fixed Haiku adapter. `loader.ts` exports `runConfiguredFlowdCommand(args, options?)`, which loads and validates private config before invoking the service. Neither module imports the Pi host.

`FlowdCommandResult` is `{text, exitCode, snapshot}`. `snapshot` is null on early/configuration failure; otherwise `FlowdSnapshot` contains the full `planning`, grouped `projects`, `journal` status, per-project `taskContext` omission/excerpt counts, optional `recommendation`, `recommendationOmitted`, `recommendationExcerpted`, and `warnings`. Failed recommendation calls leave `recommendation` null with a nonzero result, not a fabricated fallback. All command errors are returned as text/nonzero rather than thrown. Journal pending/failures and task conflicts/pending operations also produce nonzero status, including after a successful explicit decision. Every read/operation first attempts task reconciliation; a conflict remains visible and blocks new mutations except explicit operation abandonment. Read views remain available when planning can still be parsed.

The standalone entrypoint `cli.ts` passes `process.argv.slice(2)` through the loader, writes text to stdout, and sets `process.exitCode`. It requires no interactive Pi conversation. There is no JSON flag: the Node popup imports the service for structured snapshots, and `bin/pi-flowd` forwards CLI arguments to this entrypoint.

### Exact argv syntax

```text
today
resume [projectId]
inbox
now
sync
status
help
task add [--project projectId] [--deadline YYYY-MM-DD] -- text
task done taskId
proposal accept proposalId
proposal dismiss proposalId
completion confirm completionId
completion dismiss completionId
focus add taskId
focus remove focusId
operation abandon operationId
```

No args means `today`. IDs are full lowercase hex IDs or unique hex prefixes within the relevant inventory; unknown/ambiguous prefixes fail without acting. Task IDs, proposal IDs, completion IDs, and focus-reference IDs are distinct. `focus remove` takes the focus-reference ID displayed by Today (the service translates it to the task-service target ID). Dismissal keeps inbox Markdown and records the terminal decision; Inbox shows unresolved items only. The direct command is explicit human confirmation. No model tool exposes these operations.

`task add` requires `--` before its text and defaults to the project identified from cwd; `--project` selects a known project. Only explicit `--deadline` sets a deadline. Text after `--` is joined with spaces and sent directly to `TaskService.addTask`, never evaluated by a shell. The extension splits arguments on whitespace; it does not interpret quotation or shell escapes. The CLI receives ordinary shell argv. Example invocations:

```bash
pi-flowd today
pi-flowd task add --deadline 2030-03-15 -- Review migration assertions
pi-flowd sync
```

In Pi, use `/flowd today`, `/flowd task add -- Review migration assertions`, `/flowd focus add <task-prefix>`, `/flowd resume <project-prefix>`, or `/flowd now`. Bare `/flowd` opens a small read-command menu only in a TUI with UI support; outside that mode it returns Today without prompting. Mutations require subcommands; merely visiting Inbox or Today does not accept an unchecked proposal or select focus. Reconciliation still applies externally checked managed inbox items, as specified in #16.

### Views and next action

`views.ts` exports `readProjectViews(config, ids, currentIdentity)` and `ProjectView`. Each project appears once by canonical ID; labels derive from current/receipt cwd and, when Git discovery succeeds, the canonical common directory's parent basename. Missing directories use the last cwd basename; projects without cwd evidence get an explicit unknown label. Full IDs remain available for unambiguous commands. Each view retains `cwd`, newest successful timeline `observedAt`, actual editable resume body or null, and deduplicated source provenance with original event `id`, session `sourceId`, session/entry IDs, branch/null and source timestamp. Resume text preserves the generated daily/source file links; it never opens or copies a transcript. Missing snapshots and older observation dates are explicit rather than synthesized from memory.

Today shows that date's selected focus plus the full authoritative task list, including checked tasks and untruncated notes/deadlines. Missing/completed focus targets remain visible; they are never silently rolled over or reopened. Resume is global unless a project is selected; Inbox is cross-project proposal/completion review; Status includes tracking start, source count, pending IDs, sanitized failures and AI task-context omissions. `sync` reconciles and passes the full unfinished backlog into the shared journal service, then returns nonzero if pending/failures remain. A quiet sync creates no speculative journal activity and requires no UI.

`recommendation.ts` exports `recommendationContext`, `validateRecommendation`, `createPiRecommender`, `RecommendationInput`, `Recommendation`, and `Recommender`. Context contains only unfinished selected focus (hard priority), explicit user deadlines, accepted-task notes/blockers and the latest available journal left-off summaries with observation dates and valid event IDs. When focus exists, unrelated backlog/projects are excluded from recommendation context. Without focus, only tasks with explicit deadlines or notes and journal left-off evidence are candidates. No raw sessions, calendar, energy, scores or time slots are supplied. Task candidates use stable ID order, at most 32 records/24 KiB; evidence uses newest project observations first, at most 12 records. Text, notes and deadline context may be excerpted; the complete payload remains within 48 KiB. Omissions/excerpts are visible while task lists and Markdown remain intact.

No evidence yields a clarification question without a model call. Otherwise one fixed `anthropic` / `claude-haiku-5-5` JSON operation returns one action plus reason and task/evidence references, or a question. Actions must cite supplied IDs and, when focus exists, at least one selected focus task and only related project evidence. Unknown IDs, unsupported date literals, urgency/time-slot wording, extra fields and malformed text are rejected. Semantic interpretation remains the model's responsibility; schema validation cannot prove that prose follows evidence. Missing/unavailable/invalid model output is a visible failure, never another model or a heuristic action. `createPiJsonRunner` in `summarizer.ts` is the shared no-tools/no-session/no-extensions/skills print adapter used by journaling and recommendations.

### Extension persistence

`extensions/pi-flowd/index.ts` replaces the notification-only `pi-obsidian` stub. `/flowd` delegates the loader/service and appends `{text}` under `pi-flowd-view`; a generic custom entry renderer returns `new Text(data.text, 0, 0)`. These are custom entries, not custom messages: command views never enter model context. There are no context hooks, user-message sends, LLM tools, startup popups, automatic journal scans or startup vault/config initialization.

`registration.ts` registers `session_start` (including resume/reload) and `agent_settled` metadata stamping. It appends `pi-flowd-session` with `{child: PI_CHILD === '1', generated: PI_FLOWD_JOB === '1', branch}` only when those values differ from the latest persisted stamp. Identity failure records an unknown branch without failing startup. The session reader excludes child/generated sessions; future messages in ordinary main sessions remain eligible. Startup persists only Pi metadata, not actual private planner configuration or vault/state files. `pi-recap` is unchanged and independent.

New `commands.test.ts`, `recommendation.test.ts`, and `registration.test.ts` contain temporary real task/journal/Git fixtures, externally injected recommendation/summarizer functions, a fake external Pi executable, structural host registration, and standalone CLI subprocess cases. They cover confirmation flows, source references, worktree grouping, catch-up resume ordering, large/long backlogs, context bounds, questions/model failures, pending/error display and lack of context injection. No repository-owned modules are mocked. The helper, popup, tmux and installer integration and isolated end-to-end fixtures are described below; verification outcomes are summarized at the end.

## #18 global planning popup and installation

`Alt-j` toggles `pi-flowd popup`: open in the current pane directory, or close from any popup prompt without confirming a pending decision. The binding audit covered repository tmux, Ghostty, zsh, Neovim, Pi and workmux bindings; Alt-j was unused. Alt-p/o/n/l stay unchanged, including Alt-n quick capture. Nothing opens automatically, and `pi-recap` remains independent. Extras links `bin/pi-flowd` even when the optional flowd tracker is disabled. It works outside an active Pi conversation.

The plain Node/readline menu has four sections plus explicit sync/retry and quit:

- **Today:** shows this day's chosen focus (maximum three, no automatic rollover). Choose an unfinished backlog item by number to focus or explicitly complete it; remove a chosen focus with confirmation. Capture requires choosing a project, entering text and an optional user deadline, then confirming the commitment.
- **Resume:** choose a project by label to display the shared left-off snapshot, observation time, source references and journal evidence links.
- **Inbox:** choose a pending task suggestion or completion. Review its complete body and explicitly accept/confirm or dismiss it; viewing or cancelling makes no commitment.
- **What now?:** invokes the existing shared `now` command, including evidence references, clarification when insufficient, and visible fixed-Haiku errors without fallback.

Lists page ten numbered items at a time (`n`/`p`), with full item text before a decision. Long output pages at most eighteen wrapped lines at a time, sized to the terminal (Enter to continue, `b` to stop reading). Enter cancels selection/confirmation; Alt-j closes, as do q at the main menu, Ctrl-C or EOF. Status includes pending operations, journal failures/conflicts and context omissions. Missing or invalid configuration stays visible with setup instructions and a retry/quit prompt instead of closing immediately. All actions reuse `runConfiguredFlowdCommand`; no second task or recommendation implementation exists.

### Private installer overlay

The only added installer setting is `flowd.privateJournalVaultDir`, an empty string by default. Set the actual vault location **only** in `~/.config/setthemacup/config.json`, then run `setup --only flowd` with the existing `features.flowd` opt-in. Do not put a personal vault location in public `config.json`. The helper itself does not require enabling the tracker; alternatively create the private pi-flowd config directly using the schema above.

When the vault setting is present and `~/.config/pi-flowd/config.json` is absent, the Flowd step validates and creates that file with mode 0600. It writes explicit paths: the user-selected vault plus installer-home defaults for state, sessions and publication. State defaults to `~/.local/state/pi-flowd`, sessions to `~/.pi/agent/sessions`, and publication to `~/.local/share/flowd/journal`. Customize those paths in the private pi-flowd file. Repeated installs never overwrite it. An existing validated private pi-flowd config enables the pipeline without the installer vault overlay. Validation uses the actual installer publication directory to enforce isolation. Missing or invalid private settings leave existing stats installation usable, report setup guidance, and do not add the private command. Dry-run validates/previews without writing. Vault paths/content are not included in task messages, YAML or generated docs.

Generated flowd YAML gains only this optional argv key when private config validates:

```yaml
private_journal_command: ["/absolute/path/to/setup/bin/pi-flowd", "sync"]
```

Arguments are JSON-quoted for YAML safety, including repositories whose paths contain spaces or quotes. Existing hand-edited flowd YAML is preserved: add the optional key there yourself using the actual setup repository path. `check()` reports missing private config/argv; next steps explain setup and the separate updated-fw requirement. The stats command remains exactly `pi -p --model anthropic/claude-haiku-5-5:low`; stats, database backup and GitHub publication semantics are unchanged. The private vault/state never become publication inputs.

**Source support is not deployment.** Private scheduling requires a separately built/deployed `fw` containing #15's `private_journal_command` support. An older installed release does not activate the pipeline merely because this YAML exists. Installer configuration does not replace the binary or restart the daemon. Until that deployment, explicit `pi-flowd sync` or menu sync/retry uses the same private pipeline on demand.

### Isolated fixtures

`popup.test.ts` exercises scripted menus against real temporary TaskService/command storage: explicit capture, deadlines, decisions, focus cap/removal, paging, questions, visible model failures and EOF cancellation. `helper.test.ts` covers executable argument forwarding, PATH/fnm Node selection, default Today, standalone unconfigured/invalid popup, binding uniqueness, unchanged Alt-n and independent helper linking. `popup.integration.test.ts` feeds a real closed-session JSONL fixture through the actual fixed-Haiku adapter to an external fake Pi executable, validates every isolation/model flag, writes private journal/proposals, accepts through the popup, reconciles an editor checkbox, selects focus and requests an evidence-linked next action. It also preserves source/publication sentinels and exposes resume conflicts/model failures. `installer/src/pi-flowd.test.ts` covers private defaults/overlay, dry-run, fresh/repeat generation, hand-edit preservation, 0600 mode, privacy, YAML argv quoting and the unchanged stats command. No owned modules are mocked; all fixture state is temporary.

## Verification

`node --test --test-concurrency=1 dotfiles/pi/.pi/agent/extensions/lib/flowd/*.test.ts` passed all new Node tests with zero skipped, including popup, helper and end-to-end fixtures. `cd installer && pnpm typecheck` passed after fixing the initial domain ESM/path/narrowing failures. `node dotfiles/pi/.pi/agent/extensions/lib/flowd/typecheck.mjs`, `bash -n bin/pi-flowd` and `cd installer && pnpm run docs` also passed.

`cd installer && pnpm test` reported 51 passed and one existing unrelated failure at `installer/src/installer.test.ts:45`: the hardcoded tap list expects `abue-ammar/tinycast` and `mahi160/tbis`, while the manifest concurrently removed Tinycast. Neither the test nor the manifest was changed to resolve it.

In the separate flowd checkout, `go test ./...` failed the new `TestPrivateJournalTimeoutAndCancelKillSubtree/timeout` at `private_journal_test.go:145` with `fixture did not reach expected state`. `go test ./internal/fw -run '^TestPrivateJournalTimeoutAndCancelKillSubtree$' -count=1 -v` passed, but the full-suite rerun still failed readiness. The cause is UNVERIFIED; a suspected 300ms startup budget has not been established as the cause. The read-only `gofmt -l` check of the five new/changed Go files produced no output.

Live real-Haiku/vault use, a real tmux popup, deployment of the updated `fw`, and daemon activation remain UNVERIFIED and were not performed. Configure the private vault and deploy the updated `fw` separately; source support and fixture success do not activate the installed daemon.
