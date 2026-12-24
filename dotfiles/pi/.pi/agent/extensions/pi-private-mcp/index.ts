/**
 * Registers the work MCP servers from the private repo (~/.config/setthemacup/work-mcp.json,
 * same `mcpServers` shape as mcp.json) so the public, tracked mcp.json never holds work hosts.
 * A missing file is fine; a broken file or entry is reported once at session start.
 * An unreachable HTTP server is registered disabled and named in one line, because pi's own
 * failure warning dumps the whole error page. Enable it from /mcp once it is back.
 * Probes run in the background: pi waits for the factory on every start and /new, and a server
 * registered after load connects right away.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";

const FILE = join(homedir(), ".config", "setthemacup", "work-mcp.json");

// No answer, a server error, or an HTML error page (maintenance, VPN block). A healthy MCP
// endpoint may answer a bare GET with 401 or 405, so other statuses count as up.
async function isOffline(url: string): Promise<boolean> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
		await response.body?.cancel();
		const html = response.headers.get("content-type")?.includes("text/html") ?? false;
		return response.status >= 500 || (!response.ok && html);
	} catch {
		return true;
	}
}

export default function (pi: ExtensionAPI) {
	if (!existsSync(FILE)) return;
	// A probe can outlive its session (/new, /reload), where pi and ctx are stale.
	let closed = false;
	pi.on("session_shutdown", () => {
		closed = true;
	});
	const errors: string[] = [];
	let servers: Record<string, McpServerConfig> = {};
	try {
		// pi validates each entry in registerMcpServer and throws on a bad one.
		servers = JSON.parse(readFileSync(FILE, "utf8")).mcpServers ?? {};
	} catch (error) {
		errors.push(String(error));
	}
	const offlineNames: string[] = [];
	const registered = Promise.all(
		Object.entries(servers).map(async ([name, config]) => {
			const offline = config && "url" in config && config.enabled !== false && (await isOffline(config.url));
			if (closed) return;
			try {
				pi.registerMcpServer(name, offline ? { ...config, enabled: false } : config);
				if (offline) offlineNames.push(name);
			} catch (error) {
				errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}),
	);
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		// Not returned: pi waits for session_start handlers too.
		void registered.then(() => {
			if (closed) return;
			if (errors.length > 0) ctx.ui.notify(`pi-private-mcp: ${FILE}\n${errors.join("\n")}`, "warning");
			if (offlineNames.length > 0) ctx.ui.notify(`MCP offline: ${offlineNames.join(", ")} (enable in /mcp)`, "info");
		});
	});
}
