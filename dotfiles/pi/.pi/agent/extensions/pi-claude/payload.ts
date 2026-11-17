import { isPlainObject, lower } from "./helpers.js";

/**
 * Claude Code tool names that pass through Anthropic OAuth unchanged (lowercase).
 * Mirrors pi-ai's claudeCodeTools list in api/anthropic-messages.
 */
export const CORE_TOOL_NAMES = new Set([
	"read",
	"write",
	"edit",
	"bash",
	"grep",
	"glob",
	"askuserquestion",
	"enterplanmode",
	"exitplanmode",
	"killshell",
	"notebookedit",
	"skill",
	"task",
	"taskoutput",
	"todowrite",
	"webfetch",
	"websearch",
]);

const ALIAS_PREFIX = "mcp__pi__";

/** Wire alias (lowercase) → pi tool name, from the latest transformed request. */
export const aliasToTool = new Map<string, string>();

// ============================================================================
// System prompt rewrite: "pi itself" → "the cli itself".
// Preserves cache_control, non-text blocks, and payload shape.
// ============================================================================

export function rewritePromptText(text: string): string {
	return text
		.replaceAll("pi itself", "the cli itself")
		.replaceAll("pi .md files", "cli .md files")
		.replaceAll("pi packages", "cli packages");
}

function rewriteSystemField<T>(system: T): T {
	if (typeof system === "string") return rewritePromptText(system) as T;
	if (!Array.isArray(system)) return system;
	return system.map((block) => {
		if (!isPlainObject(block) || block.type !== "text" || typeof block.text !== "string") return block;
		const rewritten = rewritePromptText(block.text);
		return rewritten === block.text ? block : { ...block, text: rewritten };
	}) as T;
}

/** Mid-conversation prompt-section updates arrive as role "system" messages in messages[]. */
function rewriteSystemMessages(messages: unknown[]): unknown[] {
	let changed = false;
	const next = messages.map((msg) => {
		if (!isPlainObject(msg) || msg.role !== "system") return msg;
		const content = rewriteSystemField(msg.content);
		if (content === msg.content) return msg;
		changed = true;
		return { ...msg, content };
	});
	return changed ? next : messages;
}

// ============================================================================
// Tool renaming: non-Claude-Code tools go on the wire as MCP-style names.
// ============================================================================

/** Wire name for a pi tool name; undefined when it passes through as-is. */
function wireName(name: string): string | undefined {
	const nameLc = lower(name);
	if (CORE_TOOL_NAMES.has(nameLc) || nameLc.startsWith("mcp__")) return undefined;
	return `${ALIAS_PREFIX}${name}`;
}

function renameBlocks(content: unknown[], blockType: string, mapName: (name: string) => string | undefined): unknown[] {
	let changed = false;
	const next = content.map((block) => {
		if (!isPlainObject(block) || block.type !== blockType || typeof block.name !== "string") return block;
		const newName = mapName(block.name);
		if (!newName || newName === block.name) return block;
		changed = true;
		return { ...block, name: newName };
	});
	return changed ? next : content;
}

/** Rename tool definitions; drops later duplicates of an already-emitted wire name. */
export function renameTools(tools: unknown[]): unknown[] {
	const emitted = new Set<string>();
	const result: unknown[] = [];
	let changed = false;
	for (const tool of tools) {
		if (!isPlainObject(tool)) continue;
		// Anthropic-native typed tools pass through
		if (typeof tool.type === "string" && tool.type.trim().length > 0) {
			result.push(tool);
			continue;
		}
		if (typeof tool.name !== "string" || !tool.name) continue;
		const alias = wireName(tool.name);
		const outName = alias ?? tool.name;
		const outLc = lower(outName);
		if (emitted.has(outLc)) {
			changed = true;
			continue;
		}
		emitted.add(outLc);
		if (alias) {
			aliasToTool.set(outLc, tool.name);
			changed = true;
			result.push({ ...tool, name: alias });
		} else {
			result.push(tool);
		}
	}
	return changed ? result : tools;
}

function renameToolChoice<T>(toolChoice: T): T {
	if (!isPlainObject(toolChoice) || toolChoice.type !== "tool" || typeof toolChoice.name !== "string") return toolChoice;
	const alias = wireName(toolChoice.name);
	return alias ? ({ ...toolChoice, name: alias } as T) : toolChoice;
}

/** Inline tool changes (1.0.1+): system messages carry tool_addition / tool_removal blocks. */
function renameInlineTools(content: unknown[]): unknown[] {
	let changed = false;
	const next = content.map((block) => {
		if (!isPlainObject(block) || !isPlainObject(block.tool)) return block;
		if (block.type === "tool_addition") {
			const def = block.tool.definition;
			if (!isPlainObject(def) || typeof def.name !== "string" || typeof def.type === "string") return block;
			const alias = wireName(def.name);
			if (!alias) return block;
			aliasToTool.set(lower(alias), def.name);
			changed = true;
			return { ...block, tool: { ...block.tool, definition: { ...def, name: alias } } };
		}
		if (block.type === "tool_removal" && typeof block.tool.name === "string") {
			const alias = wireName(block.tool.name);
			if (!alias) return block;
			changed = true;
			return { ...block, tool: { ...block.tool, name: alias } };
		}
		return block;
	});
	return changed ? next : content;
}

function renameHistory(messages: unknown[]): unknown[] {
	let changed = false;
	const next = messages.map((msg) => {
		if (!isPlainObject(msg) || !Array.isArray(msg.content)) return msg;
		const content = renameInlineTools(renameBlocks(msg.content, "tool_use", wireName));
		if (content === msg.content) return msg;
		changed = true;
		return { ...msg, content };
	});
	return changed ? next : messages;
}

/** Map aliased tool calls in an assistant message back to pi tool names. */
export function unaliasToolCalls<T>(message: T): T | undefined {
	if (!isPlainObject(message) || message.role !== "assistant" || !Array.isArray(message.content)) return undefined;
	const content = renameBlocks(message.content, "toolCall", (n) => aliasToTool.get(lower(n)));
	return content === message.content ? undefined : ({ ...message, content } as T);
}

/** Full payload transform. Copy-on-write: returns `raw` when nothing changed. */
export function transformPayload(raw: Record<string, unknown>, renameEnabled: boolean): Record<string, unknown> {
	const system = raw.system !== undefined ? rewriteSystemField(raw.system) : raw.system;
	const tools = renameEnabled && Array.isArray(raw.tools) ? renameTools(raw.tools) : raw.tools;
	const toolChoice = renameEnabled ? renameToolChoice(raw.tool_choice) : raw.tool_choice;
	let messages = Array.isArray(raw.messages) ? rewriteSystemMessages(raw.messages) : raw.messages;
	if (renameEnabled && Array.isArray(messages)) messages = renameHistory(messages);

	if (system === raw.system && tools === raw.tools && toolChoice === raw.tool_choice && messages === raw.messages) {
		return raw;
	}
	return { ...raw, system, tools, tool_choice: toolChoice, messages };
}
