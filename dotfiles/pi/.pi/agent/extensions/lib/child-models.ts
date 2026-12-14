import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ModelTier = "cheap" | "balanced" | "strongest";
export type ChildModels = Record<ModelTier, string>;

export const CHILD_MODELS_ENV = "PI_CHILD_MODELS";

const PRESETS = new Map<string, ChildModels>([
	["anthropic", {
		cheap: "anthropic/claude-haiku-5-5",
		balanced: "anthropic/claude-sonnet-5-5",
		strongest: "anthropic/claude-opus-5-5",
	}],
	["openai-codex", {
		cheap: "openai-codex/gpt-6-luna",
		balanced: "openai-codex/gpt-6.1-terra",
		strongest: "openai-codex/gpt-6.2-sol",
	}],
	["tokensbd", {
		cheap: "tokensbd/claude-haiku-5-5",
		balanced: "tokensbd/deepseek-ai/deepseek-v4.1-flash-1017",
		strongest: "tokensbd/openai/gpt-6-luna",
	}],
]);

interface ChildModelContext {
	model: ExtensionContext["model"];
	modelRegistry: Pick<ExtensionContext["modelRegistry"], "find" | "getAvailable" | "hasConfiguredAuth">;
	sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId">;
	hasUI: boolean;
	ui: Pick<ExtensionContext["ui"], "select">;
}

interface SessionModels {
	id: string;
	models?: ChildModels;
	pending?: Promise<ChildModels>;
}

declare global {
	var __setthemacupChildModels: WeakMap<ChildModelContext["sessionManager"], SessionModels> | undefined;
}

// Pi loads each extension with jiti moduleCache:false; the picker must still be shared.
const sessions = (globalThis.__setthemacupChildModels ??= new WeakMap());

export function modelName(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

function providerOf(name: string): string {
	const slash = name.indexOf("/");
	if (slash <= 0 || slash === name.length - 1) throw new Error(`Invalid child model: ${name}`);
	return name.slice(0, slash);
}

function inheritedModels(raw: string): ChildModels {
	const value: unknown = JSON.parse(raw);
	if (
		typeof value !== "object" || value === null ||
		!("cheap" in value) || typeof value.cheap !== "string" ||
		!("balanced" in value) || typeof value.balanced !== "string" ||
		!("strongest" in value) || typeof value.strongest !== "string"
	) {
		throw new Error("Invalid inherited child model routing");
	}
	const provider = providerOf(value.cheap);
	if (providerOf(value.balanced) !== provider || providerOf(value.strongest) !== provider) {
		throw new Error("Inherited child models must use the same provider");
	}
	return { cheap: value.cheap, balanced: value.balanced, strongest: value.strongest };
}

export function childModelEnv(models: ChildModels): Record<string, string> {
	return {
		[CHILD_MODELS_ENV]: JSON.stringify(models),
		PI_CHILD_CHEAP_MODEL: models.cheap,
		PI_CHILD_BALANCED_MODEL: models.balanced,
		PI_CHILD_STRONGEST_MODEL: models.strongest,
	};
}

async function chooseModels(ctx: ChildModelContext): Promise<ChildModels> {
	const available = ctx.modelRegistry.getAvailable();
	const providers = [...new Set(available.map((model) => model.provider))].sort();
	if (providers.length === 0) throw new Error("No authenticated providers available for child models");
	const provider = await ctx.ui.select("Child model provider (this session only)", providers);
	if (provider === undefined) throw new Error("Child model selection cancelled");
	const models = available.filter((model) => model.provider === provider).map(modelName).sort();
	const cheap = await ctx.ui.select("Cheap child model (scout, tester, spawn, commit, recap)", models);
	if (cheap === undefined) throw new Error("Child model selection cancelled");
	const balanced = await ctx.ui.select("Balanced child model (coder, reviewer, pr, css-audit)", models);
	if (balanced === undefined) throw new Error("Child model selection cancelled");
	const strongest = await ctx.ui.select("Strongest child model (pr-check, review)", models);
	if (strongest === undefined) throw new Error("Child model selection cancelled");
	return { cheap, balanced, strongest };
}

async function sessionModels(ctx: ChildModelContext, allowPrompt: boolean): Promise<ChildModels> {
	const id = ctx.sessionManager.getSessionId();
	let state = sessions.get(ctx.sessionManager);
	if (!state || state.id !== id) {
		state = { id };
		sessions.set(ctx.sessionManager, state);
	}
	if (state.models) return state.models;
	if (!allowPrompt || !ctx.hasUI) {
		throw new Error("Child models need a session selection; run /spawn or /recap with an interactive UI first");
	}
	const current = state;
	current.pending ??= chooseModels(ctx).then((models) => {
		current.models = models;
		return models;
	}).finally(() => {
		current.pending = undefined;
	});
	return current.pending;
}

export async function resolveChildModel(
	ctx: ChildModelContext,
	tier: ModelTier,
	allowPrompt = true,
): Promise<{ model: Model<Api>; models: ChildModels }> {
	const inherited = process.env[CHILD_MODELS_ENV];
	if (!ctx.model && inherited === undefined) throw new Error("No session model selected for child routing");
	const preset = ctx.model ? PRESETS.get(ctx.model.provider) : undefined;
	const models = inherited !== undefined
		? inheritedModels(inherited)
		: preset ?? await sessionModels(ctx, allowPrompt);
	const name = models[tier];
	const provider = providerOf(name);
	const model = ctx.modelRegistry.find(provider, name.slice(provider.length + 1));
	if (!model) throw new Error(`Child model ${name} is not available`);
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		throw new Error(`Child model ${name} has no configured authentication`);
	}
	return { model, models };
}
