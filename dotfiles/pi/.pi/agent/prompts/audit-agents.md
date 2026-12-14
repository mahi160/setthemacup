---
description: Audit agent instructions (AGENTS.md, APPEND_SYSTEM.md, skills, orca prompts) for dated or conflicting text
argument-hint: "[paths]"
---
Audit the agent instruction surface for text that no longer fits the model running this session, the repo, or other instructions. Scope: ${@:-AGENTS.md / CLAUDE.md files in this project, ~/.pi/agent/APPEND_SYSTEM.md, ~/.pi/agent/skills/*/SKILL.md, and the role prompts and delegate tool guidelines in ~/.pi/agent/extensions/pi-orca/index.ts}.

Report findings only, then propose a diff. Do not edit anything until I confirm. A clean file is a valid result; an empty diff is better than an invented one.

For each line, ask whether the model already knows or does this unprompted. Keep context only the author has: environment facts, conventions, reasons, tool contracts, safety and approval gates on named destructive actions. Flag:

1. Pressure language: stacked MUST/NEVER/CRITICAL with no reason; hedges ("try to", "if possible") on real requirements; generic boosters ("be thorough", "double-check your work") that name no specific check.
2. Choreography: numbered steps for judgment work, numeric word/line caps, fixed update cadences, "don't narrate" suppressors. These come out together, replaced by who the reader is and what they need.
3. Prohibition lists: keep a "never" that has a reason or encodes a real constraint; restate pure style bans positively.
4. Fossils: workarounds for named old models, "now/no longer/instead of" phrasing, past-tense incident history, pinned model names or versions that will rot.
5. Volatile facts: every path, command, flag, script name, and version an instruction file names. Check that each still exists (read scripts and manifests; do not run them). A fact the repo contradicts is high confidence.
6. Conflicts: two files or lines that rule differently on the same point and load together (AGENTS.md vs APPEND_SYSTEM.md vs orca guidelines vs skills). Use `git log`/`git blame` to tell which is newer. Copies that agree are fine.
7. Tool and sub-agent text: under-described tool contracts, behavior smuggled into tool descriptions, delegation mandates that fire regardless of task size.
8. Approval gates scoped to vague categories instead of named actions; anything that must never happen without a person but is enforced only in prose (say whether pi-permissions already enforces it).

Do not flag length alone, a one-line role statement, exact scripts for fragile operations, or safety/permission rules (flag them only, never propose removal).

Report: one row per finding with `file:line`, pattern number, why it no longer fits, confidence (high/medium/low), action (remove/rewrite/flag). Then the proposed diff for medium and high findings. Never quote secrets or private.env contents.

Deeper upstream checklists, if needed: https://raw.githubusercontent.com/anthropics/skills/main/skills/claude-api/shared/prompt-audit.md and .../harness-audit.md
