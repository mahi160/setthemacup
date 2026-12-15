import assert from "node:assert/strict";
import { test } from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

test("Pi creates and persists runtime identity beside preferences, preserving identity across starts", async () => {
	let global = JSON.stringify({theme: "current", packages: ["npm:fixture@1.0.0"]});
	const storage = {
		withLock(scope, fn) {
			const updated = fn(scope === "global" ? global : undefined);
			if (scope === "global" && updated !== undefined) global = updated;
		},
	};
	const first = SettingsManager.fromStorage(storage);
	const identity = first.getOrCreateDeviceId();
	first.setLastChangelogVersion("synthetic-version");
	first.setExtensionChangelogVersion("synthetic-package", "1.0.0");
	await first.flush();
	const second = SettingsManager.fromStorage(storage);
	assert.equal(second.getOrCreateDeviceId(), identity);
	assert.equal(second.getLastChangelogVersion(), "synthetic-version");
	assert.equal(second.getExtensionChangelogVersion("synthetic-package"), "1.0.0");
	assert.equal(second.getSettings().theme, "current");
	assert.deepEqual(second.getPackages(), ["npm:fixture@1.0.0"]);
	assert.equal(typeof JSON.parse(global).deviceId, "string");
});
