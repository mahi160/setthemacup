import assert from "node:assert/strict";
import { test } from "node:test";
import { stableId } from "./identity.ts";
import { recommendationContext, validateRecommendation } from "./recommendation.ts";
import { MAX_INPUT_BYTES, selectTaskContext } from "./summarizer.ts";
import type { PlanningState } from "./tasks.ts";

test("AI context selection is deterministic per project, focus-first and byte-bounded without changing backlog", () => {
  const project = stableId("project");
  const other = stableId("other");
  const tasks = Array.from({ length: 100 }, (_, i) => ({ id: stableId("task", String(i)), projectId: i < 80 ? project : other, text: "界".repeat(800) }));
  const focus = tasks[79].id;
  const first = selectTaskContext(tasks, project, [focus]);
  const second = selectTaskContext([...tasks].reverse(), project, [focus]);
  assert.deepEqual(first, second);
  assert.equal(first.tasks[0].id, focus);
  assert.equal(first.omitted + first.tasks.length, 80);
  assert.ok(Buffer.byteLength(JSON.stringify(first.tasks)) <= 16 * 1024);
  assert.ok(first.tasks.every((task) => task.projectId === project));
  assert.equal(tasks[0].text.length, 800);
  const planning: PlanningState = { date: "2030-03-12", tasks: tasks.map((task) => ({ ...task, checked: false, body: `- [ ] ${task.text}\n  ${"界".repeat(800)}\n`, deadline: null })), proposals: [], completions: [], focus: [], pending: [] };
  const context = recommendationContext(planning, []);
  assert.ok(Buffer.byteLength(JSON.stringify(context.input)) <= MAX_INPUT_BYTES);
  assert.ok(context.omitted > 0);
  assert.ok(context.excerpted > 0);
  assert.equal(planning.tasks.length, 100);
  planning.focus = [{ id: stableId("focus"), projectId: project, taskId: focus, checked: true, body: "- [x] Selected focus\n" }];
  assert.deepEqual(recommendationContext(planning, []).input.tasks.map((task) => task.id), [focus]);
  planning.tasks = planning.tasks.filter((task) => task.id !== focus);
  const missing = recommendationContext(planning, []).input;
  assert.deepEqual(missing.focusIds, [focus]);
  assert.deepEqual(missing.tasks, []);
});

test("next action validation rejects fabricated deadlines, urgency, time slots and unknown IDs", () => {
  const id = stableId("task");
  const input = { date: "2030-03-12", focusIds: [id], tasks: [{ id, projectId: stableId("project"), text: "Inspect migration", deadline: "2030-03-14", notes: "" }], evidence: [] };
  const action = { kind: "action", text: "Inspect the migration assertion", reason: "This is the selected focus", taskIds: [id], evidence: [] };
  assert.equal(validateRecommendation(action, input).kind, "action");
  for (const text of ["Finish by 2030-03-13", "This is urgent", "Start at 10:30", "Do this tomorrow"]) assert.throws(() => validateRecommendation({ ...action, text }, input));
  assert.throws(() => validateRecommendation({ ...action, evidence: [stableId("unknown")] }, input));
  assert.throws(() => validateRecommendation({ ...action, taskIds: [] }, input));
  assert.equal(validateRecommendation({ ...action, kind: "question", text: "Which assertion is currently blocked?", taskIds: [] }, input).kind, "question");
});
