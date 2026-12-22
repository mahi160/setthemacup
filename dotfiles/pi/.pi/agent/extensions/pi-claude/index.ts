import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeDebugLog } from "./debug.js";
import { isPlainObject } from "./helpers.js";
import { describeOverage, type OverageInfo, readOverage } from "./overage.js";
import { transformPayload, unaliasToolCalls } from "./payload.js";

function usesClaudeOAuth(ctx: ExtensionContext): boolean {
	const model = ctx.model;
	return !!model && model.provider === "anthropic" && ctx.modelRegistry.isUsingOAuth(model);
}

/** One answer per session: true = keep going on extra usage. No UI (pi -p) means no. */
async function askOverage(ctx: ExtensionContext, info: OverageInfo): Promise<boolean> {
	const message = describeOverage(info);
	if (!ctx.hasUI) {
		process.stderr.write(`pi-claude: ${message} Stopped; set PI_CLAUDE_ALLOW_OVERAGE=1 to allow.\n`);
		return false;
	}
	const ok = await ctx.ui.confirm("Claude extra usage", `${message}\nKeep using extra usage for this session?`);
	if (!ok) ctx.ui.notify("Stopped: extra usage declined for this session. Switch provider (Ctrl+L) to continue.", "warning");
	return ok;
}

export default function piClaudeCodeUse(pi: ExtensionAPI): void {
	// Pending or settled answer, shared by concurrent requests so the question is asked once.
	let overageDecision: Promise<boolean> | undefined;
	pi.on("session_start", () => {
		overageDecision = undefined;
	});

	// Fires before the stream body is read, so awaiting here holds the response until answered.
	pi.on("after_provider_response", async (event, ctx) => {
		if (process.env.PI_CLAUDE_ALLOW_OVERAGE === "1" || !usesClaudeOAuth(ctx)) return;
		const info = readOverage(event.headers);
		if (!info) return;
		overageDecision ??= askOverage(ctx, info);
		if (!(await overageDecision)) ctx.abort();
	});

	// Wire alias → pi tool name before the agent loop resolves the tool.
	pi.on("message_end", (event) => {
		const rewritten = unaliasToolCalls(event.message);
		if (!rewritten) return undefined;
		return { message: rewritten };
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!usesClaudeOAuth(ctx) || !isPlainObject(event.payload)) return undefined;

		writeDebugLog({ stage: "before", payload: event.payload });
		const renameEnabled = process.env.PI_CLAUDE_CODE_USE_DISABLE_TOOL_RENAME !== "1";
		const transformed = transformPayload(event.payload, renameEnabled);
		writeDebugLog({ stage: "after", payload: transformed });
		return transformed;
	});
}
