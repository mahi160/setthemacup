// The terminal pi's footer (dotfiles/pi's `pi-footer` extension) in place of the session composer's footer row:
// above the field `R1 W2 B3 1h02m ~/…/a/b (branch)`, below it tokens, cache, cost and context at the start and the
// provider, model and thinking level at the end.
import { defineFacet, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import { Vcs } from "@earendil-works/pi-roam/v1/vcs";
import {
	Components,
	type ConversationView,
	componentOf,
	type EntryRecord,
	useAction,
	useHeld,
} from "@earendil-works/pi-roam/v1/web";
import { useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { ComposerFooterView, type ComposerFooterViewProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { isValidElement, useEffect, useEffectEvent, useState } from "react";
import styles from "./footer.module.css";

export default defineFacet((_host, self) => {
	self.contribute(Components, [componentOf(ComposerFooterView, Footer, { replaces: true })]);
});

type Of = { readonly session: SessionId; readonly conversation: ConversationKey };

/** The footer's model names no session: the built-in figures' element does. Without it, the built-in row. */
function Footer(props: ComposerFooterViewProps) {
	const { figures, pickers, BuiltIn } = props;
	const of = isValidElement<Partial<Of>>(figures) ? figures.props : undefined;
	if (of?.session === undefined || of.conversation === undefined) return <BuiltIn {...props} />;
	return <PiFooter conversation={of.conversation} key={of.conversation} pickers={pickers} session={of.session} />;
}

const VIEW = ["view"] as const;
const CHOICE = ["model"] as const;

function PiFooter({ session, conversation, pickers }: Of & { readonly pickers: ComposerFooterViewProps["pickers"] }) {
	const feed = useHeld(AgentConversation, { session, conversation }, VIEW);
	const view = feed.kind === "ready" ? (feed.held.data.view as ConversationView | null) : null;
	const older = useOlderEntries(feed.kind === "ready" ? feed.held.can.read : undefined, view?.before);
	const entries = [...older, ...(view?.entries ?? [])];

	const choice = useHeld(ConversationChoice, { session, conversation }, CHOICE);
	const chosen = choice.kind === "ready" ? choice.held.data.model : null;
	const offered = useSessionModels(session, "own");
	const provider =
		offered.kind === "ready" ? offered.rows.find((row) => row.provider === chosen?.provider) : undefined;
	const model = provider?.models.find((row) => row.model === chosen?.model);

	const place = useConversationLocation(session, conversation);
	const location = place.kind === "ready" ? place.chosen : null;
	const branch = useBranch(session, location);

	const spent = totals(view);
	const last = entries
		.flatMap((entry) => entry.model ?? [])
		.findLast((message) => message.role === "assistant" && message.usage.totalTokens > 0);
	const usage = last?.role === "assistant" ? last.usage : undefined;
	const prompt = usage === undefined ? 0 : usage.input + usage.cacheRead + usage.cacheWrite;
	const window = model?.contextWindow ?? 0;
	const percent = usage === undefined || window === 0 ? undefined : (usage.totalTokens / window) * 100;

	const stats = [
		[spent.input && `↑${tokens(spent.input)}`, spent.output && `↓${tokens(spent.output)}`],
		[spent.cacheRead && `R${tokens(spent.cacheRead)}`, spent.cacheWrite && `W${tokens(spent.cacheWrite)}`],
		[usage !== undefined && prompt > 0 && `CH${((usage.cacheRead / prompt) * 100).toFixed(1)}%`],
		[spent.cost > 0 && `$${spent.cost.toFixed(3)}`],
	]
		.map((group) => group.filter(Boolean).join(" "))
		.filter(Boolean);
	const full = percent === undefined ? undefined : percent > 90 ? styles.negative : percent > 70 ? styles.warning : "";

	const identity = [
		provider?.name.toLowerCase(),
		model?.name.replace(/^Claude /, "") ?? chosen?.model,
		model?.reasoning ? chosen?.thinking : undefined,
	]
		.filter(Boolean)
		.join(" · ");

	const above = [
		toolCounts(entries),
		elapsed(entries),
		location === null ? "" : short(location.folder),
		branch === "" ? "" : `(${branch})`,
	]
		.filter(Boolean)
		.join(" ");

	return (
		<div className={styles.row}>
			<div className={styles.top}>{above}</div>
			<span>
				{stats.map((stat) => `${stat} · `)}
				<span className={full}>
					{percent === undefined ? "?" : `${percent.toFixed(1)}%`}/{tokens(window)}
				</span>
			</span>
			<span className={styles.model}>
				{identity || "no model"}
				<span className={styles.picker}>{pickers}</span>
			</span>
		</div>
	);
}

type Feed = NonNullable<Extract<ReturnType<typeof useHeld<typeof AgentConversation, typeof VIEW>>, { kind: "ready" }>>;

/** The entries before the view's window, read once a page at a time, for the tool counts and the elapsed time. */
function useOlderEntries(reader: Feed["held"]["can"]["read"], before: EntryRecord["id"] | undefined) {
	const action = useAction();
	const [older, setOlder] = useState<readonly EntryRecord[]>([]);
	const [upTo, setUpTo] = useState<EntryRecord["id"]>();
	// The window's start when first seen: later the view only drops entries already counted from it.
	if (upTo === undefined && before !== undefined) setUpTo(before);
	const load = useEffectEvent(async (signal: { stopped: boolean }) => {
		let maxEntry = upTo;
		let found: readonly EntryRecord[] = [];
		while (reader !== undefined && maxEntry !== undefined && !signal.stopped) {
			const at = maxEntry;
			const result = await action.overlap((ctx) =>
				reader.entries({ maxEntry: at, order: "descending", limit: 100 }, ctx),
			);
			if (result.kind !== "done") return;
			const page = result.value.items as EntryRecord[];
			found = [...page.toReversed(), ...found];
			const first = page.at(-1)?.id;
			maxEntry =
				result.value.more && first !== undefined && first > 1 ? ((first - 1) as EntryRecord["id"]) : undefined;
		}
		if (!signal.stopped) setOlder(found);
	});
	const ready = reader !== undefined;
	useEffect(() => {
		if (!ready || upTo === undefined) return;
		const signal = { stopped: false };
		void load(signal);
		return () => {
			signal.stopped = true;
		};
	}, [ready, upTo]);
	return older;
}

/** The conversation's spend (`pi.usage`): models' and tools' tokens and dollars. */
function totals(view: ConversationView | null) {
	type Spent = Record<"input" | "output" | "cacheRead" | "cacheWrite", number> & { cost: { total: number } };
	const ledger = view?.docs["pi.usage"] as unknown as Record<"models" | "tools", Record<string, Spent>> | undefined;
	const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const usage of [...Object.values(ledger?.models ?? {}), ...Object.values(ledger?.tools ?? {})]) {
		sum.input += usage.input;
		sum.output += usage.output;
		sum.cacheRead += usage.cacheRead;
		sum.cacheWrite += usage.cacheWrite;
		sum.cost += usage.cost.total;
	}
	return sum;
}

const KINDS: readonly (readonly [string, readonly string[]])[] = [
	["R", ["read", "grep", "find", "ls"]],
	["W", ["write", "edit"]],
	["B", ["bash", "powershell"]],
	["I", ["web_search", "fetch_content", "get_search_content", "source_check"]],
];

/** `R1 W136 B389`: the model's own tool calls by kind. */
function toolCounts(entries: readonly EntryRecord[]): string {
	const names = entries.flatMap((entry) =>
		(entry.model ?? []).flatMap((message) =>
			message.role === "assistant"
				? message.content.flatMap((part) => (part.type === "toolCall" ? [part.name] : []))
				: [],
		),
	);
	return KINDS.map(([letter, tools]) => [letter, names.filter((name) => tools.includes(name)).length] as const)
		.filter(([, count]) => count > 0)
		.map(([letter, count]) => `${letter}${count}`)
		.join(" ");
}

/** From the first message to the newest one, `30h44m`. */
function elapsed(entries: readonly EntryRecord[]): string {
	const times = entries.flatMap((entry) => (entry.model ?? []).map((message) => message.timestamp));
	if (times.length === 0) return "";
	const seconds = Math.floor((Math.max(...times) - Math.min(...times)) / 1000);
	const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
	const two = (n: number) => String(n).padStart(2, "0");
	return h > 0 ? `${h}h${two(m)}m` : m > 0 ? `${m}m${two(s)}s` : `${s}s`;
}

function tokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

/** Where a conversation works (`useConversationLocation`'s `chosen`). */
type Where = Extract<ReturnType<typeof useConversationLocation>, { kind: "ready" }>["chosen"];

const COMMENTS = ["comments"] as const;
/** How often the branch is read again. */
const BRANCH_EVERY = 15_000;

/** The branch of the repository at `location`; `""` outside one, on a detached head or until read. */
function useBranch(session: SessionId, location: Where): string {
	const hold = useHeld(Vcs, { session }, COMMENTS);
	const review = hold.kind === "ready" ? hold.held.plain : undefined;
	const action = useAction();
	const machine = location?.machine;
	const folder = location?.folder;
	const [read, setRead] = useState<{ readonly folder: string; readonly branch: string }>();
	const load = useEffectEvent(async () => {
		if (review === undefined || machine === undefined || folder === undefined) return;
		const result = await action.overlap((ctx) => review.stack({ at: { machine, folder } }, ctx));
		if (result.kind !== "done") return;
		const { value } = result;
		setRead({ folder, branch: value.kind === "repository" ? value.stack.branch : "" });
	});
	const ready = review !== undefined;
	useEffect(() => {
		if (!ready || machine === undefined || folder === undefined) return;
		void load();
		const timer = setInterval(() => {
			if (!document.hidden) void load();
		}, BRANCH_EVERY);
		return () => clearInterval(timer);
	}, [ready, machine, folder]);
	return read !== undefined && read.folder === folder ? read.branch : "";
}

/** `/Users/me/a/b/c` as `~/…/b/c`. */
function short(folder: string): string {
	const home = folder.replace(/^\/(?:Users|home)\/[^/]+/, "~");
	const parts = home.split("/");
	return parts.length <= 3 ? home : [parts[0], "…", ...parts.slice(-2)].join("/");
}
