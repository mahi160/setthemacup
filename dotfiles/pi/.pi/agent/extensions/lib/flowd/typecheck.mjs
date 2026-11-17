import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const domain = dirname(fileURLToPath(import.meta.url));
const installer = fileURLToPath(new URL("../../../../../../../installer/", import.meta.url));
const packages = JSON.parse(execFileSync("pnpm", ["list", "-g", "--json", "@earendil-works/pi-coding-agent"], { encoding: "utf8" }));
const host = realpathSync(packages[0].dependencies["@earendil-works/pi-coding-agent"].path);
const tui = realpathSync(join(dirname(host), "pi-tui"));
const temporary = mkdtempSync(join(tmpdir(), "pi-flowd-typecheck-"));
try {
  const config = join(temporary, "tsconfig.json");
  writeFileSync(config, JSON.stringify({
    extends: join(installer, "tsconfig.json"),
    compilerOptions: {
      module: "preserve",
      moduleResolution: "bundler",
      typeRoots: [join(installer, "node_modules/@types")],
      paths: {
        "@earendil-works/pi-coding-agent": [join(host, "dist/index.d.ts")],
        "@earendil-works/pi-tui": [join(tui, "dist/index.d.ts")],
      },
    },
    include: [join(domain, "*.ts"), join(domain, "../../pi-flowd/index.ts")],
    exclude: [join(domain, "*.test.ts")],
  }, null, 2));
  const result = spawnSync(process.execPath, [join(installer, "node_modules/typescript/bin/tsc"), "--project", config], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
