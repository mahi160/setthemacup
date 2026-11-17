import { runConfiguredFlowdCommand } from "./loader.ts";

if (process.argv[2] === "popup" && process.argv.length === 3) {
  const { runPopup } = await import("./popup.ts");
  await runPopup();
} else {
  const result = await runConfiguredFlowdCommand(process.argv.slice(2));
  process.stdout.write(result.text + "\n");
  process.exitCode = result.exitCode;
}
