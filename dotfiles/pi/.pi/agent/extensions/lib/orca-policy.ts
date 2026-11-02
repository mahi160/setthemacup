import { type ModelTier, resolveChildModel } from "./child-models.ts";

export type OrcaRole = "scout" | "tester" | "coder" | "reviewer";

interface RolePolicy {
	tier: ModelTier;
	thinking: "low" | "medium" | "high";
}

type Policy = Record<OrcaRole, RolePolicy>;

const DEFAULT_POLICY: Policy = {
	scout: { tier: "cheap", thinking: "low" },
	tester: { tier: "cheap", thinking: "low" },
	coder: { tier: "balanced", thinking: "medium" },
	reviewer: { tier: "balanced", thinking: "high" },
};

const POLICIES = new Map<string, Policy>([
	["anthropic", {
		scout: { tier: "cheap", thinking: "low" },
		tester: { tier: "cheap", thinking: "low" },
		coder: { tier: "balanced", thinking: "medium" },
		reviewer: { tier: "balanced", thinking: "high" },
	}],
	["openai-codex", {
		scout: { tier: "cheap", thinking: "low" },
		tester: { tier: "cheap", thinking: "low" },
		coder: { tier: "strongest", thinking: "medium" },
		reviewer: { tier: "strongest", thinking: "high" },
	}],
]);

/** Main-session (orchestrator) model per subscription while orca is on; Ctrl+L switches between them. */
export const ORCA_MAIN_MODELS = new Map<string, { provider: string; id: string; label: string }>([
	["openai-codex", { provider: "openai-codex", id: "gpt-6.1-sol", label: "Codex" }],
	["anthropic", { provider: "anthropic", id: "claude-opus-5-5", label: "Claude" }],
]);

/** The other orca subscription, in ORCA_MAIN_MODELS order. */
export function nextOrcaProvider(provider: string | undefined): string {
	const providers = [...ORCA_MAIN_MODELS.keys()];
	const index = provider === undefined ? -1 : providers.indexOf(provider);
	return providers[(index + 1) % providers.length];
}

export async function resolveOrcaModel(ctx: Parameters<typeof resolveChildModel>[0], role: OrcaRole) {
	const provider = ctx.model?.provider;
	const policy = provider === undefined ? DEFAULT_POLICY : POLICIES.get(provider) ?? DEFAULT_POLICY;
	const { tier, thinking } = policy[role];
	const resolved = await resolveChildModel(ctx, tier);
	if (provider !== undefined && POLICIES.has(provider) && resolved.model.provider !== provider) {
		throw new Error(`Orca worker must stay on ${provider}; resolved ${resolved.model.provider}`);
	}
	return { ...resolved, thinking };
}
