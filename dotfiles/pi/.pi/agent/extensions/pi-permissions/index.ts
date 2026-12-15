/**
 * Minimal permission gate, built only on the public ExtensionAPI (pi.on("tool_call")).
 *
 * Policy:
 * - Secure paths (keys, credentials, .env, …): ask before reading or writing.
 * - Reads: allowed anywhere.
 * - Writes (write / edit / mutating bash): allowed inside cwd, ~/.pi, and temp dirs;
 *   elsewhere ask for confirmation (subagents relay the dialog); blocked when there is no UI.
 * - "Yes, for this session" remembers approval for that path and operation until the
 *   session ends; on a secure read it covers all secure reads, on a write/edit outside
 *   the project it covers all such writes. Auto mode allows write/edit outside the project
 *   and secure reads without asking; secure writes still ask.
 * - `rm` and `git push` in bash: ask every time (no session approval), except `rm` whose
 *   targets are all inside temp dirs; auto mode allows them with a notice. Every decision is appended to ~/.pi/agent/permissions.log.
 *
 * Path and command decisions live in ../lib/permissions-policy.ts (tested there).
 */

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, type ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { accessDecision, extractWriteTargets, findAlwaysAsk, findSecureTargets, isSecurePath, isWritable, resolvePath } from "../lib/permissions-policy.ts";

const LOG_FILE = join(getAgentDir(), "permissions.log");

function logDecision(decision: string, cwd: string, command: string): void {
	try {
		appendFileSync(LOG_FILE, `${new Date().toISOString()}\t${decision}\t${cwd}\t${command.replace(/\s*\n\s*/g, " ; ")}\n`);
	} catch {
		// logging must never block a tool call
	}
}

// Tools whose `path` input is only read.
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

type Decision = { block: true; reason: string } | undefined;

// The select dialog can't scroll, so a long command would push the options off screen; keep it within the terminal.
function clip(text: string): string {
	const cols = Math.max(20, (process.stdout.columns ?? 80) - 4);
	const budget = Math.max(3, (process.stdout.rows ?? 24) - 14);
	const lines = text.split("\n");
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		const rows = Math.max(1, Math.ceil(line.length / cols));
		if (used + rows > budget) {
			const room = budget - used;
			if (room > 0) kept.push(line.slice(0, room * cols - 1) + "…");
			const hidden = lines.length - kept.length;
			return `${kept.join("\n")}\n… (${hidden} more line${hidden === 1 ? "" : "s"}, see the tool call above)`;
		}
		kept.push(line);
		used += rows;
	}
	return text;
}

const AUTO_KEY = "alt+a";
const YES = "Yes";
const YES_SESSION = "Yes, for this session";
const YES_SESSION_SECURE = "Yes, all secure reads this session";
const NO = "No";
const SECURE_READ_KEY = "read:secure";
const YES_SESSION_WRITES = "Yes, all writes outside the project this session";
const OUTSIDE_WRITE_KEY = "write:outside";

export default function (pi: ExtensionAPI) {
	let auto = false;
	const approved = new Set<string>();

	function setAuto(on: boolean, ctx: ExtensionContext): void {
		auto = on;
		ctx.ui.setStatus("pi-permissions", on ? "auto mode" : undefined);
	}

	async function askAccess(
		target: string,
		detail: string,
		reason: string,
		ctx: ExtensionContext,
		secure: boolean,
		key = `${detail.split(" ", 1)[0]}:${target}`,
		sessionLabel = YES_SESSION,
	): Promise<Decision> {
		const op = detail.split(" ", 1)[0];
		const access = accessDecision({ op, secure, approved: approved.has(key), auto, hasUI: ctx.hasUI });
		if (access === "allow") return undefined;
		if (access === "block") return { block: true, reason: `${reason} (no UI to confirm)` };
		const choice = await ctx.ui.select(`Allow access?\n${clip(target)}\n\n${clip(detail)}`, [YES, sessionLabel, NO]);
		if (choice === sessionLabel) approved.add(key);
		return choice === YES || choice === sessionLabel ? undefined : { block: true, reason: `${reason} (denied by user)` };
	}

	function askWrite(target: string, detail: string, ctx: ExtensionContext): Promise<Decision> {
		return askAccess(target, detail, `Write outside cwd, ~/.pi and temp dirs: ${target}`, ctx, false);
	}

	function askSecure(target: string, detail: string, ctx: ExtensionContext): Promise<Decision> {
		return askAccess(target, detail, `Refusing access to secure path: ${target}`, ctx, true);
	}

	pi.on("session_start", (_event, ctx) => {
		approved.clear();
		setAuto(false, ctx);
	});

	pi.registerShortcut(AUTO_KEY, {
		description: "pi-permissions: toggle auto mode (allow writes outside the project, secure reads, rm and git push)",
		handler: (ctx) => {
			setAuto(!auto, ctx);
			ctx.ui.notify(`auto mode ${auto ? "on: writes outside the project, secure reads, rm and git push are allowed" : "off"}`, "info");
		},
	});

	pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext): Promise<Decision> => {
		const input = event.input as { path?: unknown; command?: unknown };

		if (READ_TOOLS.has(event.toolName)) {
			if (typeof input.path !== "string") return undefined;
			const resolved = resolvePath(input.path, ctx.cwd);
			if (!isSecurePath(resolved) || auto) return undefined;
			return askAccess(
				resolved,
				`${event.toolName} ${resolved}`,
				`Refusing access to secure path: ${resolved}`,
				ctx,
				true,
				SECURE_READ_KEY,
				YES_SESSION_SECURE,
			);
		}

		if (event.toolName === "write" || event.toolName === "edit") {
			if (typeof input.path !== "string") return undefined;
			const resolved = resolvePath(input.path, ctx.cwd);
			if (isSecurePath(resolved)) return askSecure(resolved, `${event.toolName} ${resolved}`, ctx);
			if (isWritable(resolved, ctx.cwd)) return undefined;
			return askAccess(
				resolved,
				`${event.toolName} ${resolved}`,
				`Write outside cwd, ~/.pi and temp dirs: ${resolved}`,
				ctx,
				false,
				OUTSIDE_WRITE_KEY,
				YES_SESSION_WRITES,
			);
		}

		if (event.toolName === "bash" && typeof input.command === "string") {
			const command = input.command;

			for (const target of findSecureTargets(command, ctx.cwd)) {
				const decision = await askSecure(target, `bash ${target}`, ctx);
				if (decision) return decision;
			}

			const risky = findAlwaysAsk(command, ctx.cwd);
			if (risky) {
				const reason = `Destructive or remote command: ${risky}`;
				if (auto) {
					logDecision("auto", ctx.cwd, "destructive shell operation");
					if (ctx.hasUI) ctx.ui.notify(`auto-allowed: ${risky}`, "warning");
				} else if (!ctx.hasUI) {
					logDecision("blocked", ctx.cwd, "destructive shell operation");
					return { block: true, reason: `${reason} (no UI to confirm)` };
				} else {
					const choice = await ctx.ui.select(`Allow command?\n${risky}\n\n${clip(command)}`, [YES, NO]);
					logDecision(choice === YES ? "allowed" : "denied", ctx.cwd, "destructive shell operation");
					if (choice !== YES) return { block: true, reason: `${reason} (denied by user)` };
				}
			}

			// ponytail: parses direct verbs only; writes via bash -c, scripts, git -C, npm --prefix pass unchecked
			for (const target of new Set(extractWriteTargets(command, ctx.cwd))) {
				if (isWritable(target, ctx.cwd) || isSecurePath(target)) continue;
				const decision = await askWrite(target, `bash ${target}`, ctx);
				if (decision) return decision;
			}
			return undefined;
		}

		return undefined;
	});
}
