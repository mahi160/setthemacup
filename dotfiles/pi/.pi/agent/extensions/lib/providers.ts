export type ModelTier = "cheap" | "balanced" | "strongest";
export type ChildModels = Record<ModelTier, string>;
export type OrcaRole = "scout" | "tester" | "coder" | "reviewer";
type RolePolicy = { tier: ModelTier; thinking: "low" | "medium" | "high" };
export type Policy = Record<OrcaRole, RolePolicy>;

export const DEFAULT_POLICY: Policy = {
	scout: { tier: "cheap", thinking: "low" },
	tester: { tier: "cheap", thinking: "low" },
	coder: { tier: "balanced", thinking: "medium" },
	reviewer: { tier: "balanced", thinking: "high" },
};

interface ProviderDefaults {
	main: { provider: string; id: string; label: string; disabled?: boolean };
	children: ChildModels;
	policy: Policy;
}

export const PROVIDERS = new Map<string, ProviderDefaults>([
	["openai-codex", {
		main: { provider: "openai-codex", id: "gpt-6.2-sol", label: "Codex" },
		children: {
			cheap: "openai-codex/gpt-6-luna",
			balanced: "openai-codex/gpt-6.1-terra",
			strongest: "openai-codex/gpt-6.2-sol",
		},
		policy: { ...DEFAULT_POLICY, reviewer: { tier: "strongest", thinking: "high" } },
	}],
	["anthropic", {
		main: { provider: "anthropic", id: "claude-sonnet-5-6", label: "Claude" },
		children: {
			cheap: "anthropic/claude-haiku-5-5",
			balanced: "anthropic/claude-sonnet-5-6",
			strongest: "anthropic/claude-opus-5-6",
		},
		policy: {
			...DEFAULT_POLICY,
			scout: { tier: "cheap", thinking: "medium" },
			tester: { tier: "cheap", thinking: "medium" },
			reviewer: { tier: "strongest", thinking: "medium" },
		},
	}],
	["tokensbd", {
		main: { provider: "tokensbd", id: "openai/gpt-6-luna", label: "tokens.bd GPT-6 Luna" },
		children: {
			cheap: "tokensbd/claude-haiku-5-5",
			balanced: "tokensbd/deepseek-ai/deepseek-v4.1-flash-1017",
			strongest: "tokensbd/openai/gpt-6-luna",
		},
		policy: {
			...DEFAULT_POLICY,
			// Pay-per-use: every role runs at low effort.
			coder: { tier: "strongest", thinking: "low" },
			reviewer: { tier: "strongest", thinking: "low" },
		},
	}],
]);
