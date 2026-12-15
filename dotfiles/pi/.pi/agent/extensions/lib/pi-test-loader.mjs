import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const packages = JSON.parse(execFileSync("pnpm", ["list", "-g", "@earendil-works/pi-coding-agent", "--json", "--depth", "0"], { encoding: "utf8" }));
const piPath = packages[0]?.dependencies?.["@earendil-works/pi-coding-agent"]?.path;
if (!piPath) throw new Error("Install @earendil-works/pi-coding-agent globally with pnpm to run Pi extension tests");
const piParentURL = pathToFileURL(join(realpathSync(piPath), "package.json")).href;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith("@earendil-works/") || specifier === "typebox" || specifier.startsWith("typebox/")) {
			return nextResolve(specifier, { ...context, parentURL: piParentURL });
		}
		return nextResolve(specifier, context);
	},
});
