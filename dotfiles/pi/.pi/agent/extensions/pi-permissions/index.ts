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
 *   and secure reads without asking.
 */

import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";

// Regex checks against the resolved absolute path. Never readable, never written.
const SECURE_PATTERNS: RegExp[] = [
	/\.ssh(\/|$)/,
	/\.aws(\/|$)/,
	/\.gnupg(\/|$)/,
	/\.kube(\/|$)/,
	/\.docker\/config\.json$/,
	/(^|\/)\.env(\..*)?$/,
	/(^|\/)id_rsa\b/,
	/(^|\/)id_ed25519\b/,
	/\.pem$/,
	/\.p12$/,
	/\.key$/,
	/(^|\/)\.netrc$/,
	/(^|\/)\.npmrc$/,
	/(^|\/)credentials(\.json)?$/i,
	/(^|\/)secrets?\./i,
	/(^|\/)\.git-credentials$/,
	/(^|\/)\.pi\/agent\/(mcp-)?auth\.json$/,
];

// Tools whose `path` input is only read.
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

// Every non-flag arg is written/deleted.
const ALL_ARGS_VERBS = new Set(["rm", "rmdir", "unlink", "touch", "mkdir", "truncate", "tee", "chmod", "chown", "mv"]);
// Only the last non-flag arg (destination) is written.
const DEST_VERBS = new Set(["cp", "rsync", "install", "ln"]);

function realOrSelf(p: string): string {
	try {
		return existsSync(p) ? realpathSync(p) : p;
	} catch {
		return p;
	}
}

function resolvePath(p: string, cwd: string): string {
	const expanded = p === "~" ? homedir() : p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : p;
	return realOrSelf(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
}

function isInside(p: string, root: string): boolean {
	return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

function isSecurePath(resolved: string): boolean {
	return SECURE_PATTERNS.some((re) => re.test(resolved));
}

// ~/.pi is a stow symlink, so match both the link path and its real target.
function writableRoots(cwd: string): string[] {
	const piHome = resolve(homedir(), ".pi");
	const roots = [resolve(cwd), piHome, tmpdir(), "/tmp", "/dev/null"];
	return [...new Set([...roots, ...roots.map(realOrSelf)])];
}

function isWritable(resolved: string, cwd: string): boolean {
	return writableRoots(cwd).some((root) => isInside(resolved, root));
}

const unquote = (t: string) => t.replace(/^['"]|['"]$/g, "");

/**
 * Paths a bash command writes to: redirect targets, plus args of mutating verbs
 * (all args for rm/mv/touch/…, destination for cp/rsync/ln, files for sed -i,
 * search roots for find -delete/-exec, of= for dd). Tracks `cd` across segments.
 */
function extractWriteTargets(command: string, startCwd: string): string[] {
	const targets: string[] = [];
	let cwd = startCwd;
	for (const segment of command.split(/&&|\|\||;|\||\n/)) {
		const tokens = segment.trim().split(/\s+/).filter(Boolean);
		const args: string[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const redirect = tokens[i].match(/^(?:\d*|&)(>>?|>\|)(&?)(.*)$/);
			if (redirect) {
				if (redirect[2]) continue; // 2>&1: fd dup, no file
				const target = redirect[3] || tokens[++i];
				if (target) targets.push(resolvePath(unquote(target), cwd));
				continue;
			}
			args.push(unquote(tokens[i]));
		}

		const verbAt = args.findIndex((t) => ALL_ARGS_VERBS.has(t) || DEST_VERBS.has(t) || t === "sed" || t === "find" || t === "dd" || t === "cd");
		if (verbAt === -1) continue;
		const verb = args[verbAt];
		const rest = args.slice(verbAt + 1);
		const operands = rest.filter((t) => !t.startsWith("-"));
		const push = (ps: string[]) => targets.push(...ps.map((p) => resolvePath(p, cwd)));

		if (verb === "cd") cwd = resolvePath(operands[0] ?? "~", cwd);
		else if (ALL_ARGS_VERBS.has(verb)) push(operands);
		else if (DEST_VERBS.has(verb)) push(operands.slice(-1));
		else if (verb === "sed" && rest.some((t) => /^-[a-zA-Z]*i/.test(t) || t.startsWith("--in-place"))) push(operands.slice(1));
		else if (verb === "find" && rest.some((t) => t === "-delete" || t === "-exec" || t === "-execdir")) {
			push(rest.slice(0, rest.findIndex((t) => t.startsWith("-"))));
		} else if (verb === "dd") push(rest.filter((t) => t.startsWith("of=")).map((t) => t.slice(3)));
	}
	return targets;
}

// Rough path-token extraction: whitespace-split, strip quotes and redirect prefixes (2>/dev/null), keep path-like tokens.
function extractPathTokens(command: string): string[] {
	return command
		.split(/\s+/)
		.map((t) => t.replace(/^\d*(>>?|<>?)&?/, "").replace(/^['"]|['"]$/g, ""))
		.filter((t) => t.length > 0 && !t.startsWith("-") && (t.includes("/") || t.startsWith("~")))
		.filter((t) => !/^https?:\/\//.test(t));
}

type Decision = { block: true; reason: string } | undefined;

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
		key = `${detail.split(" ", 1)[0]}:${target}`,
		sessionLabel = YES_SESSION,
	): Promise<Decision> {
		if (approved.has(key) || (auto && /^(write|edit)\b/.test(detail))) return undefined;
		if (!ctx.hasUI) return { block: true, reason: `${reason} (no UI to confirm)` };
		const choice = await ctx.ui.select(`Allow access?\n${target}\n\n${detail}`, [YES, sessionLabel, NO]);
		if (choice === sessionLabel) approved.add(key);
		return choice === YES || choice === sessionLabel ? undefined : { block: true, reason: `${reason} (denied by user)` };
	}

	function askWrite(target: string, detail: string, ctx: ExtensionContext): Promise<Decision> {
		return askAccess(target, detail, `Write outside cwd, ~/.pi and temp dirs: ${target}`, ctx);
	}

	function askSecure(target: string, detail: string, ctx: ExtensionContext): Promise<Decision> {
		return askAccess(target, detail, `Refusing access to secure path: ${target}`, ctx);
	}

	pi.on("session_start", (_event, ctx) => {
		approved.clear();
		setAuto(false, ctx);
	});

	pi.registerShortcut(AUTO_KEY, {
		description: "pi-permissions: toggle auto mode (allow writes outside the project and secure reads)",
		handler: (ctx) => {
			setAuto(!auto, ctx);
			ctx.ui.notify(`auto mode ${auto ? "on: writes outside the project and secure reads are allowed" : "off"}`, "info");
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
				OUTSIDE_WRITE_KEY,
				YES_SESSION_WRITES,
			);
		}

		if (event.toolName === "bash" && typeof input.command === "string") {
			const command = input.command;
			const resolvedTokens = extractPathTokens(command).map((t) => resolvePath(t, ctx.cwd));

			const securedHit = resolvedTokens.find(isSecurePath);
			if (securedHit) return askSecure(securedHit, `bash ${securedHit}`, ctx);

			// ponytail: parses direct verbs only; writes via bash -c, scripts, git -C, npm --prefix pass unchecked
			const outsideHit = extractWriteTargets(command, ctx.cwd).find((p) => !isWritable(p, ctx.cwd));
			return outsideHit ? askWrite(outsideHit, command, ctx) : undefined;
		}

		return undefined;
	});
}
