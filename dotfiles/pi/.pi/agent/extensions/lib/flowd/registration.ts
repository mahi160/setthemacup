import { record } from "./config.ts";
import { identifyProject } from "./identity.ts";
import { runConfiguredFlowdCommand } from "./loader.ts";

interface FlowdContext {
  cwd: string;
  mode: "tui" | "rpc" | "print" | "json";
  hasUI: boolean;
  sessionManager: {
    getSessionId(): string;
    getEntries(): { type: string; customType?: string; data?: unknown }[];
  };
  ui: { select(title: string, options: string[]): Promise<string | undefined> };
}
export interface FlowdHost {
  on(event: "session_start", handler: (event: unknown, ctx: FlowdContext) => Promise<void>): void;
  on(event: "agent_settled", handler: (event: unknown, ctx: FlowdContext) => Promise<void>): void;
  appendEntry(customType: string, data: { text: string } | { child: boolean; generated: boolean; branch: string | null }): void;
  registerCommand(name: string, options: { description: string; handler(args: string, ctx: FlowdContext): Promise<void> }): void;
}

export function registerFlowd(pi: FlowdHost, run = runConfiguredFlowdCommand): void {
  const stamp = async (_event: unknown, ctx: FlowdContext) => {
    let branch: string | null = null;
    try { branch = (await identifyProject(ctx.cwd, ctx.sessionManager.getSessionId())).branch; } catch {}
    const data = { child: process.env.PI_CHILD === "1", generated: process.env.PI_FLOWD_JOB === "1", branch };
    const previous = ctx.sessionManager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === "pi-flowd-session").at(-1)?.data;
    if (record(previous) && previous.child === data.child && previous.generated === data.generated && previous.branch === data.branch) return;
    pi.appendEntry("pi-flowd-session", data);
  };
  pi.on("session_start", stamp);
  pi.on("agent_settled", stamp);
  pi.registerCommand("flowd", {
    description: "Today, resume, inbox, next action and explicit task/focus decisions",
    handler: async (args, ctx) => {
      let command = args.trim();
      if (!command && ctx.mode === "tui" && ctx.hasUI) {
        const selected = await ctx.ui.select("pi-flowd", ["today", "resume", "inbox", "now", "status", "help"]);
        if (!selected) return;
        command = selected;
      }
      const result = await run(command ? command.split(/\s+/) : [], { cwd: ctx.cwd });
      pi.appendEntry("pi-flowd-view", { text: result.text });
    },
  });
}
