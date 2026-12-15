# PR review workflow checks

These are static walkthroughs of the prompt-driven PR review workflow, not live-model evaluations or posting tests. No GitHub comments were sent.

## Artifact identity and posting

| Synthetic scenario | Expected behavior |
|---|---|
| `github.com/example/one` PR 42 and `github.com/example/two` PR 42 | Separate owner/repository/PR directories and latest pointers |
| One PR audited at two head commits | Separate revision directories; each report links to its own screenshots |
| Branches `feature/a` and `feature-a` | Distinct URL-encoded local branch components |
| Matching repository, PR, base/head and selected findings | Eligible to post only the explicitly requested findings, after duplicate checks |
| Missing or malformed identity metadata | Stop before any write; request a fresh audit |
| Stale head or base commit | Stop before any write; request a fresh audit |
| Mismatched repository or PR | Reject the report, even when PR numbers match |
| One valid and one unknown finding number | Reject the entire request; never partially post |
| Rewritten history or invalid incremental baseline | Full review, not an incremental diff |

The workflow is instruction-based. It is not a runtime security boundary against a model ignoring its instructions or modifying metadata. A deterministic posting gate would require a separately specified tool rather than claiming prompt text enforces API access.

## Discovery

A small isolated conditional change requires its diff, enclosing implementation and relevant contract, not unrelated complete files. A shared contract change requires expansion into affected callers and invariants. Linked requirements, existing comments, repository standards, UI checks and incremental-review rules remain applicable.

## Verification

| Candidate | Evidence required |
|---|---|
| Reproducible low/medium defect | Focused failing reproduction or test plus a checked counterexample; no duplicate model verification |
| Ambiguous behavioral claim | Independent verifier with concrete code evidence |
| Related ambiguous candidates | One bounded assignment with a separate verdict for each candidate |
| High-severity security, data loss or production breakage | Two independent confirmations, even when a reproduction exists |
| Refuted, failed or inconclusive verification | Omit the finding |

Report formatting, explicit posting consent and duplicate-comment handling are preserved. Future validation of actual model compliance should use synthetic PR fixtures in an evaluation environment, not production comments.
