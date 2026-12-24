/**
 * pi-orca: the main session (orchestrator) keeps every tool and gains `delegate`, which hands one
 * self-contained subtask to a child pi. Each role has a provider-specific model tier and thinking
 * level, plus a fixed tool set (no router model in between, see docs/adr/0007).
 *
 * On by default. `/orca` toggles the `delegate` tool (and the prompt guidelines that come with it).
 * While on, the main session is pinned to orca's main model for one subscription (ORCA_MAIN_MODELS,
 * overridable per subscription with `/orca-model <family>`, saved in orca.json);
 * Fresh launches follow the configured subscription; /new and resumed sessions keep their provider.
 * Orca asks before switching subscriptions, whether quota is exhausted at startup or a run hits a limit.
 * A "no" is remembered for the session. Workers stay on the session's subscription; tokens.bd is never offered.
 * Ctrl+L cycles the logged-in orca subscriptions (Claude, Codex, tokens.bd). Other model changes require turning orca off;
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
import { defaultOrcaProvider, isLimitError, latestOrcaModels, nextOrcaProvider, ORCA_MAIN_MODELS, type OrcaRole, orcaVariant, resolveOrcaModel, SWITCH_PROVIDERS } from "../lib/orca-policy.ts";
import { isQuotaProvider, QUOTA_PROVIDERS, type QuotaProvider, type QuotaSnapshot, quotaExhausted, SubscriptionUsage } from "../lib/subscription-usage.mts";

const TOOL = "delegate";
const MAX_OUTPUT_CHARS = 20_000;
const MODELS_FILE = join(getAgentDir(), "orca.json");
// /new reloads extension modules; a one-shot process-local handoff survives that replacement.
const NEW_PROVIDER_ENV = "PI_ORCA_NEW_PROVIDER";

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
	skipMcpAndSkills?: boolean;
	prompt: string;
}

const ROLES = {
	scout: {
		skipMcpAndSkills: true,
		tools: "read,grep,find,ls",
		prompt: `Read-only investigation. Do not modify files.
Answer only the bounded question in the task; stop once the requested evidence is collected.
Return file paths with line numbers, relevant signatures or short snippets, and direct answers. Return only the evidence the caller needs to decide.
No process narration. If evidence is missing, say so instead of guessing.`,
	},
	tester: {
		skipMcpAndSkills: true,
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

	pi.registerFlag("orca-off", { type: "boolean", default: false, description: "Start without Orca model pinning or delegation (preserves --model)" });

	// coders share the working tree; dialogs share the screen
	const coderQueue = makeQueue();
	const askQueue = makeQueue();
	const isOn = () => pi.getActiveTools().includes(TOOL);
	const mainModels = loadMainModels();
	let pinning = false;
	const compactionNotices = new Set<string>();
	// Subscription orca is pinned to; set on session start, changed only by Ctrl+L.
	let orcaProvider = nextOrcaProvider(undefined);
	// Models picked from CellPi, for this session only; /orca-model saves its own in orca.json.
	const phonePicks = new Map<string, string>();
	let phonePick: string | undefined;
	pi.events.on("cellpi:model", (event) => {
		phonePick = typeof event === "object" && event !== null && "ref" in event && typeof event.ref === "string" ? event.ref : undefined;
	});

	/** Commit the provider only after selecting its model successfully. */
	async function pinMainModel(ctx: ExtensionContext, provider = orcaProvider, id = phonePicks.get(provider) ?? mainModels.get(provider)?.id): Promise<"changed" | "unchanged" | "failed"> {
		const main = mainModels.get(provider);
		const model = main && id && ctx.modelRegistry.find(main.provider, id);
		if (!main || !model) {
			ctx.ui.notify(`orca: main model for ${provider} not found; model is not pinned`, "warning");
			return "failed";
		}
		const unchanged = ctx.model?.provider === model.provider && ctx.model.id === model.id;
		pinning = true;
		try {
			if (!unchanged && !(await pi.setModel(model))) {
				ctx.ui.notify(`orca: ${main.label} (${main.provider}/${main.id}) has no authentication`, "warning");
				return "failed";
			}
			orcaProvider = provider;
			const compaction = pi.getSettings().compaction;
			const key = `${model.provider}/${model.id}`;
			if (compaction?.enabled !== false && !compaction?.modelOverrides?.[key] && !compactionNotices.has(key)) {
				compactionNotices.add(key);
				ctx.ui.notify(`orca: ${key} uses global compaction defaults (reserve ${compaction?.reserveTokens ?? 16384}, keep recent ${compaction?.keepRecentTokens ?? 20000}); no exact model override`, "info");
			}
			return unchanged ? "unchanged" : "changed";
		} catch (error) {
			ctx.ui.notify(`orca: model switch failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
			return "failed";
		} finally {
			pinning = false;
		}
	}

	const usage = new SubscriptionUsage();
	let starts = 0;
	const hasMessages = (ctx: ExtensionContext) => ctx.sessionManager.getEntries().some((entry) => entry.type === "message");
	const label = (provider: string) => mainModels.get(provider)?.label ?? provider;
	/** A subscription is usable when its main model has authentication. */
	const usable = (ctx: ExtensionContext) => {
		const available = ctx.modelRegistry.getAvailable();
		return (provider: string) => {
			const main = mainModels.get(provider);
			return !!main && available.some((model) => model.provider === main.provider && model.id === main.id);
		};
	};
	const outOfQuota = async (provider: string) => {
		if (!isQuotaProvider(provider)) return false;
		const snapshot = await usage.refresh(provider);
		return quotaExhausted(snapshot, "5h") || quotaExhausted(snapshot, "7d");
	};
	// Subscriptions the user said "no" to leaving this session.
	const declined = new Set<string>();
	let lastError: string | undefined;

	/** Ask (at most once per session) whether the session may move from `from` to the first switch subscription with quota left; returns it on yes. */
	async function offerSwitch(ctx: ExtensionContext, from: string, title: string, body: string): Promise<string | undefined> {
		const ok = usable(ctx);
		const targets = (SWITCH_PROVIDERS.get(from) ?? []).filter((provider) => !ORCA_MAIN_MODELS.get(provider)?.disabled && ok(provider));
		if (!targets.length || !ctx.hasUI || declined.has(from)) return;
		let to: string | undefined;
		for (const provider of targets) {
			if (!(await outOfQuota(provider))) {
				to = provider;
				break;
			}
		}
		if (!to) {
			ctx.ui.notify(`orca: ${[from, ...targets].map(label).join(", ")} are all out of quota`, "warning");
			return;
		}
		const yes = await askQueue(() => ctx.ui.confirm(title, body.replaceAll("{to}", label(to))));
		if (!yes) declined.add(from);
		return yes ? to : undefined;
	}

	pi.on("session_shutdown", (event) => {
		++starts; // Invalidate any quota check still running against the old session.
		delete process.env[NEW_PROVIDER_ENV];
		if (event.reason === "new" && isOn()) process.env[NEW_PROVIDER_ENV] = orcaProvider;
	});

	pi.on("session_start", async (event, ctx) => {
		const inherited = event.reason === "new" ? process.env[NEW_PROVIDER_ENV] : undefined;
		delete process.env[NEW_PROVIDER_ENV];
		const start = ++starts;
		declined.clear();
		lastError = undefined;
		if (pi.getFlag("orca-off")) {
			pi.setActiveTools(pi.getActiveTools().filter((tool) => tool !== TOOL));
			return;
		}
		if (inherited && mainModels.has(inherited)) {
			orcaProvider = inherited;
			if (isOn()) await pinMainModel(ctx);
			return;
		}
		// Keep a resumed session's subscription.
		if (hasMessages(ctx) && ctx.model && mainModels.has(ctx.model.provider)) {
			orcaProvider = ctx.model.provider;
			if (isOn()) await pinMainModel(ctx);
			return;
		}
		orcaProvider = ctx.model?.provider ?? orcaProvider;
		const configured = pi.getSettings().defaultProvider;
		const preferred = configured && isQuotaProvider(configured) && !ORCA_MAIN_MODELS.get(configured)?.disabled
			? configured : "anthropic";
		// Not logged in there: Claude, then Codex, then tokens.bd.
		const ok = usable(ctx);
		const primary = ok(preferred) ? preferred : nextOrcaProvider(undefined, ok);
		if (isOn()) await pinMainModel(ctx, primary);
		if (!isQuotaProvider(primary)) return;
		// Check quota in the background so startup never waits on the network.
		void (async () => {
			const readings: Partial<Record<QuotaProvider, QuotaSnapshot>> = {};
			await Promise.all(QUOTA_PROVIDERS.map(async (provider) => {
				const snapshot = await usage.refresh(provider);
				if (snapshot) readings[provider] = snapshot;
			}));
			const alternate = defaultOrcaProvider(primary, readings, undefined, usable(ctx));
			// Skip if the session changed, the user switched or turned orca off, or the conversation started.
			const stale = () => start !== starts || orcaProvider !== primary || !isOn() || hasMessages(ctx);
			if (alternate === primary || stale()) return;
			const to = await offerSwitch(ctx, primary, `orca: ${label(primary)} quota is used up`, "Switch this session to {to}?");
			if (!to || stale()) return;
			await pinMainModel(ctx, to);
		})().catch((error) => ctx.ui.notify(`orca: quota check failed: ${error instanceof Error ? error.message : String(error)}`, "warning"));
	});

	// agent_end can fire before pi's own retry; act only once the run has settled.
	pi.on("agent_end", async (event) => {
		const reply = event.messages.findLast((message) => message.role === "assistant");
		lastError = reply?.role === "assistant" && reply.stopReason === "error" ? reply.errorMessage : undefined;
	});

	pi.on("agent_settled", async (event, ctx) => {
		const error = lastError;
		lastError = undefined;
		if (event.aborted || !error || !isLimitError(error) || !isOn() || ctx.model?.provider !== orcaProvider) return;
		const from = orcaProvider;
		const to = await offerSwitch(ctx, from, `orca: ${label(from)} hit a usage limit`, `${error}\n\nSwitch this session to {to} and continue?`);
		if (!to || orcaProvider !== from) return;
		if (await pinMainModel(ctx, to) === "failed") return;
		pi.sendUserMessage("Continue where you left off.");
	});

	pi.on("model_select", async (event, ctx) => {
		if (pinning || !isOn()) return;
		const picked = phonePick;
		phonePick = undefined;
		if (picked && event.model && picked === `${event.model.provider}/${event.model.id}` && mainModels.has(event.model.provider)) {
			orcaProvider = event.model.provider;
			phonePicks.set(orcaProvider, event.model.id);
			return;
		}
		if (await pinMainModel(ctx) === "changed") {
			ctx.ui.notify("orca is on: use Ctrl+L to switch orca subscription, /orca-model to change the model, or /orca to turn it off before changing models.", "warning");
		}
	});

	pi.registerShortcut("ctrl+l", {
		description: "Orca on: switch orca subscription. Orca off: cycle scoped models",
		handler: async (ctx) => {
			if (isOn()) {
				if (await pinMainModel(ctx, nextOrcaProvider(orcaProvider, usable(ctx))) === "failed") return;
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
			"Use scout for bounded evidence collection; reuse its findings instead of repeating the investigation.",
			"Run focused checks directly with bounded output. Use tester for a substantial check batch; it reports commands, outcomes, and decisive failures.",
			"Use coder for well-specified, independently checkable changes, not merely based on line count. Keep design decisions here.",
			"Give each worker one goal, relevant paths, constraints, existing findings, a completion criterion, and a concrete correctness check with an explicit verification owner. Assign checks explicitly; the caller owns final verification. Send task-scoped context, not the full conversation.",
			"Request concise evidence, not full files or logs. Launch another worker only for a distinct question or missing evidence, not to restate the same task.",
			"Reuse assigned check evidence; perform additional verification when changed code or unresolved risk warrants it, including debugging and test-first work.",
			"Call reviewer only when the user asks; do not append routine review suggestions.",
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
					skipMcpAndSkills: role.skipMcpAndSkills,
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
		description: "Set orca's main model by family (e.g. opus, sonnet, sol), or use reset to restore defaults",
		handler: async (args, ctx) => {
			const query = args.trim();
			if (query === "reset") {
				const on = isOn();
				if (on && await pinMainModel(ctx, orcaProvider, ORCA_MAIN_MODELS.get(orcaProvider)?.id) === "failed") return;
				for (const [provider, main] of ORCA_MAIN_MODELS) mainModels.set(provider, { ...main });
				phonePicks.clear();
				try {
					writeFileSync(MODELS_FILE, "{}\n");
				} catch (error) {
					ctx.ui.notify(`orca: session defaults applied but could not be saved: ${error instanceof Error ? error.message : String(error)}`, "warning");
					return;
				}
				ctx.ui.notify(`orca: restored default main models${on ? "" : " (applies when orca is on)"}`, "info");
				return;
			}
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
			if (candidates.length > 1 && !candidates.every((model) => model.id.toLowerCase() === query.toLowerCase())) {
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
			if (isOn() && await pinMainModel(ctx, chosen.provider, chosen.id) === "failed") return;
			main.id = chosen.id;
			phonePicks.delete(chosen.provider);
			const overrides: Record<string, string> = {};
			for (const [provider, m] of mainModels) {
				if (m.id !== ORCA_MAIN_MODELS.get(provider)?.id) overrides[provider] = m.id;
			}
			try {
				writeFileSync(MODELS_FILE, `${JSON.stringify(overrides, null, "\t")}\n`);
			} catch (error) {
				ctx.ui.notify(`orca: session choice applied but could not be saved: ${error instanceof Error ? error.message : String(error)}`, "warning");
				return;
			}
			if (!isOn()) orcaProvider = chosen.provider;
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
				const provider = ctx.model && mainModels.has(ctx.model.provider) ? ctx.model.provider : orcaProvider;
				if (await pinMainModel(ctx, provider) === "failed") {
					pi.setActiveTools(active);
					return;
				}
			}
			ctx.ui.notify(on ? "orca off: model changes allowed" : `orca on: ${mainModels.get(orcaProvider)?.label} orca`, "info");
		},
	});
}
