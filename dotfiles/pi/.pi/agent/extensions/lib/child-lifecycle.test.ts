import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { runChildPi } from "./child-pi.ts";

for (const scenario of ["recovered", "terminal", "aborted", "exit", "handled", "rejected", "queued"]) {
	test(`child lifecycle: ${scenario}`, { timeout: 10_000 }, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "child-lifecycle-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const path = process.env.PATH;
		process.env.PATH = `${dir}${delimiter}${path ?? ""}`;
		t.after(() => { process.env.PATH = path; });
		await writeFile(join(dir, "pi"), `#!/usr/bin/env node
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const usage = {input: 2, output: 1, cacheRead: 3, cacheWrite: 4, totalTokens: 10,
 cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};
const message = stopReason => send({type: 'message_end', message: {role: 'assistant', stopReason, errorMessage: 'transient', usage}});
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
 const request = JSON.parse(line);
 if (request.type === 'get_last_assistant_text') return send({type: 'response', command: request.type, success: true, data: {text: 'final answer'}});
 if (request.type !== 'prompt') return;
 const scenario = ${JSON.stringify(scenario)};
 if (scenario === 'exit') return process.exit(7);
 if (scenario === 'handled') return send({type: 'response', command: 'prompt', success: true, data: {disposition: 'handled'}});
 if (scenario === 'rejected') return send({type: 'response', command: 'prompt', success: false, error: 'rejected'});
 send({type: 'response', command: 'prompt', success: true, data: {disposition: scenario === 'queued' ? 'queued' : 'started'}});
 message('error');
 if (scenario === 'recovered' || scenario === 'queued') message('stop');
 send({type: 'agent_settled', aborted: scenario === 'aborted'});
});
`, { mode: 0o700 });
		const result = await runChildPi({
			task: "inspect", cwd: dir, model: "fixture/model", thinking: "low",
			models: {cheap: "fixture/model", balanced: "fixture/model", strongest: "fixture/model"},
			onLog: () => {}, onTool: () => {}, onText: () => {}, onAsk: async () => ({cancelled: true}),
		});
		if (scenario === "recovered" || scenario === "queued") {
			assert.equal(result.error, undefined);
			assert.equal(result.text, "final answer");
			assert.equal(result.usage.totalTokens, 20);
		} else {
			assert.ok(result.error, scenario);
			assert.equal(result.text, "");
			if (scenario === "terminal") assert.equal(result.error, "transient");
			if (scenario === "exit") assert.match(result.error ?? "", /7/);
			if (scenario === "handled") assert.match(result.error ?? "", /handled/);
		}
	});
}
