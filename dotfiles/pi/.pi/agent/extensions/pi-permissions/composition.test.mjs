import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "permissions-ui-"));
const saved = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
const {default: permissions} = await import("./index.ts");
after(() => {
	if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved;
	rmSync(dir, {recursive: true, force: true});
});
function fixture(choices = [], {auto = false, hasUI = true} = {}) {
	const handlers = new Map(), shortcuts = new Map(), prompts = [];
	permissions({
		on: (name, handler) => handlers.set(name, handler),
		registerShortcut: (name, shortcut) => shortcuts.set(name, shortcut),
	});
	const ctx = {cwd: dir, hasUI, ui: {
		setStatus: () => {}, notify: () => {},
		select: async (prompt, options) => {
			assert.ok(hasUI, "headless must not prompt");
			prompts.push(prompt);
			const choice = choices.shift();
			return choice === "session" ? options[1] : choice ?? "Yes";
		},
	}};
	handlers.get("session_start")({}, ctx);
	if (auto) shortcuts.get("alt+a").handler(ctx);
	return {
		prompts,
		run: command => handlers.get("tool_call")({toolName: "bash", input: {command}}, ctx),
	};
}
const combined = "cat .env; rm /outside/first; touch /outside/second";

test("every recognized restriction is checked and any denial blocks the entire command", async () => {
	for (let denied = 0; denied < 4; denied++) {
		const choices = Array(denied).fill("Yes").concat("No");
		const f = fixture(choices);
		assert.equal((await f.run(combined)).block, true);
		assert.equal(f.prompts.length, denied + 1);
	}
	const allowed = fixture();
	assert.equal(await allowed.run(combined), undefined);
	assert.equal(allowed.prompts.length, 4);
	assert.ok(!readFileSync(join(dir, "permissions.log"), "utf8").includes("cat .env"));
});

test("secure paths and multiple destinations are all evaluated", async () => {
	const f = fixture();
	assert.equal(await f.run("cat .env .npmrc; touch /outside/one /outside/two"), undefined);
	assert.equal(f.prompts.length, 4);
});

test("session approvals never waive destructive confirmation", async () => {
	const f = fixture(["session", "Yes", "session", "session", "No"]);
	assert.equal(await f.run(combined), undefined);
	assert.equal((await f.run(combined)).block, true);
	assert.equal(f.prompts.length, 5);
});

test("auto mode still asks for secure bash access and external shell writes", async () => {
	const f = fixture([], {auto: true});
	assert.equal(await f.run(combined), undefined);
	assert.equal(f.prompts.length, 3);
});

test("headless commands requiring approval are blocked", async () => {
	const f = fixture([], {hasUI: false});
	assert.equal((await f.run(combined)).block, true);
	assert.equal(f.prompts.length, 0);
});
