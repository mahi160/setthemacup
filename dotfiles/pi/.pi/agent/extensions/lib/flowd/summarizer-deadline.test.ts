import assert from "node:assert/strict";
import { test } from "node:test";
import { stableId } from "./identity.ts";
import { validateSummary, type SummaryInput } from "./summarizer.ts";

const evidence = stableId("evidence", "deadline-validation");
const input: SummaryInput = {
  projectId: stableId("project"), acceptedTasks: [],
  evidence: [{ id: evidence, sessionId: "fixture", entryId: "entry", timestamp: "2030-03-12T10:00:00Z", branch: null,
    role: "assistant", text: "Implemented request deadline handling and left verification pending.", source: "/fixture/session.jsonl" }],
};
const response = (text: string) => ({
  facts: [{ kind: "outcome", text: "Implemented request deadline handling", evidence: [evidence] }],
  tasks: [{ text, evidence: [evidence] }], completions: [],
});

test("procedure and dependency wording are not invented deadlines", () => {
  for (const text of [
    "Verify the change by running focused tests",
    "Check cancellation before merging the change",
    "Investigate failures due to network retries",
    "Review the request deadline handling",
    "Verify shutdown before restarting the worker",
  ]) {
    const parsed = validateSummary(response(text), input);
    assert.equal(parsed.tasks[0]?.text, text);
    assert.deepEqual(validateSummary(parsed, input), parsed);
  }
});

test("actual invented schedule text and deadline fields remain rejected", () => {
  for (const text of [
    "Review the migration by Friday",
    "Review the migration before next week",
    "Review the migration due Monday",
    "Review the migration by the end of this week",
    "Review the migration at noon",
    "Review the migration tomorrow",
    "Review the migration tonight",
    "Review the migration today",
    "Review the migration on 2030-03-13",
    "Review the migration at 14:30",
    "Review the migration within 2 days",
  ]) assert.throws(() => validateSummary(response(text), input), /deadlines/);
  const withDeadline = response("Review the migration plan");
  assert.throws(() => validateSummary({ ...withDeadline,
    tasks: [{ ...withDeadline.tasks[0], deadline: "2030-03-13" }],
  }, input), /fields/);
});
