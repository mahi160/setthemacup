export type ErrorKind = "quota" | "rate_limit" | "auth" | "context" | "server" | "aborted" | "error" | null;

export function classifyError(stopReason: string, errorMessage = ""): ErrorKind {
	if (stopReason === "aborted") return "aborted";
	if (stopReason !== "error") return null;
	if (/quota|insufficient[_\s-]+credits|billing|usage.?limit|(?:weekly|daily|monthly).*limit/i.test(errorMessage)) return "quota";
	if (/rate[_\s-]*limit|too many requests|\b429\b/i.test(errorMessage)) return "rate_limit";
	if (/limit (reached|exceeded)/i.test(errorMessage)) return "quota";
	if (/auth|unauthorized|forbidden|api[_\s-]*key|\b40[13]\b/i.test(errorMessage)) return "auth";
	if (/context|too many tokens|maximum token/i.test(errorMessage)) return "context";
	if (/server|overloaded|\b5\d\d\b/i.test(errorMessage)) return "server";
	return "error";
}
