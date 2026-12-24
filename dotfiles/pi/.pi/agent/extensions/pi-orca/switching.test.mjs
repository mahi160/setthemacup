import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "orca-switch-"));
const saved = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = dir;
const { default: orca } = await import("./index.ts");
after(() => {
	if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});
const model = (provider, id) => ({ provider, id });
function fixture({ success = true, off = false, compaction = {modelOverrides: {}}, defaultProvider } = {}) {
	const handlers = new Map(), commands = new Map(), shortcuts = new Map();
	let active = ["delegate"], switches = 0;
	const notices = [];
	const catalog = [
		model("anthropic", "claude-sonnet-5-6"), model("openai-codex", "gpt-6.2-sol"),
		model("tokensbd", "openai/gpt-6-luna"),
		model("anthropic", "claude-haiku-5-5"), model("tokensbd", "claude-haiku-5-5"),
	];
	const ctx = {
		model: catalog[0], hasUI: true,
		modelRegistry: { find: (p, id) => catalog.find(m => m.provider === p && m.id === id), getAvailable: () => catalog },
		sessionManager: { getEntries: () => [{type: "message"}] },
		ui: { notify: (text) => notices.push(text), select: async () => undefined },
	};
	const listeners = new Map();
	const api = {
		events: { on: (name, fn) => listeners.set(name, fn), emit: (name, data) => listeners.get(name)?.(data) },
		on: (name, fn) => handlers.set(name, fn),
		registerFlag: () => {}, getFlag: () => off,
		registerTool: () => {},
		registerCommand: (name, command) => commands.set(name, command),
		registerShortcut: (name, shortcut) => shortcuts.set(name, shortcut),
		getActiveTools: () => active, setActiveTools: tools => {active = tools;},
		setModel: async m => {switches++; if (success) ctx.model = m; return success;},
		getSettings: () => ({compaction, defaultProvider}),
		sendUserMessage: () => {},
	};
	orca({...api, sendUserMessage: (text) => api.sendUserMessage(text)});
	return {api, ctx, handlers, commands, shortcuts, notices, catalog, switches: () => switches, active: () => active, allowSwitch: () => {success = true;}};
}

test("failed cycle does not advance the provider; a later successful attempt uses the same target", async () => {
	const f = fixture({success: false});
	await f.handlers.get("session_start")({}, f.ctx);
	await f.shortcuts.get("ctrl+l").handler(f.ctx);
	assert.equal(f.ctx.model.provider, "anthropic");
	assert.ok(!f.notices.some(s => s === "orca: Codex"));
	f.allowSwitch();
	await f.shortcuts.get("ctrl+l").handler(f.ctx);
	assert.equal(f.ctx.model.provider, "openai-codex");
	assert.equal(f.switches(), 2);
});

test("fresh startup pins the configured Codex subscription to GPT-6.2 Sol", async () => {
	const f = fixture({defaultProvider: "openai-codex"});
	f.ctx.sessionManager.getEntries = () => [];
	await f.handlers.get("session_start")({reason: "startup"}, f.ctx);
	assert.deepEqual(f.ctx.model, model("openai-codex", "gpt-6.2-sol"));
});

test("fresh startup falls back to Claude, then Codex, then tokens.bd", async () => {
	for (const [loggedIn, expected] of [
		[["anthropic", "openai-codex", "tokensbd"], "anthropic"],
		[["openai-codex", "tokensbd"], "openai-codex"],
		[["tokensbd"], "tokensbd"],
	]) {
		// The configured subscription is not logged in here unless it is listed.
		const f = fixture({defaultProvider: loggedIn.includes("anthropic") ? "anthropic" : "openai"});
		const available = f.catalog.filter(m => loggedIn.includes(m.provider));
		f.ctx.modelRegistry.getAvailable = () => available;
		f.ctx.model = f.catalog.find(m => m.provider === "tokensbd");
		f.ctx.sessionManager.getEntries = () => [];
		await f.handlers.get("session_start")({reason: "startup"}, f.ctx);
		assert.equal(f.ctx.model.provider, expected);
	}
});

test("/new retains the Orca provider across extension replacement", async () => {
	for (const provider of ["openai-codex", "tokensbd", "anthropic"]) {
		const previous = fixture();
		previous.ctx.model = previous.catalog.find(m => m.provider === provider);
		await previous.handlers.get("session_start")({reason: "resume"}, previous.ctx);
		await previous.handlers.get("session_shutdown")({reason: "new"}, previous.ctx);

		const next = fixture();
		next.ctx.sessionManager.getEntries = () => [];
		await next.handlers.get("session_start")({reason: "new"}, next.ctx);
		assert.equal(next.ctx.model.provider, provider);
		await next.handlers.get("model_select")({}, next.ctx);
		assert.equal(next.ctx.model.provider, provider);
	}
});

test("an unavailable model choice does not persist overrides or announce success", async () => {
	const f = fixture({success: false});
	await f.handlers.get("session_start")({}, f.ctx);
	await f.commands.get("orca-model").handler("gpt-6.2-sol", f.ctx);
	assert.equal(existsSync(join(dir, "orca.json")), false);
	assert.equal(f.ctx.model.provider, "anthropic");
	assert.ok(!f.notices.some(s => s.includes(" main → ")));
});

test("successful model choice selects and persists only the intended provider", async () => {
	const f = fixture();
	await f.handlers.get("session_start")({}, f.ctx);
	await f.commands.get("orca-model").handler("gpt-6.2-sol", f.ctx);
	assert.equal(f.ctx.model.provider, "openai-codex");
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "orca.json"), "utf8")), {});
});

test("ambiguous exact ids require selection; cancellation leaves the model unchanged", async () => {
	const f = fixture();
	await f.handlers.get("session_start")({}, f.ctx);
	let options;
	f.ctx.ui.select = async (_title, choices) => { options = choices; return undefined; };
	await f.commands.get("orca-model").handler("claude-haiku-5-5", f.ctx);
	assert.deepEqual(options, ["anthropic/claude-haiku-5-5", "tokensbd/claude-haiku-5-5"]);
	assert.equal(f.switches(), 0);
});

test("cycle skips subscriptions without an authenticated main model", async () => {
	const f = fixture();
	await f.handlers.get("session_start")({}, f.ctx);
	const at = f.catalog.findIndex(m => m.provider === "openai-codex" && m.id === "gpt-6.2-sol");
	const [target] = f.catalog.splice(at, 1);
	await f.shortcuts.get("ctrl+l").handler(f.ctx);
	assert.equal(f.ctx.model.provider, "tokensbd");
	f.catalog.push(target);
	await f.shortcuts.get("ctrl+l").handler(f.ctx);
	assert.equal(f.ctx.model.provider, "anthropic");
	await f.shortcuts.get("ctrl+l").handler(f.ctx);
	assert.equal(f.ctx.model.provider, "openai-codex");
});

test("a usage limit on Claude offers Codex and continues after confirmation", async () => {
	const f = fixture();
	const asked = [], sent = [];
	f.ctx.ui.confirm = async (title, body) => { asked.push(body); return true; };
	f.api.sendUserMessage = (text) => sent.push(text);
	await f.handlers.get("session_start")({}, f.ctx);
	await f.handlers.get("agent_end")({messages: [{role: "assistant", stopReason: "error", errorMessage: "You've hit your usage limit"}]}, f.ctx);
	await f.handlers.get("agent_settled")({aborted: false}, f.ctx);
	assert.equal(f.ctx.model.provider, "openai-codex");
	assert.match(asked[0], /Switch this session to Codex/);
	assert.deepEqual(sent, ["Continue where you left off."]);
});

test("persistence errors are reported without claiming a saved choice", async () => {
	const path = join(dir, "orca.json");
	rmSync(path, {force: true});
	mkdirSync(path);
	try {
		const f = fixture();
		await f.handlers.get("session_start")({}, f.ctx);
		await f.commands.get("orca-model").handler("gpt-6.2-sol", f.ctx);
		assert.equal(f.ctx.model.provider, "openai-codex");
		assert.ok(f.notices.some(s => s.includes("could not be saved")));
		assert.ok(!f.notices.some(s => s.includes(" main → ")));
	} finally { rmSync(path, {recursive: true}); }
});

test("explicit startup opt-out retains the requested model and disables pinning", async () => {
	const f = fixture({off: true});
	f.ctx.sessionManager.getEntries = () => [];
	f.ctx.model = model("google", "gemini-flash-latest");
	await f.handlers.get("session_start")({}, f.ctx);
	await f.handlers.get("model_select")({}, f.ctx);
	assert.equal(f.ctx.model.id, "gemini-flash-latest");
	assert.equal(f.switches(), 0);
	assert.ok(!f.active().includes("delegate"));
});

test("failed Orca activation restores the previous tool selection", async () => {
	const f = fixture({off: true, success: false});
	f.ctx.model = model("google", "gemini-flash-latest");
	await f.handlers.get("session_start")({}, f.ctx);
	await f.commands.get("orca").handler("", f.ctx);
	assert.ok(!f.active().includes("delegate"));
	assert.equal(f.ctx.model.provider, "google");
	assert.ok(!f.notices.some(s => s.startsWith("orca on:")));
});

test("compaction notices use exact provider keys, merged values and once-per-model delivery", async () => {
	const key = "anthropic/claude-sonnet-5-6";
	for (const [overrides, expected] of [
		[{[key]: {reserveTokens: 100}}, 0],
		[{"other/claude-sonnet-5-6": {reserveTokens: 100}}, 1],
	]) {
		const f = fixture({compaction: {reserveTokens: 123, keepRecentTokens: 456, modelOverrides: overrides}});
		await f.handlers.get("session_start")({}, f.ctx);
		await f.handlers.get("model_select")({}, f.ctx);
		const notices = f.notices.filter(s => s.includes("no exact model override"));
		assert.equal(notices.length, expected);
		if (expected) assert.match(notices[0], /reserve 123, keep recent 456/);
	}
});

test("a model picked from CellPi holds for the session and is not saved", async () => {
	const path = join(dir, "orca.json");
	rmSync(path, {recursive: true, force: true});
	const f = fixture();
	f.catalog.push(model("anthropic", "claude-opus-5-6"), model("google", "gemini"));
	await f.handlers.get("session_start")({}, f.ctx);
	const pick = async (provider, id) => {
		f.api.events.emit("cellpi:model", {ref: `${provider}/${id}`});
		f.ctx.model = model(provider, id);
		await f.handlers.get("model_select")({model: f.ctx.model}, f.ctx);
	};
	await pick("anthropic", "claude-opus-5-6");
	assert.equal(f.ctx.model.id, "claude-opus-5-6");
	// A later terminal selection goes back to the picked model, not the default.
	f.ctx.model = model("anthropic", "claude-haiku-5-5");
	await f.handlers.get("model_select")({model: f.ctx.model}, f.ctx);
	assert.equal(f.ctx.model.id, "claude-opus-5-6");
	// Only orca's own subscriptions are accepted.
	await pick("google", "gemini");
	assert.equal(f.ctx.model.id, "claude-opus-5-6");
	await f.commands.get("orca-model").handler("gpt-6.2-sol", f.ctx);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {});
});
