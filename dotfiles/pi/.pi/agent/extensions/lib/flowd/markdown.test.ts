import assert from "node:assert/strict";
import { test } from "node:test";
import { stableId } from "./identity.ts";
import { appendEntry, parseMarkdown, replaceResume } from "./markdown.ts";

test("preserves arbitrary notes, text edits and checked tasks byte-for-byte on replay", () => {
  const id = stableId("task", "one");
  const original = appendEntry("# Project\r\n\r\nMy notes.\r\n", "task", id, "- [ ] Original\n  Detail");
  const edited = original.replace("- [ ] Original", "- [X] User wording; due: 2030-03-12") + "\n## Handwritten\nKeep this.\n";
  const document = parseMarkdown(edited);
  assert.equal(document.text, edited);
  assert.deepEqual(document.entries[0].checkbox, { checked: true, text: "User wording; due: 2030-03-12" });
  assert.equal(appendEntry(document.text, "task", id, "- [ ] Regenerated"), edited);
  const next = appendEntry(edited, "task", stableId("task", "two"), "- [ ] New confirmed task");
  assert.ok(next.startsWith(edited));
  assert.equal(parseMarkdown(next).entries[0].body, document.entries[0].body);
});

test("keeps timeline, proposal, completion and accepted task identities separate", () => {
  let text = appendEntry("", "timeline", stableId("timeline", "event"), "09:00 — Shipped a change.");
  for (const type of ["proposal", "completion", "task"] as const) {
    text = appendEntry(text, type, stableId(type, "event"), "- [ ] Confirm this item");
  }
  assert.deepEqual(parseMarkdown(text).entries.map((entry) => entry.kind), ["timeline", "proposal", "completion", "task"]);
  assert.throws(() => appendEntry(text, "proposal", stableId("task", "event"), "- [ ] Wrong kind"));
});

test("replaces only an unchanged generated resume block and refuses edited/deleted blocks", () => {
  const id = stableId("resume", "project");
  const initial = replaceResume("My header\n", id, null, "Generated summary");
  const prior = parseMarkdown(initial).entries[0].body;
  const text = initial + "\nMy footer\n";
  const next = replaceResume(text, id, prior, "Next summary");
  assert.ok(next.startsWith("My header\n"));
  assert.ok(next.endsWith("\nMy footer\n"));
  assert.throws(() => replaceResume(text.replace("Generated summary", "My edited summary"), id, prior, "Overwrite"));
  assert.throws(() => replaceResume("My header\n", id, prior, "Overwrite"));
});

test("caps daily selected focus at three without automatic rollover", () => {
  let text = "# 2030-03-12\n";
  for (let i = 0; i < 3; i++) text = appendEntry(text, "focus", stableId("focus", String(i)), "- [ ] Selected task");
  assert.equal(parseMarkdown(text).entries.length, 3);
  assert.throws(() => appendEntry(text, "focus", stableId("focus", "four"), "- [ ] Fourth"));
  assert.equal(parseMarkdown("# 2030-03-13\n").entries.length, 0);
});

test("refuses malformed, nested, duplicated markers and invalid checkboxes instead of rewriting them", () => {
  const id = stableId("task");
  const text = appendEntry("", "task", id, "- [ ] Keep me");
  assert.throws(() => parseMarkdown(text + text));
  assert.throws(() => parseMarkdown(text.replace("<!-- /pi-flowd -->", "")));
  assert.throws(() => appendEntry("", "task", id, "Not a checkbox"));
  assert.throws(() => appendEntry("", "timeline", id, text));
  assert.throws(() => appendEntry("", "timeline", "../escape", "Body"));
});
