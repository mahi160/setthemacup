import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { runChildPi } from "./child-pi.ts";

test("minimal workers retain instructions and extensions while omitting MCP and skills", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "child-resources-"));
	t.after(() => rm(dir, {recursive: true, force: true}));
	const saved = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${saved ?? ""}`;
	t.after(() => { process.env.PATH = saved; });
	await writeFile(join(dir, "evidence.txt"), "local evidence");
	await writeFile(join(dir, "passing.js"), "const value = 1;");
	await writeFile(join(dir, "failing.js"), "const = ;");
	await writeFile(join(dir, "pi"), `#!/usr/bin/env node
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const fs = require('node:fs');
let status;
const check = require('node:child_process').spawnSync;
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
	const event = JSON.parse(line);
	if (event.type === 'prompt') {
		if (event.message !== 'read') status = check(process.execPath, ['--check', event.message + '.js']).status;
		send({type: 'agent_settled'});
	}
	if (event.type === 'get_last_assistant_text') send({type: 'response', command: event.type, success: true, data: {text: JSON.stringify({args: process.argv.slice(2), evidence: fs.readFileSync('evidence.txt', 'utf8'), status})}});
});
`, {mode: 0o700});
	for (const [skipMcpAndSkills, task, status] of [[true, "read", undefined], [true, "passing", 0], [true, "failing", 1], [false, "read", undefined]] as const) {
		const result = await runChildPi({
			task, cwd: dir, model: "fixture/model", thinking: "low", skipMcpAndSkills,
			tools: "read,grep,find,ls",
			models: {cheap: "fixture/model", balanced: "fixture/model", strongest: "fixture/model"},
			onLog: () => {}, onTool: () => {}, onText: () => {}, onAsk: async () => ({cancelled: true}),
		});
		assert.equal(result.error, undefined);
		const reply = JSON.parse(result.text);
		assert.equal(reply.evidence, "local evidence");
		assert.equal(reply.status, status);
		assert.equal(reply.args.includes("--no-mcp"), skipMcpAndSkills);
		assert.equal(reply.args.includes("--no-skills"), skipMcpAndSkills);
		assert.ok(!reply.args.includes("--no-extensions"));
		assert.ok(!reply.args.includes("--no-context-files"));
	}
});
