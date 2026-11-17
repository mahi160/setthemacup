import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const repo = resolve(import.meta.dirname, "../../../../../../..");
const wrapper = join(repo, "bin/pi-flowd");
const cli = join(import.meta.dirname, "cli.ts");
function execute(file: string, args: string[], env: NodeJS.ProcessEnv, input = "", cwd?: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    const child = execFile(file, args, { env, cwd }, (error, stdout, stderr) => {
      done({ code: error ? typeof error.code === "number" ? error.code : 1 : 0, stdout, stderr });
    });
    child.stdin?.end(input);
  });
}

test("wrapper forwards literal arguments, defaults to today and selects PATH or installed fnm Node", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-helper-")));
  try {
    const home = join(root, "home");
    const path = join(root, "path");
    const fallback = join(home, ".local/share/fnm/aliases/default/bin/node");
    await mkdir(path, { recursive: true });
    await mkdir(dirname(fallback), { recursive: true });
    const fake = async (file: string, label: string) => {
      await writeFile(file, `#!/bin/bash\nprintf '%s\\n' '${label}'\nprintf '<%s>\\n' "$@"\n`);
      await chmod(file, 0o700);
    };
    await fake(join(path, "node"), "PATH Node");
    await fake(fallback, "fnm Node");
    const custom = join(root, "repo with spaces");
    const args = ["task", "add", "--", "two words", "$(not-a-command)"];
    const result = await execute(wrapper, args, { HOME: home, PATH: path, SETTHEMACUP: custom });
    assert.equal(result.code, 0);
    assert.deepEqual(result.stdout.trim().split("\n"), ["PATH Node", `<${custom}/dotfiles/pi/.pi/agent/extensions/lib/flowd/cli.ts>`, ...args.map((arg) => `<${arg}>`)]);
    const defaultRun = await execute(wrapper, [], { HOME: home, PATH: join(root, "absent") });
    assert.equal(defaultRun.code, 0);
    assert.deepEqual(defaultRun.stdout.trim().split("\n"), ["fnm Node", `<${home}/.setup/dotfiles/pi/.pi/agent/extensions/lib/flowd/cli.ts>`]);
    await rm(fallback);
    const missing = await execute(wrapper, [], { HOME: home, PATH: join(root, "absent") });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /node not found.*bootstrap/);
    const config = join(root, "config.json");
    await writeFile(config, JSON.stringify({ vaultDir: join(root, "vault"), stateDir: join(root, "state"), sessionsDir: join(root, "sessions"), publishedJournalDir: join(root, "published") }));
    const today = await execute(process.execPath, [cli], { ...process.env, PI_FLOWD_CONFIG: config, PI_FLOWD_PUBLISH_DIR: join(root, "published") }, "", root);
    assert.match(today.stdout, /Today/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("standalone popup keeps missing/invalid configuration visible until cancellation and never reads live state", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-flowd-unconfigured-")));
  try {
    const path = join(root, "config.json");
    const env = { ...process.env, PI_FLOWD_CONFIG: path, PI_FLOWD_PUBLISH_DIR: join(root, "published") };
    const missing = await execute(process.execPath, [cli, "popup"], env, "\n", root);
    assert.equal(missing.code, 0);
    assert.match(missing.stdout, /privateJournalVaultDir/);
    assert.match(missing.stdout, /retry configuration/);
    await writeFile(path, '{"vaultDir":false}');
    const invalid = await execute(process.execPath, [cli, "popup"], env, "r\n\n", root);
    assert.match(invalid.stdout, /requires vaultDir/);
    assert.equal(invalid.stdout.split("retry configuration").length, 3);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Alt-j has one root binding, preserves Alt-n and popup cwd, and helper is not feature-gated", async () => {
  const tmux = await readFile(join(repo, "dotfiles/tmux/.config/tmux/tmux.conf"), "utf8");
  const bindings = tmux.split("\n").filter((line) => /^bind-key -n /.test(line));
  const keys = bindings.map((line) => line.split(" ")[2]);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.filter((key) => key === "M-j").length, 1);
  assert.ok(bindings.includes(`bind-key -n M-j display-popup -d '#{pane_current_path}' -w 80% -h 80% -E "$HOME/.local/bin/pi-flowd popup"`));
  assert.ok(bindings.includes('bind-key -n M-n display-popup -w 60% -h 20% -E "$HOME/.local/bin/quick-note"'));
  assert.match(tmux, /escape-time 10/);
  const extras = await readFile(join(repo, "installer/src/steps/extras.ts"), "utf8");
  assert.doesNotMatch(extras, /['"]pi-flowd['"]\s*:/);
  const keysData = await readFile(join(repo, "installer/src/data/keybinds.ts"), "utf8");
  assert.equal(keysData.split("keys: 'Alt-j'").length, 2);
});
