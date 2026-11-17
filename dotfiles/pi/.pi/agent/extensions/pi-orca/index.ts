/**
 * pi-orca: the main session (orchestrator) keeps every tool and gains `delegate`, which hands one
 * self-contained subtask to a child pi. Each role has a provider-specific model tier and thinking
 * level, plus a fixed tool set (no router model in between, see docs/adr/0007).
 *
 * On by default. `/orca` toggles the `delegate` tool (and the prompt guidelines that come with it).
 * While on, the main session is pinned to orca's main model for one subscription (ORCA_MAIN_MODELS,
 * overridable per subscription with `/orca-model <family>`, saved in orca.json);
 * New sessions start on Claude, or Codex when Claude's quota is used up; resumed sessions keep their provider.
 * Ctrl+L switches between Claude orca and Codex orca. Other model changes require turning orca off;
 * with orca off, Ctrl+L cycles the scoped models as the built-in binding did.
 * Children get PI_CHILD=1 and skip this extension, so delegation never nests.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { type AskAnswer, type AskRequest, CHILD_ENV, runChildPi, showAskDialog } from "../lib/child-pi.ts";
import { modelName } from "../lib/child-models.ts";
import { defaultOrcaProvider, latestOrcaModels, nextOrcaProvider, ORCA_MAIN_MODELS, type OrcaRole, orcaVariant, resolveOrcaModel } from "../lib/orca-policy.ts";
import { QUOTA_PROVIDERS, type QuotaProvider, type QuotaSnapshot, SubscriptionUsage } from "../lib/subscription-usage.mts";

const TOOL = "delegate";
const MAX_OUTPUT_CHARS = 20_000;
const MODELS_FILE = join(getAgentDir(), "orca.json");

/** ORCA_MAIN_MODELS with the model ids chosen by /orca-model (orca.json) applied. */
function loadMainModels(): Map<string, { provider: string; id: string; label: string }> {
	const models = new Map([...ORCA_MAIN_MODELS].map(([provider, main]) => [provider, { ...main }]));
	try {
		const saved: unknown = JSON.parse(readFileSync(MODELS_FILE, "utf8"));
		if (typeof saved === "object" && saved !== null) {
			for (const [provider, id] of Object.entries(saved)) {
				const main = models.get(provider);
				if (main && typeof id === "string" && id) main.id = id;
			}
		}
	} catch {
		// no overrides yet
	}
	return models;
}

interface Role {
	tools?: string; // omit for full tool access
	prompt: string;
}

const ROLES = {
	scout: {
		tools: "read,grep,find,ls",
		prompt: `Read-only investigation. Do not modify files.
Answer only the bounded question in the task; stop once the requested evidence is collected.
Return file paths with line numbers, relevant signatures or short snippets, and direct answers. Aim for 200 words unless the task requires more evidence.
No process narration. If evidence is missing, say so instead of guessing.`,
	},
	tester: {
		tools: "read,grep,find,ls,bash",
		prompt: `Run the checks the task names (tests, lint, typecheck). Do not modify files.
Report each command you ran and whether it passed.
For each failure: check or test name, file:line, and the shortest decisive error line. Never paste full logs.`,
	},
	coder: {
		prompt: `Implement exactly the change the task specifies. Read a file before editing it. Follow the existing repo style.
Add no scope, refactors, or comments the task does not ask for. Do not commit.
Run checks only when assigned by the task; the caller owns final verification.
When done, report changed files with one line per change, evidence for the completion criterion, checks actually run or explicitly not run, and blockers.`,
	},
	reviewer: {
		tools: "read,grep,find,ls,bash",
		prompt: `Review the uncommitted changes (\`git diff\` and \`git diff --staged\`) against the intent stated in the task. Do not modify files.
Report only real problems, most severe first: bugs, missed requirements, broken edge cases, security issues.
For each: file:line, the problem, a concrete fix. If there are none, reply "no issues".`,
	},
} satisfies Record<OrcaRole, Role>;

const DelegateParams = Type.Object({
	role: StringEnum(Object.keys(ROLES) as OrcaRole[], {
		description: "scout: read-only search; tester: run checks; coder: implement a spec; reviewer: review the diff",
	}),
	task: Type.String({
		description:
			"One bounded task. Include goal, relevant paths, constraints, existing findings, and a completion criterion; assign checks explicitly. The worker sees none of this conversation.",
	}),
});

/** Run `fn` after every earlier call on the same queue has settled. */
function makeQueue() {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(fn: () => Promise<T>): Promise<T> => {
		const next = tail.then(fn);
		tail = next.catch(() => {});
		return next;
	};
}

export default function (pi: ExtensionAPI) {
	if (process.env[CHILD_ENV]) return;

	// coders share the working tree; dialogs share the screen
	const coderQueue = makeQueue();
	const askQueue = makeQueue();
	const isOn = () => pi.getActiveTools().includes(TOOL);
	const mainModels = loadMainModels();
	let pinning = false;
	// Subscription orca is pinned to; set on session start, changed only by Ctrl+L.
	let orcaProvider = nextOrcaProvider(undefined);

	/** Switch to orca's main model for `orcaProvider`; returns false when already on it or it is unavailable. */
	async function pinMainModel(ctx: ExtensionContext): Promise<boolean> {
		const main = mainModels.get(orcaProvider);
		const model = main && ctx.modelRegistry.find(main.provider, main.id);
		if (!main || !model) {
			ctx.ui.notify(`orca: main model for ${orcaProvider} not found; model is not pinned`, "warning");
			return false;
		}
		if (ctx.model?.provider === model.provider && ctx.model.id === model.id) return false;
		pinning = true;
		try {
			if (!(await pi.setModel(model))) {
				ctx.ui.notify(`orca: ${main.label} (${main.provider}/${main.id}) has no authentication`, "warning");
				return false;
			}
			return true;
		} finally {
			pinning = false;
		}
	}

	const usage = new SubscriptionUsage();
	let starts = 0;
	const hasMessages = (ctx: ExtensionContext) => ctx.sessionManager.getEntries().some((entry) => entry.type === "message");

	pi.on("session_start", async (_event, ctx) => {
		const start = ++starts;
		// Keep a resumed session's subscription.
		if (hasMessages(ctx) && ctx.model && mainModels.has(ctx.model.provider)) {
			orcaProvider = ctx.model.provider;
			if (isOn()) await pinMainModel(ctx);
			return;
		}
		orcaProvider = "anthropic";
		if (isOn()) await pinMainModel(ctx);
		// Check quota in the background so startup never waits on the network.
		void (async () => {
			const readings: Partial<Record<QuotaProvider, QuotaSnapshot>> = {};
			await Promise.all(QUOTA_PROVIDERS.map(async (provider) => {
				const snapshot = await usage.refresh(provider);
				if (snapshot) readings[provider] = snapshot;
			}));
			const preferred = defaultOrcaProvider(readings);
			// Skip if the session changed, the user switched or turned orca off, or the conversation started.
			if (start !== starts || preferred === orcaProvider || orcaProvider !== "anthropic" || !isOn() || hasMessages(ctx)) return;
			orcaProvider = preferred;
			if (await pinMainModel(ctx)) ctx.ui.notify(`orca: Claude quota is used up; using ${mainModels.get(preferred)?.label}`, "info");
		})().catch((error) => ctx.ui.notify(`orca: quota check failed: ${error instanceof Error ? error.message : String(error)}`, "warning"));
	});

	pi.on("model_select", async (_event, ctx) => {
		if (pinning || !isOn()) return;
		if (await pinMainModel(ctx)) {
			ctx.ui.notify("orca is on: use Ctrl+L to switch Claude/Codex orca, /orca-model to change the model, or /orca to turn it off before changing models.", "warning");
		}
	});

	pi.registerShortcut("ctrl+l", {
		description: "Orca on: switch Claude/Codex orca. Orca off: cycle scoped models",
		handler: async (ctx) => {
			if (isOn()) {
				const previous = orcaProvider;
				orcaProvider = nextOrcaProvider(orcaProvider);
				if (!(await pinMainModel(ctx)) && ctx.model?.provider !== orcaProvider) {
					orcaProvider = previous;
					return;
				}
				ctx.ui.notify(`orca: ${mainModels.get(orcaProvider)?.label}`, "info");
				return;
			}
			const scoped = ctx.getScopedModels();
			const cycle = scoped.length ? scoped : ctx.modelRegistry.getAvailable().map((model) => ({ model, thinkingLevel: undefined }));
			if (!cycle.length) return;
			const index = cycle.findIndex(({ model }) => model.provider === ctx.model?.provider && model.id === ctx.model?.id);
			const next = cycle[(index + 1) % cycle.length];
			if (!(await pi.setModel(next.model))) {
				ctx.ui.notify(`${modelName(next.model)} has no authentication`, "warning");
				return;
			}
			if (next.thinkingLevel) pi.setThinkingLevel(next.thinkingLevel);
		},
	});

	pi.registerTool({
		name: TOOL,
		label: "Delegate",
		description:
			"Delegate substantial, bounded work to a separate pi process. Adds worker context and reporting overhead; handle small tasks directly. Returns the worker's final report.",
		promptSnippet: "delegate: substantial bounded work for a scout, tester, coder, or reviewer",
		promptGuidelines: [
			"Keep design, judgment, and tightly coupled implementation in this session. Delegate on explicit request or for substantial, bounded tasks when isolation, parallelism, or reduced context outweigh coordination overhead.",
			"Use scout for substantial exploration with a specific question. Reuse its findings; inspect edit targets and verify critical claims rather than repeating the same investigation.",
			"Run focused checks directly with bounded output. Use tester for a substantial check batch; it reports commands, outcomes, and decisive failures.",
			"Use coder for well-specified, independently checkable changes, not merely based on line count. Keep design decisions here.",
			"Give each worker one goal, relevant paths, constraints, existing findings, a completion criterion, and a concrete correctness check with an explicit verification owner. Assign checks explicitly; the caller owns final verification. Send task-scoped context, not the full conversation.",
			"Request concise evidence, not full files or logs. Launch another worker only for a distinct question or missing evidence, not to restate the same task.",
			"Verify once after all changes are done, never per edit or per worker; reuse assigned check evidence rather than duplicating final checks. After fixing a failure, rerun only the failed checks.",
			"Never call reviewer on your own. Run it only when the user asks. When all requested work is done and the change is non-trivial, end with one line suggesting a review.",
			"Check coders' work with one `git diff` once all coders are done; never trust a summary alone.",
			"When a worker fails, diagnose missing context, environment, or capability first. Retry only after correcting the identified cause. Demonstrated capability failure returns the task to you, not another identical cheap attempt; take over after at most two failed attempts.",
			"Independent scout, tester, and reviewer calls can run in parallel. Coder calls run one at a time.",
		],
		parameters: DelegateParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const role: Role = ROLES[params.role];
			let header: string = params.role;
			const progress = (line: string) =>
				onUpdate?.({ content: [{ type: "text", text: `${header}: ${line}` }], details: undefined });

			const run = async () => {
				const { model, models, thinking } = await resolveOrcaModel(ctx, params.role);
				header = `${params.role} · ${modelName(model)} · ${thinking}`;
				return runChildPi({
					task: `${role.prompt}\n\nTask:\n${params.task}`,
					cwd: ctx.cwd,
					model: modelName(model),
					models,
					thinking,
					source: `orca:${params.role}`,
					parentSessionId: ctx.sessionManager.getSessionId(),
					tools: role.tools,
					signal,
					onLog: progress,
					onTool: (label) => label && progress(label),
					onText: () => {},
					onAsk: (req: AskRequest): Promise<AskAnswer> =>
						ctx.hasUI ? askQueue(() => showAskDialog(ctx.ui, req)) : Promise.resolve({ cancelled: true }),
				});
			};

			const { text, error, usage } = params.role === "coder" ? await coderQueue(run) : await run();
			const body = error ? `${header} failed: ${error}` : text || "(no output)";
			const output =
				body.length > MAX_OUTPUT_CHARS
					? `${body.slice(0, MAX_OUTPUT_CHARS)}\n\n[truncated: ${body.length - MAX_OUTPUT_CHARS} chars omitted]`
					: body;
			return { content: [{ type: "text", text: output }], details: undefined, usage, isError: !!error };
		},
	});

	pi.registerCommand("orca-model", {
		description: "Set orca's main model to the newest of a family, e.g. opus, fable, sonnet, gpt, sol",
		handler: async (args, ctx) => {
			const query = args.trim();
			if (!query) {
				const current = [...mainModels.values()].map((m) => `${m.label}: ${m.provider}/${m.id}`).join(", ");
				ctx.ui.notify(current, "info");
				return;
			}
			let candidates = latestOrcaModels(ctx.modelRegistry.getAvailable(), query);
			if (!candidates.length) {
				ctx.ui.notify(`orca: no model matches "${query}"`, "warning");
				return;
			}
			if (candidates.length > 1) {
				const sameLine = candidates.filter((m) => {
					const current = mainModels.get(m.provider);
					return current && orcaVariant(m.id) === orcaVariant(current.id);
				});
				if (sameLine.length) candidates = sameLine;
			}
			let chosen = candidates[0];
			if (candidates.length > 1) {
				const names = candidates.map(modelName);
				if (!ctx.hasUI) {
					ctx.ui.notify(`orca: "${query}" is ambiguous: ${names.join(", ")}`, "warning");
					return;
				}
				const picked = await ctx.ui.select("orca main model", names);
				if (picked === undefined) return;
				chosen = candidates[names.indexOf(picked)];
			}
			const main = mainModels.get(chosen.provider);
			if (!main) return;
			main.id = chosen.id;
			const overrides: Record<string, string> = {};
			for (const [provider, m] of mainModels) {
				if (m.id !== ORCA_MAIN_MODELS.get(provider)?.id) overrides[provider] = m.id;
			}
			writeFileSync(MODELS_FILE, `${JSON.stringify(overrides, null, "\t")}\n`);
			orcaProvider = chosen.provider;
			if (isOn()) await pinMainModel(ctx);
			ctx.ui.notify(`orca: ${main.label} main → ${main.provider}/${main.id}${isOn() ? "" : " (applies when orca is on)"}`, "info");
		},
	});

	pi.registerCommand("orca", {
		description: "Toggle orca delegation (the delegate tool)",
		handler: async (_args, ctx) => {
			const active = pi.getActiveTools();
			const on = active.includes(TOOL);
			pi.setActiveTools(on ? active.filter((t) => t !== TOOL) : [...active, TOOL]);
			if (!on) {
				if (ctx.model && mainModels.has(ctx.model.provider)) orcaProvider = ctx.model.provider;
				await pinMainModel(ctx);
			}
			ctx.ui.notify(on ? "orca off: model changes allowed" : `orca on: ${mainModels.get(orcaProvider)?.label} orca`, "info");
		},
	});
}
