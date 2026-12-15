import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isSecurePath, resolvePath } from "./permissions-policy.ts";

test("private setup configuration stays sensitive through a link", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "private-paths-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const privateDir = join(dir, ".config/setthemacup");
	mkdirSync(privateDir, { recursive: true });
	symlinkSync(privateDir, join(dir, "linked"));
	for (const path of ["private.env", "work-mcp.json", "vpn-gateways", "local.zsh"]) {
		assert.equal(isSecurePath(resolvePath(join("linked", path), dir)), true, path);
	}
	assert.equal(isSecurePath(join(dir, "private.env")), true);
	assert.equal(isSecurePath(join(dir, "private.env.example")), false);
});

test("Pi private storage is protected without treating extensions as secrets", () => {
	const root = "/synthetic/dotfiles/pi/.pi/agent";
	for (const path of [
		"sessions/project/session.jsonl", "usage-history/history.db", "usage-backups/history.db",
		"pi-stats.db", "pi-stats.db-wal", "pi-stats.db-shm", "stats.db", "auth.json",
		"mcp-auth.json", "secrets/service.json",
	]) assert.equal(isSecurePath(join(root, path)), true, path);
	for (const path of ["extensions/lib/child-pi.ts", "settings.json", "models.json"]) {
		assert.equal(isSecurePath(join(root, path)), false, path);
	}
});
