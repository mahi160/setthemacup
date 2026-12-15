import { resolveChildModel } from "./child-models.ts";
import { DEFAULT_POLICY, type Policy, type OrcaRole, PROVIDERS } from "./providers.ts";
export type { OrcaRole } from "./providers.ts";
import { classifyError } from "./provider-errors.ts";
import { type QuotaProvider, type QuotaSnapshot, quotaExhausted } from "./subscription-usage.mts";

/** Subscription orca offers (after asking) when one hits its quota; tokens.bd is pay-per-use, so never. */
export const SWITCH_PROVIDERS = new Map<string, string>([["anthropic", "openai-codex"], ["openai-codex", "anthropic"]]);

/** Heuristic: a provider error that means the subscription's usage or rate limit was hit. */
export function isLimitError(message: string): boolean {
	const kind = classifyError("error", message);
	return kind === "quota" || kind === "rate_limit";
}

export const POLICIES = new Map<string, Policy>([...PROVIDERS].map(([name, defaults]) => [name, defaults.policy]));

/** Disabled providers stay explicitly pinnable but are skipped by the cycle. */
export const ORCA_MAIN_MODELS = new Map([...PROVIDERS].map(([name, defaults]) => [name, defaults.main]));

const VERSION = /^\d+(\.\d+)*$/;

/** The non-numeric id tokens, e.g. gpt-6.1-sol -> gpt-sol; identifies a model line across versions. */
export function orcaVariant(id: string): string {
	return id.split("-").filter((token) => !VERSION.test(token)).join("-");
}

function idVersion(id: string): number[] {
	return id.split("-").filter((token) => VERSION.test(token)).flatMap((token) => token.split(".").map(Number));
}

function compareVersions(a: number[], b: number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff) return diff;
	}
	return 0;
}

/** Newest-version orca-provider models whose id tokens contain every query token (an exact id wins); dated snapshots are skipped. */
export function latestOrcaModels<M extends { provider: string; id: string }>(models: M[], query: string): M[] {
	const pool = models.filter((m) => ORCA_MAIN_MODELS.has(m.provider) && !m.id.split("-").some((token) => /^\d{8}$/.test(token)));
	const wanted = query.trim().toLowerCase();
	const exact = pool.filter((m) => m.id.toLowerCase() === wanted);
	if (exact.length) return exact;
	const tokens = wanted.split(/[\s-]+/).filter(Boolean);
	const matches = pool.filter((m) => {
		const idTokens = m.id.toLowerCase().split("-");
		return tokens.every((token) => idTokens.includes(token));
	});
	let best: number[] = [];
	for (const m of matches) if (compareVersions(idVersion(m.id), best) > 0) best = idVersion(m.id);
	return matches.filter((m) => compareVersions(idVersion(m.id), best) === 0);
}

/** New sessions start on Claude unless its 5h or 7d quota is used up and Codex still has quota. */
export function defaultOrcaProvider(readings: Partial<Record<QuotaProvider, QuotaSnapshot>>, now = Date.now()): QuotaProvider {
	const out = (provider: QuotaProvider) => quotaExhausted(readings[provider], "5h", now) || quotaExhausted(readings[provider], "7d", now);
	const codexUsable = !ORCA_MAIN_MODELS.get("openai-codex")?.disabled && !out("openai-codex");
	return out("anthropic") && codexUsable ? "openai-codex" : "anthropic";
}

/** The next orca subscription in ORCA_MAIN_MODELS order, skipping disabled ones. */
export function nextOrcaProvider(provider: string | undefined): string {
	const providers = [...ORCA_MAIN_MODELS].filter(([, main]) => !main.disabled).map(([name]) => name);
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
