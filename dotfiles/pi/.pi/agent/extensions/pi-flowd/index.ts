import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { registerFlowd } from "../lib/flowd/registration.ts";

export default function (pi: ExtensionAPI): void {
  pi.registerEntryRenderer<{ text: string }>("pi-flowd-view", (entry) => new Text(entry.data?.text ?? "", 0, 0));
  registerFlowd(pi);
}
