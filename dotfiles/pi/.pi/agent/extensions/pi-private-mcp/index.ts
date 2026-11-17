/**
 * Registers the work MCP servers from the private repo (~/.config/setthemacup/work-mcp.json,
 * same `mcpServers` shape as mcp.json) so the public, tracked mcp.json never holds work hosts.
 * A missing file is fine; a broken file or entry is reported once at session start.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";

const FILE = join(homedir(), ".config", "setthemacup", "work-mcp.json");

export default function (pi: ExtensionAPI) {
	if (!existsSync(FILE)) return;
	const errors: string[] = [];
	let servers: Record<string, McpServerConfig> = {};
	try {
		// pi validates each entry in registerMcpServer and throws on a bad one.
		servers = JSON.parse(readFileSync(FILE, "utf8")).mcpServers ?? {};
	} catch (error) {
		errors.push(String(error));
	}
	for (const [name, config] of Object.entries(servers)) {
		try {
			pi.registerMcpServer(name, config);
		} catch (error) {
			errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (errors.length === 0) return;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.hasUI) ctx.ui.notify(`pi-private-mcp: ${FILE}\n${errors.join("\n")}`, "warning");
	});
}
