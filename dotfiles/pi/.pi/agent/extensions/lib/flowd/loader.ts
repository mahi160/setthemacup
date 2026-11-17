import { loadConfig } from "./config.ts";
import { runFlowdCommand, type FlowdCommandOptions, type FlowdCommandResult } from "./commands.ts";

export async function runConfiguredFlowdCommand(args: readonly string[], options: Omit<FlowdCommandOptions, "config"> = {}): Promise<FlowdCommandResult> {
  try { return await runFlowdCommand(args, { ...options, config: await loadConfig() }); }
  catch (error) { return { text: `pi-flowd: ${error instanceof Error ? error.message : "Configuration unavailable"}`, exitCode: 1, snapshot: null }; }
}
