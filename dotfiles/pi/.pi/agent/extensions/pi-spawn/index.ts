/**
 * pi-spawn: run a child `pi` process (RPC mode) for one focused task, isolated from
 * this session's history (extensions/packages stay on, matching the interactive
 * session, so OAuth/billing compat and other global extensions still apply), with
 * live progress feedback and a real ask-bridge.
 *
 * /spawn <task>      - free-form read-only investigation (cheap model tier, restricted tools)
 * /commit /pr /pr-check /review /css-audit
 *                    - fixed git-workflow commands driven by commands.json (per-command
 *                      model tier/thinking, full tool access — see docs/adr/0001, 0002, 0004)
 *
 * Progress display:
 * - When the caller has UI (interactive or `--mode rpc`): a live status box, header line
 *   and a short preview, shown via ctx.ui.setWidget. Click it to scroll the full output.
 * - Otherwise (print/json mode, no UI to attach a widget to): falls back to a tmux pane
 *   (when running inside tmux) in a shared `spawn` window, one titled pane per run, that
 *   tails the child's progress and prints the final result.
 *
 * Ask-bridge: if the child needs to prompt the user (e.g. a project-trust decision, a
 * genuine ambiguity), its `extension_ui_request` is relayed back here. In box mode this
 * does NOT auto-pop a dialog — the widget marks the run "pending question" and waits;
 * pressing ctrl+shift+a opens the real prompt (ctx.ui.select/confirm/input) and resumes
 * the child. Same key, when nothing is pending, opens the scrollable output viewer.
 * In tmux mode (no UI to defer to) the ask is relayed via `tmux command-prompt`.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	ExecOptions,
	ExecResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionUIContext,
	Theme,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { matchesKey, MouseRegion, stripTerminalSequences, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type ModelTier, modelName, resolveChildModel } from "../lib/child-models.ts";
import { type AskAnswer, type AskRequest, type RunOptions, runChildPi, showAskDialog } from "../lib/child-pi.ts";

type ExecFn = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

const DIR = dirname(fileURLToPath(import.meta.url));
const ANSWER_KEY_HINT = "ctrl+shift+a";
const LOG_ENTRY_TYPE = "pi-spawn-log";

const SPAWN_INSTRUCTIONS = `Read-only investigation task. Rules:
- Inspect only what is necessary to answer.
- Do not modify any files.
- Do not explain your process or steps taken.
- Return only a concise final result.
- Include relevant file paths and line numbers.
- If evidence is insufficient, say so explicitly instead of guessing.

Task: `;

// prompt .md files are passive numbered steps (docs, not directives) — without an
// imperative wrapper the child just describes the workflow instead of doing it.
const EXEC_PREAMBLE = `Execute the following instructions now, taking action with your tools. Do not just describe them or ask for confirmation unless the instructions say to.\n\n`;

const WIDGET_KEY = "pi-spawn";
const BODY_LINES = 3;
const LINE_WIDTH = 78;
const RESULT_MESSAGE_TYPE = "pi-spawn-result";
const SPINNER_FRAMES = ["⠳", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_TICK_MS = 100;

/** Bordered box, redrawn on every requestRender — ┌ title ┐ frame around wrapped body lines. */
function drawBox(title: string, body: string[], theme: Theme, borderColor: ThemeColor): Component {
	return {
		render(width: number): string[] {
			if (width < 5) return [truncateToWidth(title, width)];
			const innerWidth = width - 4;
			const t = truncateToWidth(` ${title} `, width - 2);
			const topRule = "─".repeat(Math.max(0, innerWidth + 2 - visibleWidth(t)));
			const lines: string[] = [theme.fg(borderColor, `┌${t}${topRule}┐`)];
			for (const raw of body) {
				for (const wrapped of wrapTextWithAnsi(raw, innerWidth) || [""]) {
					const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(wrapped)));
					lines.push(`${theme.fg(borderColor, "│")} ${wrapped}${pad} ${theme.fg(borderColor, "│")}`);
				}
			}
			lines.push(theme.fg(borderColor, `└${"─".repeat(innerWidth + 2)}┘`));
			return lines;
		},
		invalidate() {},
	};
}

interface ResultDetails {
	header: string;
	output: string;
	error?: string;
}

/**
 * Deliver the finished run to the master session: a real message (LLM context + transcript), not a toast.
 * No turn is triggered: spawn work is isolated, so the master only sees the result and acts when the user asks.
 */
function sendResult(pi: ExtensionAPI, header: string, text: string, error: string | undefined): void {
	const body = error ?? text ?? "(no output)";
	pi.sendMessage<ResultDetails>(
		{
			customType: RESULT_MESSAGE_TYPE,
			content: `${header}${error ? " failed" : ""}:\n\n${body}`,
			display: true,
			details: { header, output: text, error },
		},
		{ triggerTurn: false },
	);
}

interface CommandEntry {
	name: string;
	tier: ModelTier;
	thinking: string;
	/** Per-provider thinking override, keyed by the parent session's provider. */
	thinkings?: Record<string, string>;
	prompt: string;
}

let REGISTRY: CommandEntry[];
try {
	REGISTRY = JSON.parse(readFileSync(join(DIR, "commands.json"), "utf8"));
} catch (err) {
	throw new Error(`pi-spawn: failed to load commands.json: ${err instanceof Error ? err.message : String(err)}`);
}

function truncate(s: string, n: number): string {
	const flat = s.replace(/\s+/g, " ").trim();
	return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
}

/** One run in flight (box mode). Several can run at once, each with its own widget. */
interface ActiveRun {
	id: string;
	header: string;
	abort: AbortController;
	log: string[];
	currentTool: string;
	streamText: string;
	preview: string[];
	frame: number;
	startedAt: number;
	tui?: TUI;
	pending?: { req: AskRequest; resolve: (a: AskAnswer) => void };
	render: () => void;
}

const runs = new Map<string, ActiveRun>();

function runLabel(run: ActiveRun): string {
	const secs = ((Date.now() - run.startedAt) / 1000).toFixed(0);
	const status = run.pending ? "❓ waiting" : run.currentTool ? `⟳ ${run.currentTool}` : "running";
	return truncate(`[${run.id}] ${run.header} · ${secs}s · ${status}`, 120);
}

/** Pick one run (skips the dialog when only one exists). */
async function pickRun(ui: ExtensionUIContext, title: string): Promise<ActiveRun | undefined> {
	const list = [...runs.values()];
	if (list.length <= 1) return list[0];
	const labels = list.map(runLabel);
	const choice = await ui.select(title, labels);
	return choice === undefined ? undefined : list[labels.indexOf(choice)];
}

async function showRunOutput(ui: ExtensionUIContext, run: ActiveRun): Promise<void> {
	await ui.custom<void>((tui, theme, _keys, done) => {
		const bg = (line: string) => theme.bg("customMessageBg", line);
		const text = new Text("", 1, 0, bg);
		let renderedText = "";
		let logLength = -1;
		let rows = 1;
		let maxTop = 0;
		let top = Infinity; // Follow new output until the reader scrolls up.
		const scroll = (target: number) => {
			top = target >= maxTop ? Infinity : Math.max(0, target);
			tui.requestRender();
		};
		return {
			render(width: number): string[] {
				if (run.streamText !== renderedText || run.log.length !== logLength) {
					renderedText = run.streamText;
					logLength = run.log.length;
					const output = [run.log.join("\n"), renderedText].filter(Boolean).join("\n\n");
					text.setText(stripTerminalSequences(output).trimEnd() || "Waiting for output…");
				}
				const lines = text.render(width);
				rows = Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 2);
				maxTop = Math.max(0, lines.length - rows);
				const start = Math.min(top, maxTop);
				return [
					bg(truncateToWidth(theme.fg("accent", ` ${run.header} — output`), width, "…", true)),
					...lines.slice(start, start + rows),
					bg(truncateToWidth(theme.fg("dim", ` ${start + 1}–${Math.min(start + rows, lines.length)}/${lines.length} · ↑/↓ scroll · Esc close`), width, "…", true)),
				];
			},
			handleInput(data: string) {
				const start = Math.min(top, maxTop);
				if (matchesKey(data, "escape")) done();
				else if (matchesKey(data, "up")) scroll(start - 1);
				else if (matchesKey(data, "down")) scroll(start + 1);
				else if (matchesKey(data, "pageUp")) scroll(start - rows);
				else if (matchesKey(data, "pageDown")) scroll(start + rows);
				else if (matchesKey(data, "home")) scroll(0);
				else if (matchesKey(data, "end")) scroll(Infinity);
			},
			handleMouse(event) {
				if (event.type !== "wheel" || !event.wheelDelta) return;
				scroll(Math.min(top, maxTop) + event.wheelDelta);
				return { handled: true, render: false }; // scroll() already requests the render.
			},
			invalidate: () => text.invalidate(),
		};
	}, { overlay: true, overlayOptions: { width: "90%", maxWidth: 120 } });
}

/** Live component: body rebuilt from `run` on every render, so requestRender() shows fresh state. */
function liveRunningBox(run: ActiveRun, theme: Theme, ui: ExtensionUIContext): Component {
	return new MouseRegion({
		render: (width: number) => renderRunningBox(run, theme, width),
		invalidate() {},
	}, (event) => {
		if (event.type !== "click" || event.button !== "left") return;
		void showRunOutput(ui, run);
		return { handled: true };
	});
}

function renderRunningBox(run: ActiveRun, theme: Theme, width: number): string[] {
	const body: string[] = [];
	if (run.pending) {
		const q = run.pending.req.title ?? run.pending.req.message ?? "question";
		body.push(theme.fg("warning", `❓ press ${ANSWER_KEY_HINT} to answer: ${q}`));
	} else {
		const spin = theme.fg("warning", SPINNER_FRAMES[run.frame % SPINNER_FRAMES.length]);
		body.push(`${spin} ${theme.fg("dim", `${((Date.now() - run.startedAt) / 1000).toFixed(1)}s`)}`);
		if (run.currentTool) body.push(theme.fg("dim", `⟳ ${run.currentTool}`));
		const rest = run.preview.length > 0 ? run.preview : run.log;
		const innerWidth = Math.max(1, width - 4);
		for (const line of rest.slice(-(BODY_LINES - body.length))) {
			body.push(theme.fg("dim", truncateToWidth(line, innerWidth)));
		}
		body.push(theme.fg("dim", truncateToWidth(`Click or ${ANSWER_KEY_HINT} for full output`, innerWidth)));
	}
	return drawBox(run.header, body, theme, run.pending ? "warning" : "borderAccent").render(width);
}

/** Primary path: caller has UI (interactive or `--mode rpc`) — live box, deferred ask. */
async function runWithBox(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	header: string,
	opts: Omit<RunOptions, "onLog" | "onTool" | "onText" | "onAsk">,
): Promise<void> {
	const run: ActiveRun = {
		id: randomUUID().slice(0, 6),
		header,
		abort: new AbortController(),
		log: [],
		currentTool: "",
		streamText: "",
		preview: [],
		frame: 0,
		startedAt: Date.now(),
		render: () => {},
	};
	const widgetKey = `${WIDGET_KEY}:${run.id}`;
	// setWidget builds+mounts the Component once; calling it again on every update would
	// dispose and rebuild the whole widget (choppy/stuck during fast text-delta streams).
	// Redraws instead go through tui.requestRender() on the same live Component below.
	run.render = () => run.tui?.requestRender();
	ctx.ui.setWidget(widgetKey, (tui, theme) => {
		run.tui = tui;
		return liveRunningBox(run, theme, ctx.ui);
	});
	runs.set(run.id, run);

	const spinnerTimer = setInterval(() => {
		run.frame++;
		run.tui?.requestRender();
	}, SPINNER_TICK_MS);

	const { text, error } = await runChildPi({
		...opts,
		signal: run.abort.signal,
		onLog: (line) => {
			run.log.push(line);
			run.render();
		},
		onTool: (label) => {
			run.currentTool = label;
			if (label) run.log.push(`⟳ ${label}`);
			run.render();
		},
		onText: (text) => {
			run.streamText = text;
			run.preview = text.split("\n").map((line) => line.trim()).filter(Boolean).slice(-2);
			run.render();
		},
		onAsk: (req) =>
			new Promise<AskAnswer>((resolve) => {
				run.pending = { req, resolve: (a) => resolve(a) };
				run.log.push(`[ask] ${req.title ?? req.message ?? req.method}`);
				run.render();
			}),
	});

	clearInterval(spinnerTimer);
	runs.delete(run.id);
	ctx.ui.setWidget(widgetKey, undefined);
	sendResult(pi, header, text, error);
}

const SPAWN_WINDOW = "spawn";

/** Opens `cmd` in a titled pane of the current session's `spawn` window, creating it if needed. */
async function openSpawnPane(exec: ExecFn, title: string, cmd: string): Promise<void> {
	const listed = await exec("tmux", ["list-windows", "-F", "#{window_id} #{window_name}"]);
	// exact name match; tmux's -t name lookup would also prefix-match
	const windowId = listed.stdout
		.split("\n")
		.find((line) => line.slice(line.indexOf(" ") + 1) === SPAWN_WINDOW)
		?.split(" ")[0];

	const opened = windowId
		? await exec("tmux", ["split-window", "-d", "-t", windowId, "-P", "-F", "#{pane_id}", cmd])
		: await exec("tmux", ["new-window", "-d", "-n", SPAWN_WINDOW, "-P", "-F", "#{pane_id}", cmd]);
	const paneId = opened.stdout.trim();
	if (!paneId) return;

	await exec("tmux", ["select-pane", "-t", paneId, "-T", title]);
	if (windowId) await exec("tmux", ["select-layout", "-t", windowId, "tiled"]);
	else await exec("tmux", ["set-option", "-w", "-t", paneId, "pane-border-status", "top"]);
}

/** Fallback path: no UI (print/json mode) — pane in the tmux `spawn` window, or best-effort headless. */
async function runWithTmux(
	pi: ExtensionAPI,
	exec: ExecFn,
	header: string,
	opts: Omit<RunOptions, "onLog" | "onTool" | "onText" | "onAsk">,
): Promise<void> {
	if (!process.env.TMUX) {
		// Not inside tmux: no surface to show progress or ask questions on.
		const { text, error } = await runChildPi({
			...opts,
			onLog: () => {},
			onTool: () => {},
			onText: () => {},
			onAsk: async () => ({ cancelled: true }),
		});
		sendResult(pi, header, text, error);
		return;
	}

	const dir = await mkdtemp(join(tmpdir(), "pi-spawn-"));
	const logFile = join(dir, "log.txt");
	await writeFile(logFile, `${header}\n`);
	const appendLog = (line: string) => appendFile(logFile, `${line}\n`).catch(() => {});

	const doneChannel = `pi-spawn-done-${randomUUID()}`;
	// tail until run done, then pane waits for Enter; lets temp dir be removed
	await openSpawnPane(
		exec,
		header,
		`tail -n +1 -f '${logFile}' & t=$!; tmux wait-for ${doneChannel}; sleep 0.5; kill $t; printf '\\n[enter to close] '; read _`,
	);

	const askViaTmux = async (req: AskRequest): Promise<AskAnswer> => {
		const channel = `pi-spawn-${randomUUID()}`;
		const answerFile = join(dir, `${channel}.ans`);
		const question =
			req.method === "confirm"
				? `${req.title ?? "Confirm"}${req.message ? `: ${req.message}` : ""} (y/n)`
				: req.method === "select"
					? `${req.title ?? "Select"} [${(req.options ?? []).join(" | ")}]`
					: (req.title ?? "Input");

		await appendLog(`[ask] ${question}`);
		await exec("tmux", [
			"command-prompt",
			"-p",
			truncate(question, 120),
			`run-shell "printf '%s' '%1' > '${answerFile}'; tmux wait-for -S ${channel}"`,
		]);

		const waited = await exec("tmux", ["wait-for", channel], { timeout: 5 * 60_000 });
		if (waited.killed) return { cancelled: true };

		const raw = (await readFile(answerFile, "utf8").catch(() => "")).trim();
		await rm(answerFile, { force: true });
		if (!raw) return { cancelled: true };
		if (req.method === "confirm") return { confirmed: /^y(es)?$/i.test(raw) };
		return { value: raw };
	};

	const { text, error } = await runChildPi({
		...opts,
		onLog: (line) => void appendLog(line),
		onTool: (label) => label && void appendLog(`[tool] ${label}`),
		onText: () => {},
		onAsk: askViaTmux,
	});

	await appendLog("");
	await appendLog(error ? `[error] ${error}` : text || "(no output)");
	await exec("tmux", ["wait-for", "-S", doneChannel]);
	await rm(dir, { recursive: true, force: true });
	sendResult(pi, header, text, error);
}

export default function (pi: ExtensionAPI) {
	pi.registerEntryRenderer<{ header: string; lines: string[] }>(LOG_ENTRY_TYPE, (entry) => ({
		render(width: number): string[] {
			if (!entry.data) return [];
			const out = [entry.data.header, ...entry.data.lines];
			return out.map((l) => truncate(l, width));
		},
		invalidate() {},
	}));

	pi.registerMessageRenderer<ResultDetails>(RESULT_MESSAGE_TYPE, (message, _options, theme) => {
		if (!message.details) return undefined;
		const { header, output, error } = message.details;
		const body = (error ?? output ?? "(no output)").split("\n");
		return drawBox(header, body, theme, error ? "error" : "success");
	});

	pi.registerShortcut(ANSWER_KEY_HINT, {
		description: "pi-spawn: answer oldest pending question, or open full output",
		handler: async (shortcutCtx) => {
			if (runs.size === 0) {
				shortcutCtx.ui.notify("pi-spawn: no active run", "info");
				return;
			}
			const waiting = [...runs.values()].find((r) => r.pending);
			if (waiting?.pending) {
				const { req, resolve } = waiting.pending;
				const answer = await showAskDialog(shortcutCtx.ui, req);
				waiting.pending = undefined;
				waiting.render();
				resolve(answer);
				return;
			}
			const run = await pickRun(shortcutCtx.ui, "pi-spawn: view output of");
			if (run) await showRunOutput(shortcutCtx.ui, run);
		},
	});

	pi.registerCommand("spawns", {
		description: "List running spawns; view a run's log or kill it",
		handler: async (_args, ctx) => {
			if (runs.size === 0) {
				ctx.ui.notify("pi-spawn: no active run", "info");
				return;
			}
			const run = await pickRun(ctx.ui, "Running spawns");
			if (!run) return;
			const action = await ctx.ui.select(runLabel(run), ["View log", "Kill"]);
			if (action === "View log") pi.appendEntry(LOG_ENTRY_TYPE, { header: run.header, lines: run.log });
			else if (action === "Kill") run.abort.abort();
		},
	});

	pi.registerCommand("spawn", {
		description: "Spawn a read-only child pi process for one focused investigation",
		handler: async (args, ctx) => {
			const task = args.trim();
			if (!task) {
				ctx.ui.notify("Usage: /spawn <task>", "warning");
				return;
			}
			let resolved: Awaited<ReturnType<typeof resolveChildModel>>;
			try {
				resolved = await resolveChildModel(ctx, "cheap");
			} catch (err) {
				if (!ctx.hasUI) throw err;
				ctx.ui.notify(`pi-spawn: ${err instanceof Error ? err.message : String(err)}`, "error");
				return;
			}
			const opts = {
				task: SPAWN_INSTRUCTIONS + task,
				cwd: ctx.cwd,
				model: modelName(resolved.model),
				models: resolved.models,
				thinking: "low",
				source: "spawn",
				parentSessionId: ctx.sessionManager.getSessionId(),
				tools: "read,grep,find,ls",
			};
			const header = truncate(`spawn · ${opts.model}: ${task}`, LINE_WIDTH);
			if (ctx.hasUI) {
				await runWithBox(pi, ctx, header, opts);
			} else {
				await runWithTmux(pi, pi.exec.bind(pi), header, opts);
			}
		},
	});

	for (const entry of REGISTRY) {
		pi.registerCommand(entry.name, {
			description: `Fast command: /${entry.name}`,
			handler: async (args, ctx) => {
				const provider = ctx.model?.provider;
				const thinking = (provider && entry.thinkings?.[provider]) || entry.thinking;
				let resolved: Awaited<ReturnType<typeof resolveChildModel>>;
				try {
					resolved = await resolveChildModel(ctx, entry.tier);
				} catch (err) {
					if (!ctx.hasUI) throw err;
					ctx.ui.notify(`pi-spawn: ${err instanceof Error ? err.message : String(err)}`, "error");
					return;
				}
				const rawPrompt = readFileSync(join(DIR, entry.prompt), "utf8");
				const task = args.trim()
					? `${EXEC_PREAMBLE}${rawPrompt}\n\nAdditional context: ${args.trim()}`
					: `${EXEC_PREAMBLE}${rawPrompt}`;
				const model = modelName(resolved.model);
				const opts = {
					task, cwd: ctx.cwd, model, models: resolved.models, thinking,
					source: `spawn:${entry.name}`, parentSessionId: ctx.sessionManager.getSessionId(),
				};
				const header = `/${entry.name} · ${model} · ${thinking}`;
				if (ctx.hasUI) {
					await runWithBox(pi, ctx, header, opts);
				} else {
					await runWithTmux(pi, pi.exec.bind(pi), header, opts);
				}
			},
		});
	}
}
