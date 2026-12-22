import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CHILD_MODELS_ENV, childModelEnv, resolveChildModel, type ChildModels } from "./child-models.ts";
import { runChildPi } from "./child-pi.ts";

type Ctx = Parameters<typeof resolveChildModel>[0];

const ENV_NAMES = [CHILD_MODELS_ENV, "PI_CHILD", "PI_CHILD_CHEAP_MODEL", "PI_CHILD_BALANCED_MODEL", "PI_CHILD_STRONGEST_MODEL"];
const PROVIDER_TITLE = "Child model provider (this session only)";

const ANTHROPIC: ChildModels = {
	cheap: "anthropic/claude-haiku-5-5",
	balanced: "anthropic/claude-sonnet-5-6",
	strongest: "anthropic/claude-opus-5-6",
};
const CODEX: ChildModels = {
	cheap: "openai-codex/gpt-6-luna",
	balanced: "openai-codex/gpt-6.1-terra",
	strongest: "openai-codex/gpt-6.2-sol",
};
const TOKENSBD: ChildModels = {
	cheap: "tokensbd/claude-haiku-5-5",
	balanced: "tokensbd/deepseek-ai/deepseek-v4.1-flash-1017",
	strongest: "tokensbd/openai/gpt-6-luna",
};
const ROUTER: ChildModels = {
	cheap: "openrouter/anthropic/claude-x",
	balanced: "openrouter/openai/gpt-y",
	strongest: "openrouter/meta/llama-z",
};

function model(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function modelOf(name: string): Model<Api> {
	const slash = name.indexOf("/");
	return model(name.slice(0, slash), name.slice(slash + 1));
}

function catalogOf(...mappings: ChildModels[]): Model<Api>[] {
	return mappings.flatMap((m) => [m.cheap, m.balanced, m.strongest]).map(modelOf);
}

/** Snapshot and clear the child routing env for one test; restore afterwards. */
function isolateEnv(t: TestContext): void {
	const saved = ENV_NAMES.map((name) => [name, process.env[name]] as const);
	t.after(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	for (const name of ENV_NAMES) delete process.env[name];
}

function session(id: string) {
	const state = { id };
	return { state, manager: { getSessionId: () => state.id } };
}

/** Scripted ui.select: answers in order; `undefined` cancels. Optional gate delays every answer. */
function picker(answers: (string | undefined)[], gate?: Promise<void>) {
	const calls: { title: string; options: string[] }[] = [];
	return {
		calls,
		select: async (title: string, options: string[]): Promise<string | undefined> => {
			const index = calls.length;
			calls.push({ title, options });
			await gate;
			if (index >= answers.length) throw new Error(`unexpected prompt: ${title}`);
			return answers[index];
		},
	};
}

interface CtxOptions {
	model?: Model<Api>;
	catalog: Model<Api>[];
	authed?: Model<Api>[]; // default: whole catalog
	manager?: Ctx["sessionManager"];
	select?: Ctx["ui"]["select"];
	hasUI?: boolean;
}

function makeCtx(options: CtxOptions) {
	const authed = options.authed ?? options.catalog;
	const finds: { provider: string; id: string }[] = [];
	const ctx: Ctx = {
		model: options.model,
		modelRegistry: {
			find: (provider, id) => {
				finds.push({ provider, id });
				return options.catalog.find((m) => m.provider === provider && m.id === id);
			},
			getAvailable: () => authed,
			hasConfiguredAuth: (m) => authed.some((a) => a.provider === m.provider && a.id === m.id),
		},
		sessionManager: options.manager ?? session("s1").manager,
		hasUI: options.hasUI ?? true,
		ui: {
			select:
				options.select ??
				(async (title) => {
					throw new Error(`unexpected prompt: ${title}`);
				}),
		},
	};
	return { ctx, finds };
}

for (const [label, mapping] of [["anthropic", ANTHROPIC], ["openai-codex", CODEX], ["tokensbd", TOKENSBD]] as const) {
	test(`${label} resolves exact cheap/balanced/strongest ids without prompting`, async (t) => {
		isolateEnv(t);
		const ui = picker([]);
		const { ctx, finds } = makeCtx({ model: modelOf(mapping.balanced), catalog: catalogOf(mapping), select: ui.select });
		for (const tier of ["cheap", "balanced", "strongest"] as const) {
			const resolved = await resolveChildModel(ctx, tier);
			assert.equal(`${resolved.model.provider}/${resolved.model.id}`, mapping[tier]);
			assert.deepEqual(resolved.models, mapping);
		}
		assert.equal(ui.calls.length, 0);
		assert.equal(finds.length, 3);
	});
}

test("switching the session provider changes the next resolution", async (t) => {
	isolateEnv(t);
	const { ctx } = makeCtx({ model: modelOf(ANTHROPIC.balanced), catalog: catalogOf(ANTHROPIC, CODEX) });
	assert.equal((await resolveChildModel(ctx, "cheap")).model.id, "claude-haiku-5-5");
	ctx.model = modelOf(CODEX.balanced);
	assert.equal((await resolveChildModel(ctx, "cheap")).model.id, "gpt-6-luna");
	ctx.model = modelOf(ANTHROPIC.balanced);
	assert.equal((await resolveChildModel(ctx, "strongest")).model.id, "claude-opus-5-6");
});

test("provider without a preset requires selection instead of guessing", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a"), model("openai", "gpt-b"), model("google", "gem-a")];
	for (const current of catalog) {
		const noUi = makeCtx({ model: current, catalog, hasUI: false });
		await assert.rejects(resolveChildModel(noUi.ctx, "cheap"), /need a session selection/);
		assert.equal(noUi.finds.length, 0);
	}
	const ui = picker(["openai", "openai/gpt-a", "openai/gpt-b", "openai/gpt-a"]);
	const { ctx } = makeCtx({ model: catalog[0], catalog, select: ui.select });
	const resolved = await resolveChildModel(ctx, "balanced");
	assert.equal(resolved.model.id, "gpt-b");
	assert.equal(ui.calls.length, 4);
});

test("selection asks provider then three tiers once and is reused across contexts of one session", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-b"), model("openai", "gpt-a"), model("google", "gem-a")];
	const { manager } = session("s1");
	const ui = picker(["openai", "openai/gpt-a", "openai/gpt-b", "openai/gpt-a"]);
	const first = makeCtx({ model: catalog[0], catalog, manager, select: ui.select });
	const cheap = await resolveChildModel(first.ctx, "cheap");
	assert.equal(cheap.model.id, "gpt-a");
	assert.deepEqual(ui.calls.map((c) => c.options), [
		["google", "openai"],
		["openai/gpt-a", "openai/gpt-b"],
		["openai/gpt-a", "openai/gpt-b"],
		["openai/gpt-a", "openai/gpt-b"],
	]);
	assert.equal(ui.calls[0]?.title, PROVIDER_TITLE);

	// A different context object (own ui that must not be used) over the same sessionManager.
	const second = makeCtx({ model: catalog[0], catalog, manager });
	assert.equal((await resolveChildModel(second.ctx, "balanced")).model.id, "gpt-b");
	assert.equal((await resolveChildModel(second.ctx, "strongest")).model.id, "gpt-a");
	assert.equal(ui.calls.length, 4);
});

test("concurrent resolutions share one picker", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a"), model("openai", "gpt-b")];
	const { manager } = session("s1");
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const ui = picker(["openai", "openai/gpt-a", "openai/gpt-b", "openai/gpt-a"], gate);
	const a = makeCtx({ model: catalog[0], catalog, manager, select: ui.select });
	const b = makeCtx({ model: catalog[0], catalog, manager, select: ui.select });
	const pending = Promise.all([
		resolveChildModel(a.ctx, "cheap"),
		resolveChildModel(b.ctx, "balanced"),
		resolveChildModel(a.ctx, "strongest"),
	]);
	release();
	const [cheap, balanced, strongest] = await pending;
	assert.deepEqual([cheap.model.id, balanced.model.id, strongest.model.id], ["gpt-a", "gpt-b", "gpt-a"]);
	assert.equal(ui.calls.length, 4);
});

test("the same model may be chosen for every tier", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a"), model("openai", "gpt-b")];
	const ui = picker(["openai", "openai/gpt-b", "openai/gpt-b", "openai/gpt-b"]);
	const { ctx } = makeCtx({ model: catalog[0], catalog, select: ui.select });
	for (const tier of ["cheap", "balanced", "strongest"] as const) {
		assert.equal((await resolveChildModel(ctx, tier)).model.id, "gpt-b");
	}
});

test("a new session id resets the choice", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a"), model("openai", "gpt-b")];
	const { state, manager } = session("s1");
	const ui = picker([
		"openai", "openai/gpt-a", "openai/gpt-a", "openai/gpt-a",
		"openai", "openai/gpt-b", "openai/gpt-b", "openai/gpt-b",
	]);
	const { ctx } = makeCtx({ model: catalog[0], catalog, manager, select: ui.select });
	assert.equal((await resolveChildModel(ctx, "cheap")).model.id, "gpt-a");
	state.id = "s2";
	assert.equal((await resolveChildModel(ctx, "cheap")).model.id, "gpt-b");
	assert.equal(ui.calls.length, 8);
});

test("distinct session managers do not share a choice", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a"), model("openai", "gpt-b")];
	const ui = picker([
		"openai", "openai/gpt-a", "openai/gpt-a", "openai/gpt-a",
		"openai", "openai/gpt-b", "openai/gpt-b", "openai/gpt-b",
	]);
	const one = makeCtx({ model: catalog[0], catalog, manager: session("same").manager, select: ui.select });
	const two = makeCtx({ model: catalog[0], catalog, manager: session("same").manager, select: ui.select });
	assert.equal((await resolveChildModel(one.ctx, "cheap")).model.id, "gpt-a");
	assert.equal((await resolveChildModel(two.ctx, "cheap")).model.id, "gpt-b");
	assert.equal(ui.calls.length, 8);
});

test("cancelling the selection caches nothing and a retry prompts again", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a"), model("openai", "gpt-b")];
	const ui = picker([
		undefined,
		"openai", "openai/gpt-a", undefined,
		"openai", "openai/gpt-a", "openai/gpt-b", "openai/gpt-a",
	]);
	const { ctx } = makeCtx({ model: catalog[0], catalog, select: ui.select });
	await assert.rejects(resolveChildModel(ctx, "cheap"), /selection cancelled/);
	assert.equal(ui.calls.length, 1);
	await assert.rejects(resolveChildModel(ctx, "cheap"), /selection cancelled/);
	assert.equal(ui.calls.length, 4);
	assert.equal((await resolveChildModel(ctx, "balanced")).model.id, "gpt-b");
	assert.equal(ui.calls.length, 8);
});

test("no UI or allowPrompt=false reject without prompting", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a")];
	const ui = picker([]);
	const noUi = makeCtx({ model: catalog[0], catalog, select: ui.select, hasUI: false });
	await assert.rejects(resolveChildModel(noUi.ctx, "cheap"), /need a session selection/);
	const noPrompt = makeCtx({ model: catalog[0], catalog, select: ui.select });
	await assert.rejects(resolveChildModel(noPrompt.ctx, "cheap", false), /need a session selection/);
	assert.equal(ui.calls.length, 0);
});

test("allowPrompt=false succeeds after a selection was made", async (t) => {
	isolateEnv(t);
	const catalog = [model("openai", "gpt-a"), model("openai", "gpt-b")];
	const { manager } = session("s1");
	const ui = picker(["openai", "openai/gpt-a", "openai/gpt-b", "openai/gpt-a"]);
	const first = makeCtx({ model: catalog[0], catalog, manager, select: ui.select });
	await resolveChildModel(first.ctx, "cheap");
	const later = makeCtx({ model: catalog[0], catalog, manager, hasUI: false });
	assert.equal((await resolveChildModel(later.ctx, "balanced", false)).model.id, "gpt-b");
	assert.equal(ui.calls.length, 4);
});

test("a model missing from the catalog rejects instead of falling back", async (t) => {
	isolateEnv(t);
	const partial = catalogOf(ANTHROPIC).filter((m) => m.id !== "claude-haiku-5-5");
	const preset = makeCtx({ model: modelOf(ANTHROPIC.balanced), catalog: partial });
	await assert.rejects(resolveChildModel(preset.ctx, "cheap"), /anthropic\/claude-haiku-5-5 is not available/);
	assert.equal((await resolveChildModel(preset.ctx, "balanced")).model.id, "claude-sonnet-5-6");
});

test("a model without configured auth rejects instead of falling back", async (t) => {
	isolateEnv(t);
	const catalog = catalogOf(ANTHROPIC);
	const authed = catalog.filter((m) => m.id !== "claude-opus-5-6");
	const { ctx } = makeCtx({ model: modelOf(ANTHROPIC.balanced), catalog, authed });
	await assert.rejects(resolveChildModel(ctx, "strongest"), /anthropic\/claude-opus-5-6 has no configured authentication/);
	assert.equal((await resolveChildModel(ctx, "cheap")).model.id, "claude-haiku-5-5");
});

test("model ids containing slashes split only at the provider", async (t) => {
	isolateEnv(t);
	const catalog = catalogOf(ROUTER);
	const ui = picker(["openrouter", ROUTER.cheap, ROUTER.balanced, ROUTER.strongest]);
	const { ctx, finds } = makeCtx({ model: catalog[0], catalog, select: ui.select });
	const resolved = await resolveChildModel(ctx, "balanced");
	assert.equal(resolved.model.provider, "openrouter");
	assert.equal(resolved.model.id, "openai/gpt-y");
	assert.deepEqual(finds, [{ provider: "openrouter", id: "openai/gpt-y" }]);
	assert.deepEqual(ui.calls[1]?.options, [ROUTER.cheap, ROUTER.balanced, ROUTER.strongest].sort());
});

test("childModelEnv round-trips custom mappings even with an Anthropic parent", async (t) => {
	isolateEnv(t);
	const env = childModelEnv(ROUTER);
	assert.deepEqual(JSON.parse(env[CHILD_MODELS_ENV] ?? ""), ROUTER);
	assert.equal(env.PI_CHILD_CHEAP_MODEL, ROUTER.cheap);
	assert.equal(env.PI_CHILD_BALANCED_MODEL, ROUTER.balanced);
	assert.equal(env.PI_CHILD_STRONGEST_MODEL, ROUTER.strongest);

	process.env[CHILD_MODELS_ENV] = env[CHILD_MODELS_ENV];
	const ui = picker([]);
	const catalog = catalogOf(ANTHROPIC, ROUTER);
	const parent = makeCtx({ model: modelOf(ANTHROPIC.balanced), catalog, select: ui.select });
	for (const tier of ["cheap", "balanced", "strongest"] as const) {
		const resolved = await resolveChildModel(parent.ctx, tier);
		assert.equal(`${resolved.model.provider}/${resolved.model.id}`, ROUTER[tier]);
		assert.deepEqual(resolved.models, ROUTER);
	}
	// A child may start without any session model.
	const bare = makeCtx({ catalog, select: ui.select });
	assert.equal((await resolveChildModel(bare.ctx, "cheap")).model.id, "anthropic/claude-x");
	assert.equal(ui.calls.length, 0);
});

const BAD_INHERITED: [string, string, RegExp | typeof SyntaxError][] = [
	["malformed JSON", "{not json", SyntaxError],
	["null", "null", /Invalid inherited child model routing/],
	["a string", '"anthropic/x"', /Invalid inherited child model routing/],
	["missing field", JSON.stringify({ cheap: "a/x", balanced: "a/y" }), /Invalid inherited child model routing/],
	["non-string field", JSON.stringify({ cheap: "a/x", balanced: "a/y", strongest: 3 }), /Invalid inherited child model routing/],
	["mixed providers", JSON.stringify({ cheap: "a/x", balanced: "b/y", strongest: "a/z" }), /same provider/],
	["name without provider", JSON.stringify({ cheap: "x", balanced: "x", strongest: "x" }), /Invalid child model: x/],
	["name without id", JSON.stringify({ cheap: "a/", balanced: "a/y", strongest: "a/z" }), /Invalid child model: a\//],
];

for (const [label, raw, expected] of BAD_INHERITED) {
	test(`inherited routing is rejected: ${label}`, async (t) => {
		isolateEnv(t);
		process.env[CHILD_MODELS_ENV] = raw;
		const catalog = catalogOf(ANTHROPIC);
		const { ctx, finds } = makeCtx({ model: modelOf(ANTHROPIC.balanced), catalog });
		await assert.rejects(resolveChildModel(ctx, "cheap"), expected);
		assert.equal(finds.length, 0);
	});
}

test("a child cancelled while waiting for model selection never launches", async (t) => {
	isolateEnv(t);
	const controller = new AbortController();
	controller.abort();
	const result = await runChildPi({
		task: "must not run",
		cwd: "/nonexistent-child-model-test",
		model: CODEX.cheap,
		models: CODEX,
		thinking: "low",
		signal: controller.signal,
		onLog: () => assert.fail("cancelled child logged progress"),
		onTool: () => assert.fail("cancelled child ran a tool"),
		onText: () => assert.fail("cancelled child produced text"),
		onAsk: async () => assert.fail("cancelled child asked a question"),
	});
	assert.equal(result.error, "killed by user");
	assert.equal(result.usage.totalTokens, 0);
});

test("runChildPi passes provider, model, and child env to the spawned pi", { timeout: 20_000 }, async (t) => {
	isolateEnv(t);
	const dir = await mkdtemp(join(tmpdir(), "child-pi-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const script = `#!/usr/bin/env node
let buffer = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let idx = buffer.indexOf("\\n");
	while (idx !== -1) {
		const line = buffer.slice(0, idx);
		buffer = buffer.slice(idx + 1);
		idx = buffer.indexOf("\\n");
		if (!line) continue;
		const msg = JSON.parse(line);
		if (msg.type === "prompt") send({ type: "agent_settled" });
		if (msg.type === "get_last_assistant_text") {
			const env = {};
			for (const key of Object.keys(process.env).sort()) if (key.startsWith("PI_CHILD")) env[key] = process.env[key];
			const text = JSON.stringify({ argv: process.argv.slice(2), env });
			send({ type: "response", command: "get_last_assistant_text", success: true, data: { text } });
		}
	}
});
process.stdin.on("end", () => process.exit(0));
`;
	await writeFile(join(dir, "pi"), script, { mode: 0o700 });
	const originalPath = process.env.PATH;
	t.after(() => {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
	});
	process.env.PATH = originalPath === undefined ? dir : `${dir}${delimiter}${originalPath}`;

	const result = await runChildPi({
		task: "inspect",
		cwd: dir,
		model: ROUTER.balanced,
		models: ROUTER,
		thinking: "high",
		tools: "read,grep",
		onLog: () => {},
		onTool: () => {},
		onText: () => {},
		onAsk: async () => ({ cancelled: true }),
	});

	assert.equal(result.error, undefined);
	assert.deepEqual(JSON.parse(result.text), {
		argv: ["--mode", "rpc", "--no-session", "--provider", "openrouter", "--model", `${ROUTER.balanced}:high`, "--tools", "read,grep"],
		env: {
			PI_CHILD: "1",
			PI_CHILD_BALANCED_MODEL: ROUTER.balanced,
			PI_CHILD_CHEAP_MODEL: ROUTER.cheap,
			[CHILD_MODELS_ENV]: JSON.stringify(ROUTER),
			PI_CHILD_STRONGEST_MODEL: ROUTER.strongest,
		},
	});
});
