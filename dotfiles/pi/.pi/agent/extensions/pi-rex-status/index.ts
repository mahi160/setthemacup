// Reports pi's state to the terminal with the Program Status Protocol (OSC 7501), so Rex shows
// working / waiting / done on the tab and session picker and handles notifications.
// Spec: https://www.superlogical.com/rex/docs/build/program-status
import type { AgentEndEvent, ExtensionAPI, UIPromptKind } from "@earendil-works/pi-coding-agent";
import { CHILD_ENV } from "../lib/child-pi.ts";

type State = "idle" | "working" | "done" | "blocked" | "error" | "clear";

// msg is capped at 2048 decoded bytes and must be a single line without control characters
const MSG_CHARS = 200;

function line(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MSG_CHARS);
}

function report(state: State, msg?: string, kind?: "permission" | "question"): void {
  const pairs = [`state=${state}`];
  if (state !== "clear") pairs.push("app=pi");
  if (kind) pairs.push(`kind=${kind}`);
  const text = msg && line(msg);
  if (text) pairs.push(`msg=${Buffer.from(text).toString("base64")}`);
  const osc = `\x1b]7501;${pairs.join(":")}\x1b\\`;
  // Inside tmux the sequence has to be wrapped to reach the outer terminal (tmux.conf allows passthrough)
  process.stdout.write(process.env.TMUX ? `\x1bPtmux;${osc.replaceAll("\x1b", "\x1b\x1b")}\x1b\\` : osc);
}

type Message = AgentEndEvent["messages"][number];
type Assistant = Extract<Message, { role: "assistant" }>;

function isAssistant(message: Message): message is Assistant {
  return message.role === "assistant";
}

function text(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join(" ")
    .replace(/\*\*Touched:\*\*[\s\S]*$/, "");
}

function promptKind(kind: UIPromptKind): "permission" | "question" {
  return kind === "confirm" ? "permission" : "question";
}

export default function (pi: ExtensionAPI): void {
  // tmux replaces TERM_PROGRAM, so also accept the block id Rex exports into its shells
  if (process.env[CHILD_ENV] || (process.env.TERM_PROGRAM !== "rex" && !process.env.REX_BLOCK)) return;

  let running = false;
  let prompts = 0;
  let final: { state: State; msg: string } = { state: "done", msg: "" };

  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI) report("idle");
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    running = true;
    report("working");
  });

  pi.on("agent_end", (event) => {
    const last = event.messages.filter(isAssistant).at(-1);
    if (last?.stopReason === "error") final = { state: "error", msg: last.errorMessage ?? "Agent failed" };
    else final = { state: "done", msg: text(last?.content) || "Ready for input" };
  });

  pi.on("agent_settled", (event, ctx) => {
    if (!ctx.hasUI) return;
    running = false;
    // An interrupt is the user's own doing: back at rest, nothing to look at
    if (event.aborted) report("idle");
    else report(final.state, final.msg);
  });

  pi.on("ui_prompt_start", (event, ctx) => {
    if (!ctx.hasUI) return;
    prompts += 1;
    report("blocked", event.title ?? "Waiting for input", promptKind(event.kind));
  });

  pi.on("ui_prompt_end", (_event, ctx) => {
    if (!ctx.hasUI) return;
    prompts = Math.max(0, prompts - 1);
    if (prompts === 0) report(running ? "working" : "idle");
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.hasUI) report("clear");
  });
}
