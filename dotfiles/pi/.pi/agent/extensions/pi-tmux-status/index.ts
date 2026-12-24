// Records this pi's state on its tmux pane: tmux.conf draws one dot per pane (@pi_status),
// and bin/tmux-pi lists them with a title (@pi_title) and time in state (@pi_since).
import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CHILD_ENV } from "../lib/child-pi.ts";

type Status = "idle" | "working" | "ask" | "done" | "error";

const TITLE_LENGTH = 120;

function textOf(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content.map((block) => (block.type === "text" ? block.text : "")).join(" ");
}

export default function (pi: ExtensionAPI): void {
  const pane = process.env.TMUX_PANE;
  if (!pane || process.env[CHILD_ENV]) return;

  let enabled = false;
  let status: Status = "idle";
  let beforePrompt: Status = "idle";
  let promptDepth = 0;
  let failed = false;
  let published = false;
  let lastPrompt = "";

  // Synchronous so quick changes cannot land out of order.
  const tmux = (...args: string[]): string => {
    try {
      return execFileSync("tmux", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 });
    } catch {
      // A status dot must never interrupt a pi turn.
      return "";
    }
  };

  const set = (option: string, value: string): void => {
    if (enabled) tmux("set-option", "-p", "-t", pane, option, value);
  };

  const publish = (next: Status): void => {
    // The timer restarts only when the state changes, not on a retried run.
    if (next !== status || !published) set("@pi_since", String(Math.floor(Date.now() / 1000)));
    status = next;
    published = true;
    set("@pi_status", next);
  };

  // One line, no control characters: it is printed into a terminal list.
  const publishTitle = (): void => {
    const title = pi.getSessionName() || lastPrompt;
    // A pasted image arrives as a long temp path, which says nothing in a list.
    const short = title.replace(/\S*pi-clipboard-[\w-]+\.\w+/g, "[image]");
    set("@pi_title", short.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, TITLE_LENGTH));
  };

  // Is a focused terminal showing this pane right now?
  const seen = (): boolean =>
    tmux("list-clients", "-F", "#{pane_id} #{client_flags}")
      .split("\n")
      .some((line) => line.startsWith(`${pane} `) && line.includes("focused"));

  pi.on("session_start", (_event, ctx) => {
    // `pi -p` and RPC children inherit TMUX_PANE but do not own the pane.
    enabled = ctx.mode === "tui";
    promptDepth = 0;
    published = false;
    const prompt = ctx.sessionManager
      .getBranch()
      .flatMap((entry) => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []))
      .at(-1);
    lastPrompt = prompt ? textOf(prompt.content) : "";
    publish("idle");
    publishTitle();
  });

  pi.on("input", (event) => {
    if (event.source === "extension") return;
    lastPrompt = event.text;
    publishTitle();
  });

  pi.on("session_info_changed", publishTitle);

  pi.on("agent_start", () => {
    failed = false;
    publish("working");
  });

  pi.on("agent_end", (event) => {
    const last = event.messages.filter((message) => message.role === "assistant").at(-1);
    failed = last?.stopReason === "error";
  });

  pi.on("agent_settled", (event) => {
    // An aborted run was stopped by the user, so there is nothing new to look at.
    const next = event.aborted || seen() ? "idle" : failed ? "error" : "done";
    if (promptDepth > 0) beforePrompt = next;
    else publish(next);
  });

  pi.on("ui_prompt_start", () => {
    if (promptDepth++ === 0) {
      beforePrompt = status;
      publish("ask");
    }
  });

  pi.on("ui_prompt_end", () => {
    promptDepth = Math.max(0, promptDepth - 1);
    if (promptDepth === 0) publish(beforePrompt);
  });

  pi.on("session_shutdown", () => {
    if (!enabled) return;
    for (const option of ["@pi_status", "@pi_title", "@pi_since"]) tmux("set-option", "-p", "-u", "-t", pane, option);
  });
}
