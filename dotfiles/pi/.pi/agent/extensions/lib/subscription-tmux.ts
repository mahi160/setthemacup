import { execFileSync } from "node:child_process";
import { QUOTA_PROVIDERS, renderTmuxUsage, SubscriptionUsage, type QuotaProvider, type QuotaSnapshot } from "./subscription-usage.mts";

const usage = new SubscriptionUsage();
const readings: Partial<Record<QuotaProvider, QuotaSnapshot>> = {};
await Promise.all(QUOTA_PROVIDERS.map(async (provider) => {
	const snapshot = await usage.refresh(provider);
	if (snapshot) readings[provider] = snapshot;
}));
const usageText = renderTmuxUsage(readings);
if (usageText) {
	const template = ` #[fg=#{@thm_gray}]│${usageText}`;
	try {
		// Expand theme options here; display-message's strftime pass needs literal percent signs escaped.
		process.stdout.write(execFileSync("tmux", ["display-message", "-p", template.replaceAll("%", "%%")], { encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trimEnd());
	} catch {
		process.stdout.write(template.replace(/#\[[^\]]*\]/g, ""));
	}
}
