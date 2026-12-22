import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import spawnExtension from "./index.ts";

const output = Array.from({ length: 30 }, (_, i) => `Output row ${i + 1}.`).join("\n");

test("clicking the fast command preview opens output that can scroll back to the first line", { timeout: 5000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "spawn-output-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${savedPath}`;
	t.after(() => { process.env.PATH = savedPath; });
	await writeFile(join(dir, "pi"), `#!/usr/bin/env node
const send = event => process.stdout.write(JSON.stringify(event) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const event = JSON.parse(line);
  if (event.type === 'prompt') {
    send({ type: 'agent_start' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ${JSON.stringify(output)} } });
    send({ type: 'agent_settled' });
  }
  if (event.type === 'get_last_assistant_text') send({
    type: 'response', command: event.type, success: true, data: { text: ${JSON.stringify(output)} }
  });
});
`, { mode: 0o700 });

	const commands = new Map();
	const theme = { fg: (_, text) => text, bg: (_, text) => text };
	const tui = { terminal: { rows: 12 }, requestRender() {} };
	let preview, viewer, beforeFinish, result;
	spawnExtension({
		registerCommand: (name, command) => commands.set(name, command),
		registerShortcut() {}, registerEntryRenderer() {}, registerMessageRenderer() {},
		sendMessage: (message) => { result = message; },
	});
	await commands.get("review").handler("", {
		hasUI: true, cwd: dir, model: { provider: "anthropic" },
		modelRegistry: { find: (provider, id) => ({ provider, id }), hasConfiguredAuth: () => true },
		sessionManager: { getSessionId: () => "fixture" },
		ui: {
			setWidget(_key, factory) {
				if (factory) {
					preview = factory(tui, theme);
					preview.handleMouse?.({ type: "click", button: "left" });
				} else beforeFinish = preview.render(70).join("\n");
			},
			async custom(factory) {
				return new Promise((resolve) => { viewer = factory(tui, theme, {}, resolve); });
			},
			notify: assert.fail,
		},
	});
	assert.match(beforeFinish, /Output row 30\./);
	assert.doesNotMatch(beforeFinish, /Output row 1\./);
	assert.ok(viewer, "click should open the scrollable output");
	const render = () => viewer.render(70);
	assert.ok(render().length < tui.terminal.rows);
	assert.match(render().join("\n"), /Output row 30\./);
	viewer.handleMouse({ type: "wheel", wheelDelta: -3 });
	assert.doesNotMatch(render().join("\n"), /Output row 30\./);
	viewer.handleInput("\x1b[H"); // Home
	assert.match(render().join("\n"), /Output row 1\./);
	viewer.handleInput("\x1b"); // Escape
	assert.equal(result.details.output, output);
});
