import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HEARTBEAT_MS = 5_000;

export default function (pi: ExtensionAPI) {
	if (process.platform !== "darwin") return;
	// Delegate tools are covered by their parent's turn. Standalone jobs and /spawn
	// commands can run without an active parent turn, so they report their own work.
	if (process.env.PI_CHILD === "1" && process.env.PI_USAGE_SOURCE?.startsWith("orca:")) return;

	const directory = join(homedir(), ".local/state/setthemacup/pi-activity");
	let run: { path: string; startedAt: number; heartbeat: NodeJS.Timeout } | undefined;

	// PiActivity.swift reads these records. Rename so it never sees partial JSON.
	function publish(path: string, startedAt: number, active: boolean) {
		const temp = `${path}.tmp`;
		try {
			writeFileSync(temp, JSON.stringify({ pid: process.pid, startedAt, updatedAt: Date.now(), active }), { mode: 0o600 });
			renameSync(temp, path);
		} catch {
			// Sleep management should never interrupt a Pi turn.
			try { rmSync(active ? temp : path, { force: true }); } catch { /* best effort */ }
		}
	}

	function start() {
		if (run) return;
		try { mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch { return; }
		const path = join(directory, `${randomUUID()}.json`);
		const startedAt = Date.now();
		publish(path, startedAt, true);
		const heartbeat = setInterval(() => publish(path, startedAt, true), HEARTBEAT_MS).unref();
		run = { path, startedAt, heartbeat };
	}

	function finish() {
		if (!run) return;
		clearInterval(run.heartbeat);
		publish(run.path, run.startedAt, false);
		run = undefined;
	}

	pi.on("agent_start", start);
	// agent_end also fires before retries, compaction and queued continuations.
	pi.on("agent_settled", finish);
	pi.on("session_shutdown", finish);
}
