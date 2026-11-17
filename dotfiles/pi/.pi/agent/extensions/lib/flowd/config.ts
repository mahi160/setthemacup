import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export interface FlowdConfig {
  vaultDir: string;
  stateDir: string;
  sessionsDir: string;
  publishedJournalDir: string;
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasCode(error: unknown, code: string): boolean {
  return record(error) && error.code === code;
}

export async function canonicalPath(path: string, home = homedir()): Promise<string> {
  const expanded = path === "~" ? home : path.startsWith("~/") ? home + path.slice(1) : path;
  if (!isAbsolute(expanded)) throw new Error("pi-flowd paths must be absolute or home-relative");
  let current: string = sep;
  for (const part of expanded.split(sep)) {
    if (!part || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    try {
      current = await realpath(next);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      const info = await lstat(next).catch((cause: unknown) => {
        if (!hasCode(cause, "ENOENT")) throw cause;
        return undefined;
      });
      if (info) throw new Error("Cannot canonicalize a dangling symlink");
      current = next;
    }
  }
  return current;
}

export function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export async function parseConfig(
  value: unknown,
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
): Promise<FlowdConfig> {
  if (!record(value)) throw new Error("pi-flowd config must be an object");
  const config = value;
  const keys = ["vaultDir", "stateDir", "sessionsDir", "publishedJournalDir"];
  if (Object.keys(config).some((key) => !keys.includes(key))) throw new Error("Unknown pi-flowd config key");
  function path(key: string, fallback?: string): string {
    const entry = config[key] === undefined ? fallback : config[key];
    if (typeof entry !== "string" || !entry.trim()) throw new Error(`pi-flowd requires ${key}`);
    return entry;
  }
  const vaultDir = await canonicalPath(path("vaultDir"), home);
  const stateDir = await canonicalPath(path("stateDir", "~/.local/state/pi-flowd"), home);
  const sessionsDir = await canonicalPath(path("sessionsDir", "~/.pi/agent/sessions"), home);
  const publication = path("publishedJournalDir", "~/.local/share/flowd/journal");
  const publishedJournalDir = await canonicalPath(env.PI_FLOWD_PUBLISH_DIR ?? publication, home);
  for (const privateDir of [vaultDir, stateDir]) {
    if (containsPath(publishedJournalDir, privateDir) || containsPath(privateDir, publishedJournalDir)) {
      throw new Error("Private pi-flowd storage overlaps the published journal");
    }
  }
  if (containsPath(vaultDir, stateDir)) throw new Error("pi-flowd state must be outside the vault");
  return { vaultDir, stateDir, sessionsDir, publishedJournalDir };
}

export async function loadConfig(
  env: Record<string, string | undefined> = process.env,
  home = homedir(),
): Promise<FlowdConfig> {
  const path = await canonicalPath(env.PI_FLOWD_CONFIG ?? "~/.config/pi-flowd/config.json", home);
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  return parseConfig(value, env, home);
}
