import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const FRESH_MS = 5 * 60_000;
export const MAX_AGE_MS = 15 * 60_000;
export const PROVIDER_ICONS: Readonly<Record<string, string>> = {
	anthropic: "\uec82", // nf-cod-claude
	"openai-codex": "\uec81", // nf-cod-openai
	openai: "\uec81",
};
export const QUOTA_PROVIDERS = ["openai-codex", "anthropic"] as const;
export type QuotaProvider = (typeof QUOTA_PROVIDERS)[number];
export type QuotaLabel = "5h" | "7d";
export type QuotaTone = "success" | "warning" | "error" | "dim";
export interface QuotaWindow {
	label: QuotaLabel;
	remaining: number;
}
export interface QuotaSnapshot {
	fetchedAt: number;
	windows?: QuotaWindow[];
}
interface CacheEntry extends QuotaSnapshot {
	identity: string;
	retryAt: number;
	failures: number;
}
interface OAuthAccess {
	access: string;
	refresh: string;
	expires: number;
	accountId?: string;
}

// Direct-token OpenAI OAuth cannot read the legacy Codex quota endpoint.
export function isQuotaProvider(provider: string): provider is QuotaProvider {
	return provider === "anthropic" || provider === "openai-codex";
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function percentage(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
		throw new Error("Invalid quota percentage");
	}
	return value;
}

export function parseUsage(provider: QuotaProvider, data: unknown): QuotaWindow[] {
	if (!record(data)) throw new Error("Invalid quota response");
	const windows: QuotaWindow[] = [];
	if (provider === "anthropic") {
		if (!("five_hour" in data) && !("seven_day" in data)) throw new Error("Missing quota windows");
		for (const [key, label] of [["five_hour", "5h"], ["seven_day", "7d"]] as const) {
			const window = data[key];
			if (window == null) continue;
			if (!record(window)) throw new Error("Invalid quota window");
			windows.push({ label, remaining: 100 - percentage(window.utilization) });
		}
	} else {
		if (!("rate_limit" in data)) throw new Error("Missing quota windows");
		const limits = data.rate_limit;
		if (limits == null) return windows;
		if (!record(limits)) throw new Error("Invalid quota windows");
		for (const key of ["primary_window", "secondary_window"]) {
			const window = limits[key];
			if (window == null) continue;
			if (!record(window)) throw new Error("Invalid quota window");
			const duration = window.limit_window_seconds;
			const label = duration === 18_000 ? "5h" : duration === 604_800 ? "7d" : undefined;
			if (label) windows.push({ label, remaining: 100 - percentage(window.used_percent) });
		}
	}
	return windows.sort((a, b) => a.label.localeCompare(b.label));
}

export function quotaParts(snapshot: QuotaSnapshot | undefined, now = Date.now()) {
	const age = snapshot ? now - snapshot.fetchedAt : Infinity;
	const stale = age >= FRESH_MS;
	const windows: QuotaWindow[] = snapshot?.windows ?? [{ label: "5h", remaining: 0 }, { label: "7d", remaining: 0 }];
	return windows.map(({ label, remaining }) => {
		const available = snapshot?.windows !== undefined && age < MAX_AGE_MS;
		const tone: QuotaTone = !available || stale ? "dim" : remaining > 40 ? "success" : remaining > 20 ? "warning" : "error";
		return { label, text: available ? `${Math.round(100 - remaining)}%${stale ? "~" : ""}` : "—", tone };
	});
}

/** True when a reading that has not expired shows `label` fully used. */
export function quotaExhausted(snapshot: QuotaSnapshot | undefined, label: QuotaLabel, now = Date.now()): boolean {
	if (!snapshot || now - snapshot.fetchedAt >= MAX_AGE_MS) return false;
	return snapshot.windows?.some((window) => window.label === label && window.remaining <= 0) ?? false;
}

function cacheEntry(value: unknown): value is CacheEntry {
	return record(value) && typeof value.identity === "string" &&
		typeof value.fetchedAt === "number" && Number.isFinite(value.fetchedAt) && value.fetchedAt >= 0 &&
		typeof value.retryAt === "number" && Number.isFinite(value.retryAt) &&
		typeof value.failures === "number" && Number.isInteger(value.failures) && value.failures >= 0 &&
		(value.windows === undefined || (Array.isArray(value.windows) && value.windows.every((window: unknown) =>
			record(window) && (window.label === "5h" || window.label === "7d") &&
			typeof window.remaining === "number" && Number.isFinite(window.remaining) && window.remaining >= 0 && window.remaining <= 100)));
}

async function readJson(path: string): Promise<unknown> {
	return JSON.parse(await readFile(path, "utf8"));
}

export class SubscriptionUsage {
	private readonly authPath: string;
	private readonly cacheDir: string;
	private readonly fetcher: typeof fetch;
	private readonly now: () => number;

	constructor(options: { home?: string; authPath?: string; cacheDir?: string; fetcher?: typeof fetch; now?: () => number } = {}) {
		const home = options.home ?? homedir();
		this.authPath = options.authPath ?? join(process.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent"), "auth.json");
		this.cacheDir = options.cacheDir ?? join(home, ".cache", "setthemacup", "pi-usage");
		this.fetcher = options.fetcher ?? fetch;
		this.now = options.now ?? Date.now;
	}

	private async credential(provider: QuotaProvider): Promise<OAuthAccess | undefined> {
		const auth = await readJson(this.authPath);
		const value = record(auth) ? auth[provider] : undefined;
		if (!record(value) || value.type !== "oauth" || typeof value.access !== "string" || !value.access ||
			typeof value.refresh !== "string" || !value.refresh || typeof value.expires !== "number" || !Number.isFinite(value.expires)) return;
		return {
			access: value.access, refresh: value.refresh, expires: value.expires,
			...(typeof value.accountId === "string" ? { accountId: value.accountId } : {}),
		};
	}

	private async cached(path: string, identity: string): Promise<CacheEntry | undefined> {
		try {
			const entry = await readJson(path);
			if (cacheEntry(entry) && entry.identity === identity && entry.fetchedAt <= this.now()) return entry;
		} catch { /* Missing or invalid caches are rebuilt. */ }
	}

	private async save(path: string, entry: CacheEntry) {
		const temporary = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(entry), { mode: 0o600, flag: "wx" });
			await rename(temporary, path);
		} finally {
			await unlink(temporary).catch(() => {});
		}
	}

	async refresh(provider: QuotaProvider, signal?: AbortSignal): Promise<QuotaSnapshot | undefined> {
		let previous: CacheEntry | undefined;
		try {
			const credential = await this.credential(provider);
			if (!credential) return;
			// Bind cache entries to this login without persisting credentials or account identifiers.
			const identity = createHash("sha256").update(`${this.authPath}\0${credential.refresh}`).digest("hex");
			const path = join(this.cacheDir, `${provider}-${createHash("sha256").update(this.authPath).digest("hex").slice(0, 16)}.json`);
			previous = await this.cached(path, identity);
			if (previous && previous.retryAt > this.now()) return previous;
			// Pi owns refresh-token rotation; status readers never write auth.json.
			if (credential.expires <= this.now() || signal?.aborted) return previous ?? { fetchedAt: 0 };
			await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
			const lockPath = `${path}.lock`;
			let lock: FileHandle;
			try {
				lock = await open(lockPath, "wx", 0o600);
			} catch (error) {
				if (!record(error) || error.code !== "EEXIST") throw error;
				const info = await stat(lockPath).catch(() => undefined);
				if (info && Date.now() - info.mtimeMs > 30_000) await unlink(lockPath).catch(() => {});
				return previous ?? { fetchedAt: 0 };
			}
			try {
				// Another process may have finished between our cache read and lock acquisition.
				previous = await this.cached(path, identity);
				if (previous && previous.retryAt > this.now()) return previous;
				let entry: CacheEntry;
				let retryAfter = 0;
				try {
					const headers: Record<string, string> = { Authorization: `Bearer ${credential.access}`, Accept: "application/json" };
					if (provider === "anthropic") headers["anthropic-beta"] = "oauth-2025-04-20";
					else if (credential.accountId) headers["ChatGPT-Account-Id"] = credential.accountId;
					const timeout = AbortSignal.timeout(5000);
					const response = await this.fetcher(provider === "anthropic" ? "https://api.anthropic.com/api/oauth/usage" : "https://chatgpt.com/backend-api/wham/usage", {
						headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
					});
					if (!response.ok) {
						const retry = response.headers.get("retry-after");
						if (retry) retryAfter = /^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - this.now());
						throw new Error("Quota request failed");
					}
					const windows = parseUsage(provider, await response.json());
					entry = { identity, fetchedAt: this.now(), windows, retryAt: this.now() + FRESH_MS, failures: 0 };
				} catch {
					if (signal?.aborted) return previous ?? { fetchedAt: 0 };
					const failures = Math.min((previous?.failures ?? 0) + 1, 5);
					const delay = Math.max(Math.min(60_000 * 2 ** (failures - 1), MAX_AGE_MS), Number.isFinite(retryAfter) ? retryAfter : 0);
					entry = { identity, fetchedAt: previous?.fetchedAt ?? 0, windows: previous?.windows, retryAt: this.now() + delay, failures };
				}
				const current = await this.credential(provider);
				if (!current || current.refresh !== credential.refresh) return;
				await this.save(path, entry);
				return entry;
			} finally {
				const owned = await lock.stat();
				await lock.close();
				const current = await stat(lockPath).catch(() => undefined);
				if (current?.ino === owned.ino) await unlink(lockPath).catch(() => {});
			}
		} catch {
			return previous;
		}
	}
}

export function renderTmuxUsage(readings: Partial<Record<QuotaProvider, QuotaSnapshot>>, now = Date.now()): string {
	const colors: Record<QuotaTone, string> = { success: "#{@thm_fg}", warning: "#{@thm_warning}", error: "#{@thm_acc3}", dim: "#{@thm_gray}" };
	const fg = (tone: QuotaTone, text: string) => `#[fg=${colors[tone]}]${text}#[fg=#{@thm_fg}]`;
	const shown = QUOTA_PROVIDERS.filter((provider) => readings[provider]?.windows?.length);
	if (!shown.length) return "";
	// A provider whose weekly quota is used up is hidden until it resets.
	const providers = shown.filter((provider) => !quotaExhausted(readings[provider], "7d", now));
	if (!providers.length) return ` ${fg("error", "out of token, out of mind")} `;
	return ` ${providers.map((provider) => {
		const snapshot = readings[provider];
		const parts = quotaParts(snapshot, now);
		const slots = (["5h", "7d"] as const).map((label) => {
			const part = parts.find((part) => part.label === label);
			const window = snapshot?.windows?.find((window) => window.label === label);
			const tone: QuotaTone = !window || part?.tone === "dim" ? "dim"
				: window.remaining <= 20 ? "error" : window.remaining < 40 ? "warning" : "success";
			return `${fg("dim", `${label} `)}${fg(tone, part?.text ?? "—")}`;
		});
		return `${fg("dim", PROVIDER_ICONS[provider] ?? provider)} ${slots.join(fg("dim", " · "))}`;
	}).join(fg("dim", " | "))} `;
}
