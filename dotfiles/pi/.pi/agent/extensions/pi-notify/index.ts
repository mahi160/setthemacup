import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CHILD_ENV } from "../lib/child-pi.ts";

type Kind = "done" | "error" | "aborted" | "ask";

type Outcome = {
  kind: Exclude<Kind, "ask">;
  preview: string;
};

const MIN_DURATION_MS = 3_000;
// iOS alert tones bundled with macOS, so they don't collide with other apps' system sounds.
const SOUND_DIR =
  "/System/Library/PrivateFrameworks/ToneLibrary.framework/Versions/A/Resources/AlertTones";
const SOUNDS: Record<Kind, string> = {
  done: "Modern/Complete.m4r",
  error: "Modern/Pulse.m4r",
  aborted: "EncoreInfinitum/Slide-EncoreInfinitum.caf",
  ask: "Modern/Input.m4r",
};
const TITLES: Record<Kind, string> = {
  done: "π ✓",
  error: "π ✗",
  aborted: "π ■",
  ask: "π ?",
};

function notify(
  title: string,
  subtitle: string,
  message: string,
  sound?: string,
): void {
  if (process.platform !== "darwin") return;

  execFile(
    "terminal-notifier",
    ["-title", title, "-subtitle", subtitle, "-message", message],
    { stdio: "ignore" },
  ).on("error", () => {
    // terminal-notifier may not be installed on every machine.
  });

  if (!sound) return;

  execFile("afplay", [`${SOUND_DIR}/${sound}`], { stdio: "ignore" }).on(
    "error",
    () => {},
  );
}

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
}

function assistantOutcome(messages: unknown[]): Outcome {
  const assistant = messages
    .filter(
      (
        message,
      ): message is {
        role: "assistant";
        stopReason?: string;
        errorMessage?: string;
        content?: unknown;
      } =>
        typeof message === "object" &&
        message !== null &&
        (message as { role?: string }).role === "assistant",
    )
    .at(-1);

  if (!assistant) return { kind: "done", preview: "Ready for input" };

  if (
    assistant.stopReason === "error" ||
    assistant.stopReason === "aborted"
  ) {
    return {
      kind: assistant.stopReason,
      preview: (assistant.errorMessage ?? "Agent stopped").slice(0, 100),
    };
  }

  const preview = Array.isArray(assistant.content)
    ? assistant.content
        .filter(
          (block): block is { type: "text"; text: string } =>
            typeof block === "object" &&
            block !== null &&
            (block as { type?: string }).type === "text" &&
            typeof (block as { text?: unknown }).text === "string",
        )
        .map((block) => block.text)
        .join(" ")
        .replace(/\*\*Touched:\*\*[\s\S]*$/, "")
        .trim()
        .slice(0, 100)
    : "";

  return { kind: "done", preview: preview || "Ready for input" };
}

export default function (pi: ExtensionAPI): void {
  let startedAt = 0;
  let outcome: Outcome = { kind: "done", preview: "Ready for input" };
  let promptDepth = 0;
  let promptNotified = false;

  pi.on("agent_start", () => {
    startedAt = Date.now();
    outcome = { kind: "done", preview: "Ready for input" };
  });

  pi.on("agent_end", (event) => {
    outcome = assistantOutcome(event.messages);
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (process.env[CHILD_ENV]) return;

    const durationMs = startedAt ? Date.now() - startedAt : 0;
    if (durationMs < MIN_DURATION_MS) return;

    const project = basename(ctx.cwd);
    const subtitle = `${project} · ${formatDuration(durationMs)}`;
    notify(
      TITLES[outcome.kind],
      subtitle,
      outcome.preview,
      SOUNDS[outcome.kind],
    );
  });

  pi.on("ui_prompt_start", (_event, ctx) => {
    promptDepth += 1;
    if (promptNotified) return;

    promptNotified = true;
    notify(TITLES.ask, basename(ctx.cwd), "Waiting for input", SOUNDS.ask);
  });

  pi.on("ui_prompt_end", () => {
    promptDepth = Math.max(0, promptDepth - 1);
    if (promptDepth === 0) promptNotified = false;
  });
}
