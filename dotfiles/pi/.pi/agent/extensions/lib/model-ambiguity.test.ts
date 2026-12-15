import assert from "node:assert/strict";
import { test } from "node:test";
import { latestOrcaModels, nextOrcaProvider, ORCA_MAIN_MODELS } from "./orca-policy.ts";

test("exact ids retain provider ambiguity independent of registry order", () => {
	const models = ["anthropic", "tokensbd"].map(provider => ({provider, id: "claude-haiku-5-5"}));
	for (const pool of [models, [...models].reverse()]) {
		assert.deepEqual(latestOrcaModels(pool, "claude-haiku-5-5"), pool);
	}
	assert.deepEqual(latestOrcaModels(models.slice(0, 1), "claude-haiku-5-5"), models.slice(0, 1));
});

test("canonical provider defaults retain disabled-cycle behavior", () => {
	const main = ORCA_MAIN_MODELS.get("openai-codex");
	assert.ok(main);
	const disabled = main.disabled;
	try {
		main.disabled = true;
		assert.equal(nextOrcaProvider(undefined), "anthropic");
		assert.equal(nextOrcaProvider("tokensbd"), "anthropic");
		assert.ok(ORCA_MAIN_MODELS.has("openai-codex"));
	} finally {
		if (disabled === undefined) delete main.disabled;
		else main.disabled = disabled;
	}
});
