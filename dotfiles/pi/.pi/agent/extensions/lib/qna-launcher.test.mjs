import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";

test("Q&A launcher requests Gemini Flash with Orca disabled", t => {
	const dir = mkdtempSync(join(tmpdir(), "qna-launcher-"));
	t.after(() => rmSync(dir, {recursive: true, force: true}));
	writeFileSync(join(dir, "pi"), "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n", {mode: 0o700});
	const launcher = resolve("bin/pi-qna");
	execFileSync("bash", ["-n", launcher]);
	const args = JSON.parse(execFileSync("bash", [launcher], {
		env: {...process.env, PATH: dir + delimiter + process.env.PATH}, encoding: "utf8",
	}));
	assert.deepEqual(args, ["--orca-off", "--model", "gemini-flash-latest"]);
});
