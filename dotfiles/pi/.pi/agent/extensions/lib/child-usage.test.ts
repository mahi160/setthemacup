import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { runChildPi } from "./child-pi.ts";

for (const explicit of [false, true]) {
	test(`child usage attribution ${explicit ? "overrides" : "inherits"} its source and parent session`, { timeout: 20_000 }, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "child-usage-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const names = ["PATH", "PI_USAGE_SOURCE", "PI_USAGE_PARENT_SESSION"];
		const saved = names.map((name) => [name, process.env[name]] as const);
		t.after(() => {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});
		process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ""}`;
		process.env.PI_USAGE_SOURCE = "spawn:review";
		process.env.PI_USAGE_PARENT_SESSION = "outer-session";
		await writeFile(join(dir, "pi"), `#!/usr/bin/env node
const readline = require('node:readline');
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const event = JSON.parse(line);
  if (event.type === 'prompt') send({ type: 'agent_settled' });
  if (event.type === 'get_last_assistant_text') send({
    type: 'response', command: 'get_last_assistant_text', success: true,
    data: { text: JSON.stringify({ source: process.env.PI_USAGE_SOURCE, parent: process.env.PI_USAGE_PARENT_SESSION }) }
  });
});
`, { mode: 0o700 });
		const result = await runChildPi({
			task: "inspect", cwd: dir, model: "anthropic/fixture", thinking: "low",
			models: { cheap: "anthropic/fixture", balanced: "anthropic/fixture", strongest: "anthropic/fixture" },
			...(explicit ? { source: "orca:scout", parentSessionId: "direct-session" } : {}),
			onLog: () => {}, onTool: () => {}, onText: () => {}, onAsk: async () => ({ cancelled: true }),
		});
		assert.equal(result.error, undefined);
		assert.deepEqual(JSON.parse(result.text), explicit
			? { source: "orca:scout", parent: "direct-session" }
			: { source: "spawn:review", parent: "outer-session" });
	});
}
