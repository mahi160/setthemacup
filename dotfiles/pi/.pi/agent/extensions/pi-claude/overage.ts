/**
 * Extra-usage ("overage") detection from Anthropic's unified rate-limit headers.
 * Header names were confirmed against a live Claude subscription response: when the
 * plan limit is used up and Extra Usage is on, requests succeed with
 * `anthropic-ratelimit-unified-overage-in-use: true`.
 */

const PREFIX = "anthropic-ratelimit-unified-";

export interface OverageInfo {
	/** Extra-usage budget used, 0–1, when reported. */
	utilization?: number;
	/** Plan window that ran out, e.g. "seven_day" or "five_hour". */
	claim?: string;
}

/** Returns overage details when this response is billed to extra usage; undefined otherwise. */
export function readOverage(headers: Record<string, string | undefined>): OverageInfo | undefined {
	if (headers[`${PREFIX}overage-in-use`]?.trim().toLowerCase() !== "true") return undefined;
	const utilization = Number.parseFloat(headers[`${PREFIX}overage-utilization`] ?? "");
	const claim = headers[`${PREFIX}representative-claim`]?.trim();
	return {
		...(Number.isFinite(utilization) ? { utilization } : {}),
		...(claim ? { claim } : {}),
	};
}

const WINDOW_LABELS: Record<string, string> = { five_hour: "5-hour", seven_day: "7-day" };

export function describeOverage(info: OverageInfo): string {
	const window = info.claim ? (WINDOW_LABELS[info.claim] ?? info.claim.replaceAll("_", " ")) : "plan";
	const used = info.utilization === undefined ? "" : ` (${Math.round(info.utilization * 100)}% of extra usage used)`;
	return `Your Claude ${window} limit is used up, so requests are billed to extra usage${used}.`;
}
