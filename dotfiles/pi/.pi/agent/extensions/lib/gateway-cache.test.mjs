import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { stream } from "@earendil-works/pi-ai/api/openai-completions";
import { UsageHistory } from "./usage-history.ts";

const model = {
	id: "claude-haiku-5-5", name: "fixture", provider: "tokensbd", api: "openai-completions",
	baseUrl: "https://fixture.invalid/v1", reasoning: false, input: ["text"],
	contextWindow: 1000000, maxTokens: 128000,
	cost: {input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125},
};
for (const [name, extra, expected] of [
	["missing", {}, 0],
	["explicit zero", {prompt_tokens_details: {cached_tokens: 0}}, 0],
	["OpenAI", {prompt_tokens_details: {cached_tokens: 30, cache_write_tokens: 10}}, 30],
	["DeepSeek", {prompt_cache_hit_tokens: 30}, 30],
	["top-level", {cached_tokens: 30}, 30],
	["Anthropic-only", {cache_read_input_tokens: 30}, 0],
]) {
	test(`gateway cache accounting: ${name}`, async () => {
		const usage = {prompt_tokens: 100, completion_tokens: 2, ...extra};
		const chunks = [
			{id: "fixture", choices: [{index: 0, delta: {role: "assistant", content: "ok"}, finish_reason: null}]},
			{id: "fixture", choices: [{index: 0, delta: {}, finish_reason: "stop"}]},
			{id: "fixture", choices: [], usage},
		];
		const response = await stream(model, {messages: [{role: "user", content: "fixture", timestamp: 1}]}, {
			apiKey: "synthetic-fixture",
			fetch: async () => new Response(chunks.map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("") + "data: [DONE]\n\n", {headers: {"content-type": "text/event-stream"}}),
		}).result();
		assert.equal(response.stopReason, "stop", response.errorMessage);
		assert.equal(response.usage.cacheRead, expected);
		const db = new DatabaseSync(":memory:");
		try {
			new UsageHistory(db).recordRequest({sessionId: "fixture", cwd: "/fixture", source: "fixture", thinking: "low"}, response);
			assert.equal(db.prepare("SELECT cache_read FROM requests").get().cache_read, expected);
		} finally { db.close(); }
	});
}
