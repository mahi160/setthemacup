import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { findImagePaths } from "./paths.ts";

const dir = mkdtempSync(join(tmpdir(), "thumbs-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const plain = join(dir, "a.png");
// macOS screenshot style: spaces and U+202F before AM/PM
const spaced = join(dir, "Shot at 1.02\u202fPM.JPG");
for (const path of [plain, spaced]) writeFileSync(path, "");

const find = (text: string) => findImagePaths(text, dir);

test("finds pasted, @-picked, quoted and dropped paths", () => {
  assert.deepEqual(find(`look at ${plain}, please`), [plain]);
  assert.deepEqual(find("@a.png"), [plain]);
  assert.deepEqual(find(`@"${spaced}"`), [spaced]);
  assert.deepEqual(find(spaced.replaceAll(" ", "\\ ")), [spaced]);
  assert.deepEqual(find(`it's ${spaced}`), [spaced]);
});

test("keeps text order and drops repeats and missing files", () => {
  assert.deepEqual(find(`${spaced}\n@a.png ${plain} @missing.png notes.txt`), [spaced, plain]);
});
