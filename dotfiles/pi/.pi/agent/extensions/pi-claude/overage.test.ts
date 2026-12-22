import assert from "node:assert/strict";
import { test } from "node:test";
import { describeOverage, readOverage } from "./overage.ts";

// Captured from a live Claude subscription response with the 7-day limit used up.
const LIVE_OVERAGE = {
	"anthropic-ratelimit-unified-7d-status": "rejected",
	"anthropic-ratelimit-unified-overage-in-use": "true",
	"anthropic-ratelimit-unified-overage-status": "allowed",
	"anthropic-ratelimit-unified-overage-utilization": "0.53",
	"anthropic-ratelimit-unified-representative-claim": "seven_day",
	"anthropic-ratelimit-unified-status": "rejected",
};

test("detects a response billed to extra usage", () => {
	const info = readOverage(LIVE_OVERAGE);
	assert.deepEqual(info, { utilization: 0.53, claim: "seven_day" });
	assert.equal(
		describeOverage(info!),
		"Your Claude 7-day limit is used up, so requests are billed to extra usage (53% of extra usage used).",
	);
});

test("plan-covered responses are not overage", () => {
	assert.equal(readOverage({ "anthropic-ratelimit-unified-status": "allowed" }), undefined);
	assert.equal(readOverage({ ...LIVE_OVERAGE, "anthropic-ratelimit-unified-overage-in-use": "false" }), undefined);
	assert.equal(readOverage({}), undefined);
});

test("missing details still produce a readable message", () => {
	const info = readOverage({ "anthropic-ratelimit-unified-overage-in-use": "true" });
	assert.deepEqual(info, {});
	assert.equal(describeOverage(info!), "Your Claude plan limit is used up, so requests are billed to extra usage.");
});
