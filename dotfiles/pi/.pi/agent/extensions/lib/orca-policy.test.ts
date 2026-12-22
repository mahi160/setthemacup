import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CHILD_MODELS_ENV, type ChildModels } from "./child-models.ts";
import { defaultOrcaProvider, isLimitError, latestOrcaModels, nextOrcaProvider, ORCA_MAIN_MODELS, type OrcaRole, orcaVariant, POLICIES, resolveOrcaModel, SWITCH_PROVIDERS } from "./orca-policy.ts";
import { MAX_AGE_MS } from "./subscription-usage.mts";

type Ctx = Parameters<typeof resolveOrcaModel>[0];

function model(provider: string, id: string): Model<Api> {
	return {
		id, name: id, provider, api: "openai-completions", baseUrl: "https://example.invalid",
		reasoning: true, input: ["text"], contextWindow: 1000, maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

const catalog = [
	model("anthropic", "claude-haiku-5-5"),
	model("anthropic", "claude-sonnet-5-6"),
	model("anthropic", "claude-opus-5-6"),
	model("openai-codex", "gpt-6-luna"),
	model("openai-codex", "gpt-6.1-sol"),
	model("openai-codex", "gpt-6.1-terra"),
	model("openai-codex", "gpt-6.2-sol"),
	model("tokensbd", "meta/muse-ember-1.1"),
	model("tokensbd", "claude-haiku-5-5"),
	model("tokensbd", "openai/gpt-6-luna"),
	model("tokensbd", "deepseek-ai/deepseek-v4.1-flash-1017"),
];

function context(provider: string, available = catalog, authed = available): Ctx {
	return {
		model: model(provider, "parent"),
		modelRegistry: {
			find: (p, id) => available.find((m) => m.provider === p && m.id === id),
			getAvailable: () => authed,
			hasConfiguredAuth: (m) => authed.includes(m),
		},
		sessionManager: { getSessionId: () => "orca-policy-test" },
		hasUI: false,
		ui: { select: async () => { throw new Error("Unexpected provider picker"); } },
	};
}

function isolateEnv(t: TestContext) {
	const saved = process.env[CHILD_MODELS_ENV];
	delete process.env[CHILD_MODELS_ENV];
	t.after(() => {
		if (saved === undefined) delete process.env[CHILD_MODELS_ENV];
		else process.env[CHILD_MODELS_ENV] = saved;
	});
}

const expectations: Record<string, Record<OrcaRole, [string, string]>> = {
	anthropic: {
		scout: ["claude-haiku-5-5", "medium"],
		tester: ["claude-haiku-5-5", "medium"],
		coder: ["claude-sonnet-5-6", "medium"],
		reviewer: ["claude-opus-5-6", "medium"],
	},
	"openai-codex": {
		scout: ["gpt-6-luna", "low"],
		tester: ["gpt-6-luna", "low"],
		coder: ["gpt-6.1-terra", "medium"],
		reviewer: ["gpt-6.2-sol", "high"],
	},
	tokensbd: {
		scout: ["claude-haiku-5-5", "low"],
		tester: ["claude-haiku-5-5", "low"],
		coder: ["openai/gpt-6-luna", "low"],
		reviewer: ["openai/gpt-6-luna", "low"],
	},
};

for (const provider of ["anthropic", "openai-codex", "tokensbd"]) {
	for (const role of ["scout", "tester", "coder", "reviewer"] as const) {
		test(`${provider} ${role} uses its own model and effort policy`, async (t) => {
			isolateEnv(t);
			const resolved = await resolveOrcaModel(context(provider), role);
			assert.equal(resolved.model.provider, provider);
			assert.deepEqual([resolved.model.id, resolved.thinking], expectations[provider][role]);
		});
	}

	test(`${provider} missing coder model fails instead of using another model or subscription`, async (t) => {
		isolateEnv(t);
		const available = catalog.filter((m) => m.id !== expectations[provider].coder[0]);
		await assert.rejects(resolveOrcaModel(context(provider, available), "coder"), /not available/);
	});

	test(`${provider} missing authentication fails instead of switching subscription`, async (t) => {
		isolateEnv(t);
		const authed = catalog.filter((m) => m.provider !== provider);
		await assert.rejects(resolveOrcaModel(context(provider, catalog, authed), "coder"), /no configured authentication/);
	});

	test(`${provider} rejects inherited routing to another subscription`, async (t) => {
		isolateEnv(t);
		const other = provider === "anthropic" ? "openai-codex/gpt-6.2-sol" : "anthropic/claude-sonnet-5-6";
		const inherited: ChildModels = { cheap: other, balanced: other, strongest: other };
		process.env[CHILD_MODELS_ENV] = JSON.stringify(inherited);
		await assert.rejects(resolveOrcaModel(context(provider), "coder"), /worker must stay on/);
	});
}

test("Tokens.bd uses Haiku for economical workers and Luna for coding", async (t) => {
	isolateEnv(t);
	for (const [role, id, effort] of [
		["scout", "claude-haiku-5-5", "low"],
		["tester", "claude-haiku-5-5", "low"],
		["coder", "openai/gpt-6-luna", "low"],
		["reviewer", "openai/gpt-6-luna", "low"],
	] as const) {
		const resolved = await resolveOrcaModel(context("tokensbd"), role);
		assert.equal(resolved.model.id, id);
		assert.equal(resolved.thinking, effort);
	}
});

test("switching the parent provider switches Orca policy without changing session", async (t) => {
	isolateEnv(t);
	const ctx = context("anthropic");
	assert.equal((await resolveOrcaModel(ctx, "coder")).model.id, "claude-sonnet-5-6");
	ctx.model = model("openai-codex", "parent");
	assert.equal((await resolveOrcaModel(ctx, "coder")).model.id, "gpt-6.1-terra");
	ctx.model = model("anthropic", "parent");
	assert.equal((await resolveOrcaModel(ctx, "coder")).model.id, "claude-sonnet-5-6");
});

test("switch offers stay between the subscriptions and never reach pay-per-use tokens.bd", () => {
	assert.deepEqual(SWITCH_PROVIDERS.get("anthropic"), ["openai-codex"]);
	assert.deepEqual(SWITCH_PROVIDERS.get("openai-codex"), ["anthropic"]);
	assert.equal(SWITCH_PROVIDERS.get("tokensbd"), undefined);
});

test("limit errors are recognised; other failures are not", () => {
	for (const message of ["You've hit your usage limit", "429 Too Many Requests", "rate_limit_error", "Weekly limit reached", "insufficient_quota"]) {
		assert.ok(isLimitError(message), message);
	}
	for (const message of ["Request aborted", "500 Internal Server Error", "invalid x-api-key", "context length exceeded 4290 tokens"]) {
		assert.ok(!isLimitError(message), message);
	}
});

test("other providers retain explicit session model selection and balanced coder policy", async (t) => {
	isolateEnv(t);
	const custom = model("custom", "chosen");
	const ctx = context("custom", [custom]);
	ctx.hasUI = true;
	ctx.ui.select = async (_title, options) => options[0];
	const resolved = await resolveOrcaModel(ctx, "coder");
	assert.equal(resolved.model, custom);
	assert.equal(resolved.thinking, "medium");
});

test("orca main models stay on their subscription and Ctrl+L cycles enabled ones", () => {
	for (const [provider, main] of ORCA_MAIN_MODELS) assert.equal(main.provider, provider);
	assert.equal(nextOrcaProvider(undefined), "openai-codex");
	assert.equal(nextOrcaProvider("openai-codex"), "anthropic");
	assert.equal(nextOrcaProvider("anthropic"), "tokensbd");
	assert.equal(nextOrcaProvider("tokensbd"), "openai-codex");
	assert.equal(nextOrcaProvider("other"), "openai-codex");
	const loggedOut = (provider: string) => provider !== "tokensbd";
	assert.equal(nextOrcaProvider("anthropic", loggedOut), "openai-codex");
	assert.equal(nextOrcaProvider("openai-codex", (provider) => provider === "openai-codex"), "anthropic");
});

test("every enabled orca provider has an explicit worker policy", () => {
	for (const [provider, main] of ORCA_MAIN_MODELS) {
		if (main.disabled) continue;
		assert.ok(POLICIES.has(provider), `${provider} has no worker policy`);
	}
});

test("new orca sessions prefer the startup provider unless only it is out of quota", () => {
	const now = 1_800_000_000_000;
	const used = (label: "5h" | "7d", fetchedAt = now) => ({ fetchedAt, windows: [{ label, remaining: 0 }] });
	const open = { fetchedAt: now, windows: [{ label: "5h" as const, remaining: 50 }, { label: "7d" as const, remaining: 50 }] };
	for (const [primary, alternate] of [["anthropic", "openai-codex"], ["openai-codex", "anthropic"]] as const) {
		const only = (provider: string) => provider === alternate;
		assert.equal(defaultOrcaProvider(primary, {}, now, only), primary);
		assert.equal(defaultOrcaProvider(primary, { [primary]: open, [alternate]: open }, now, only), primary);
		assert.equal(defaultOrcaProvider(primary, { [primary]: used("5h"), [alternate]: open }, now, only), alternate);
		assert.equal(defaultOrcaProvider(primary, { [primary]: used("7d") }, now, only), alternate);
		assert.equal(defaultOrcaProvider(primary, { [primary]: used("7d"), [alternate]: used("5h") }, now, only), primary);
		assert.equal(defaultOrcaProvider(primary, { [primary]: used("7d", now - MAX_AGE_MS) }, now, only), primary);
	}
});

const ids = {
	anthropic: "claude-fable-5 claude-fable-5-1 claude-fable-5-2 claude-haiku-4-5 claude-haiku-4-5-20251001 claude-haiku-5-5 claude-opus-4-5 claude-opus-4-5-20251101 claude-opus-4-6 claude-opus-4-7 claude-opus-4-8 claude-opus-5 claude-opus-5-5 claude-sonnet-4-5 claude-sonnet-4-5-20250929 claude-sonnet-4-6 claude-sonnet-5 claude-sonnet-5-5",
	"openai-codex": "gpt-5.6-luna gpt-5.6-sol gpt-5.6-terra gpt-6-astra gpt-6-luna gpt-6-sol gpt-6.1-sol gpt-6.1-terra",
	openai: "gpt-9-sol",
};
const registry = Object.entries(ids).flatMap(([provider, list]) => list.split(" ").map((id) => ({ provider, id })));
const latest = (query: string) => latestOrcaModels(registry, query).map((m) => m.id);

test("latestOrcaModels picks the newest version of a family", () => {
	assert.deepEqual(latest("opus"), ["claude-opus-5-5"]);
	assert.deepEqual(latest("fable"), ["claude-fable-5-2"]);
	assert.deepEqual(latest("sonnet"), ["claude-sonnet-5-5"]);
	assert.deepEqual(latest("opus 4"), ["claude-opus-4-8"]);
	assert.deepEqual(latest("gpt"), ["gpt-6.1-sol", "gpt-6.1-terra"]);
	assert.deepEqual(latest("sol"), ["gpt-6.1-sol"]);
	assert.deepEqual(latest("luna"), ["gpt-6-luna"]);
	assert.deepEqual(latest("claude-opus-4-6"), ["claude-opus-4-6"]);
	assert.deepEqual(latest("haiku-4"), ["claude-haiku-4-5"]);
	assert.deepEqual(latest("nope"), []);
});

test("latestOrcaModels ignores providers orca does not use", () => {
	assert.ok(latestOrcaModels(registry, "gpt").every((m) => m.provider === "openai-codex"));
});

test("orcaVariant drops version tokens", () => {
	assert.equal(orcaVariant("gpt-6.1-sol"), "gpt-sol");
	assert.equal(orcaVariant("claude-opus-5-5"), "claude-opus");
	assert.equal(orcaVariant("claude-fable-5"), "claude-fable");
});

test("startup keeps the current provider if the alternate is logged out", () => {
	const now = 1_800_000_000_000;
	const used = { fetchedAt: now, windows: [{ label: "5h" as const, remaining: 0 }] };
	assert.equal(defaultOrcaProvider("anthropic", { anthropic: used }, now, () => false), "anthropic");
});
