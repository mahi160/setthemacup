/**
 * Pure decision logic for pi-permissions: path resolution, secure-path and writable-root checks,
 * bash write-target / always-ask detection, and whether an access needs the dialog.
 * The extension (pi-permissions/index.ts) owns the UI and the log.
 */

import { readlinkSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

// Sensitive paths require approval even inside writable roots.
const SECURE_PATTERNS: RegExp[] = [
	/\.ssh(\/|$)/,
	/\.aws(\/|$)/,
	/\.gnupg(\/|$)/,
	/\.kube(\/|$)/,
	/\.docker\/config\.json$/,
	/(^|\/)\.env(\..*)?$/,
	/(^|\/)private\.env$/,
	/(^|\/)\.config\/setthemacup(\/|$)/,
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
	/(^|\/)\.pi\/agent\/(sessions|usage-history|usage-backups|secrets)(\/|$)/,
	/(^|\/)\.pi\/agent\/(pi-stats|stats)\.db(?:-(?:wal|shm))?$/,
];

// Every non-flag arg is written/deleted.
const ALL_ARGS_VERBS = new Set(["rm", "rmdir", "unlink", "touch", "mkdir", "truncate", "tee", "chmod", "chown", "mv"]);
// Only the last non-flag arg (destination) is written.
const DEST_VERBS = new Set(["cp", "rsync", "install", "ln"]);

/**
 * Real path of `p` even when it does not exist yet: resolve the nearest existing ancestor and
 * append the rest, so a new file under a symlinked dir is checked where it will really land.
 * A dangling symlink is followed to its target.
 */
export function realPath(p: string, depth = 0): string {
	const rest: string[] = [];
	for (let dir = p; ; dir = dirname(dir)) {
		try {
			return join(realpathSync(dir), ...rest);
		} catch {
			let link: string | undefined;
			try {
				link = readlinkSync(dir);
			} catch {
				// not a symlink: missing, so try the parent
			}
			// 40 = SYMLOOP_MAX; a symlink loop stays unresolved
			if (link !== undefined && depth < 40) return realPath(join(resolve(realPath(dirname(dir), depth + 1), link), ...rest), depth + 1);
			if (dirname(dir) === dir) return p;
			rest.unshift(basename(dir));
		}
	}
}

export function resolvePath(p: string, cwd: string): string {
	const expanded = p === "~" ? homedir() : p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : p;
	return realPath(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
}

function isInside(p: string, root: string): boolean {
	return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function isSecurePath(resolved: string): boolean {
	return isInside(resolved, realPath(join(homedir(), ".config/setthemacup"))) || SECURE_PATTERNS.some((re) => re.test(resolved));
}

// ~/.pi is a stow symlink, so match both the link path and its real target.
function writableRoots(cwd: string): string[] {
	const piHome = resolve(homedir(), ".pi");
	const roots = [resolve(cwd), piHome, tmpdir(), "/tmp", "/dev/null"];
	return [...new Set([...roots, ...roots.map(realPath)])];
}

export function isWritable(resolved: string, cwd: string): boolean {
	return writableRoots(cwd).some((root) => isInside(resolved, root));
}

const TEMP_ROOTS = [...new Set([tmpdir(), "/tmp"].flatMap((r) => [r, realPath(r)]))];

// Strictly inside, so `rm -rf /tmp` itself still asks.
export function isInsideTemp(resolved: string): boolean {
	return TEMP_ROOTS.some((root) => resolved !== root && isInside(resolved, root));
}

const unquote = (t: string) => t.replace(/^['"]|['"]$/g, "");

// Command name as run: `/bin/rm` and `\rm` both mean `rm`.
const commandName = (t: string) => basename(t.replace(/^\\/, ""));

interface Segment {
	words: string[];
	/** Redirect targets (`>`, `>>`, `>|`, `&>`, `N>`), unquoted. */
	redirects: string[];
}

/**
 * Split a command into simple-command segments (on unquoted ; | & && || newline) with words
 * unquoted and redirect targets separated, also when glued (`x>file`). `>&N` is an fd dup, not a file.
 * ponytail: no heredoc, $(…), or <(…) parsing; add when they cause misses.
 */
function parseSegments(command: string, quotes = true): Segment[] {
	const segments: Segment[] = [];
	let words: string[] = [];
	let redirects: string[] = [];
	let word = "";
	let inWord = false;
	let toRedirect = false;
	let quote: string | undefined;
	const endWord = () => {
		if (!inWord) return;
		(toRedirect ? redirects : words).push(word);
		toRedirect = false;
		word = "";
		inWord = false;
	};
	const endSegment = () => {
		endWord();
		if (words.length > 0 || redirects.length > 0) segments.push({ words, redirects });
		words = [];
		redirects = [];
		toRedirect = false;
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		const next = command[i + 1];
		if (quote) {
			if (c === quote) quote = undefined;
			else if (c === "\\" && quote === '"' && next !== undefined) word += command[++i];
			else word += c;
		} else if (c === "'" || c === '"') {
			if (quotes) quote = c; // fallback mode just drops quote chars
			inWord = true;
		} else if (c === "\\" && next !== undefined && next !== "\n") {
			word += command[++i];
			inWord = true;
		} else if (c === " " || c === "\t" || c === "\\") {
			if (c === "\\") i++; // line continuation
			endWord();
		} else if (c === ">" || (c === "&" && next === ">")) {
			// Digits glued before `>` are its fd (2>file); any other glued text is a word (x>file).
			if (c === ">" && /^\d+$/.test(word)) {
				word = "";
				inWord = false;
			} else endWord();
			let j = c === "&" ? i + 2 : i + 1;
			if (command[j] === ">" || command[j] === "|") j++;
			const dup = c === ">" && command[j] === "&" ? /^&(\d+|-)/.exec(command.slice(j)) : null;
			if (dup) {
				i = j + dup[0].length - 1;
				continue;
			}
			if (command[j] === "&") j++; // >&file writes the file
			i = j - 1;
			toRedirect = true;
		} else if (c === ";" || c === "|" || c === "&" || c === "\n") {
			if ((c === "|" || c === "&") && next === c) i++;
			endSegment();
		} else {
			word += c;
			inWord = true;
		}
	}
	// An unbalanced quote (e.g. an apostrophe in a heredoc body) would hide everything after it.
	if (quote) return parseSegments(command, false);
	endSegment();
	return segments;
}

/**
 * Paths a bash command writes to: redirect targets, plus args of mutating verbs
 * (all args for rm/mv/touch/…, destination for cp/rsync/ln, files for sed -i,
 * search roots for find -delete/-exec, of= for dd). Tracks `cd` across segments.
 */
export function extractWriteTargets(command: string, startCwd: string): string[] {
	const targets: string[] = [];
	let cwd = startCwd;
	for (const { words: args, redirects } of parseSegments(command)) {
		targets.push(...redirects.map((t) => resolvePath(t, cwd)));

		const verbAt = args.findIndex((t) => {
			const name = commandName(t);
			return ALL_ARGS_VERBS.has(name) || DEST_VERBS.has(name) || name === "sed" || name === "find" || name === "dd" || name === "cd";
		});
		if (verbAt === -1) continue;
		const verb = commandName(args[verbAt]);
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

// Segments that must always be confirmed: `rm` outside temp dirs, and `git push` (git global flags like -C dir skipped).
export function findAlwaysAsk(command: string, startCwd: string): string | undefined {
	let cwd = startCwd;
	for (const segment of command.split(/&&|\|\||;|\||\n/)) {
		const args = segment.trim().split(/\s+/).filter(Boolean).map(unquote);
		if (args[0] === "cd") cwd = resolvePath(args[1] ?? "~", cwd);
		const rmAt = args.findIndex((t) => commandName(t) === "rm");
		if (rmAt !== -1) {
			const operands = args.slice(rmAt + 1).filter((t) => !t.startsWith("-") && !/^(?:\d*|&)>/.test(t));
			if (operands.length === 0 || !operands.every((p) => isInsideTemp(resolvePath(p, cwd)))) return segment.trim();
			continue;
		}
		const gitAt = args.findIndex((t) => commandName(t) === "git");
		if (gitAt === -1) continue;
		for (let i = gitAt + 1; i < args.length; i++) {
			if (/^-[Cc]$|^--(git-dir|work-tree|namespace)$/.test(args[i])) i++;
			else if (!args[i].startsWith("-")) {
				if (args[i] === "push") return segment.trim();
				break;
			}
		}
	}
	return undefined;
}

/** Secure paths a bash command touches, using the same segments as write checks. */
export function findSecureTargets(command: string, startCwd: string): string[] {
	const targets = extractWriteTargets(command, startCwd);
	let cwd = startCwd;
	for (const { words, redirects } of parseSegments(command)) {
		targets.push(...[...words, ...redirects].filter(t => !t.startsWith("-") && !/^https?:\/\//.test(t)).map(t => resolvePath(t, cwd)));
		if (words[0] === "cd") cwd = resolvePath(words[1] ?? "~", cwd);
	}
	return [...new Set(targets.filter(isSecurePath))];
}

export function findSecureTarget(command: string, cwd: string): string | undefined {
	return findSecureTargets(command, cwd)[0];
}

export type Access = "allow" | "ask" | "block";

/** Whether an access goes through: session approval allows; auto mode allows non-secure write/edit; otherwise ask, or block with no UI. */
export function accessDecision(o: { op: string; secure: boolean; approved: boolean; auto: boolean; hasUI: boolean }): Access {
	if (o.approved || (o.auto && !o.secure && (o.op === "write" || o.op === "edit"))) return "allow";
	return o.hasUI ? "ask" : "block";
}
