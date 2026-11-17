import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import { canonicalPath, containsPath, hasCode, record, type FlowdConfig } from "./config.ts";

export class ConflictError extends Error {}

export interface Snapshot {
  text: string | null;
  revision: string;
}

async function snapshot(path: string): Promise<Snapshot> {
  try {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new Error("pi-flowd storage requires a regular, unlinked file");
    const text = await readFile(path, "utf8");
    const after = await lstat(path, { bigint: true });
    const revision = (info: typeof before) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
    if (revision(before) !== revision(after)) throw new ConflictError("File changed while reading");
    return { text, revision: revision(after) };
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { text: null, revision: "missing" };
    throw error;
  }
}

function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, "ESRCH");
  }
}

async function recover(lock: string, candidate: string, staleMs: number): Promise<void> {
  const guard = `${lock}.recovery`;
  try {
    await link(candidate, guard);
  } catch (error) {
    if (hasCode(error, "EEXIST")) return;
    throw error;
  }
  try {
    const info = await lstat(lock);
    const owner: unknown = JSON.parse(await readFile(lock, "utf8"));
    if (record(owner) && typeof owner.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
      Date.now() - info.mtimeMs >= staleMs && dead(owner.pid)) {
      await unlink(lock);
    }
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  } finally {
    await unlink(guard);
  }
}

export async function withLock<T>(
  stateDir: string,
  action: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lock = join(stateDir, "writer.lock");
  const token = randomUUID();
  const candidate = join(stateDir, `.lock-${token}`);
  await writeFile(candidate, JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flag: "wx" });
  const deadline = Date.now() + (options.timeoutMs ?? 2000);
  let acquired = false;
  try {
    while (!acquired) {
      try {
        await link(candidate, lock);
        acquired = true;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
        await recover(lock, candidate, options.staleMs ?? 30_000);
        if (Date.now() >= deadline) throw new Error("pi-flowd writer lock timed out");
        await setTimeout(20);
      }
    }
    return await action();
  } finally {
    if (acquired) {
      const owner: unknown = JSON.parse(await readFile(lock, "utf8"));
      if (!record(owner) || owner.token !== token) throw new ConflictError("Writer lock ownership changed");
      await unlink(lock);
    }
    await unlink(candidate);
  }
}

export class PrivateStore {
  private readonly config: FlowdConfig;

  constructor(config: FlowdConfig) {
    this.config = { ...config };
  }

  private async path(area: "vault" | "state", name: string): Promise<string> {
    const { vaultDir, stateDir, publishedJournalDir } = this.config;
    for (const path of [vaultDir, stateDir, publishedJournalDir]) {
      if (await canonicalPath(path) !== path) throw new ConflictError("Configured path changed through a symlink");
    }
    for (const path of [vaultDir, stateDir]) {
      if (containsPath(path, publishedJournalDir) || containsPath(publishedJournalDir, path)) {
        throw new Error("Private pi-flowd storage overlaps the published journal");
      }
    }
    if (containsPath(vaultDir, stateDir)) throw new Error("pi-flowd state must be outside the vault");
    const root = area === "vault" ? vaultDir : stateDir;
    const path = join(root, name);
    if (isAbsolute(name) || path === root || !containsPath(root, path)) {
      throw new Error("pi-flowd storage path escapes its root or uses a symlink");
    }
    const parts = relative(root, path).split(sep);
    let current = root;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) throw new Error("pi-flowd storage path escapes its root or uses a symlink");
        if (index < parts.length - 1 && !info.isDirectory()) throw new Error("pi-flowd storage parent must be a directory");
      } catch (error) {
        if (hasCode(error, "ENOENT")) break;
        throw error;
      }
    }
    const destination = await canonicalPath(path);
    if (!containsPath(root, destination)) throw new Error("pi-flowd storage path escapes its root or uses a symlink");
    return destination;
  }

  async read(area: "vault" | "state", name: string): Promise<Snapshot> {
    return snapshot(await this.path(area, name));
  }

  async replace(area: "vault" | "state", name: string, expected: Snapshot, text: string): Promise<Snapshot> {
    await this.path(area, name);
    return withLock(this.config.stateDir, async () => {
      const path = await this.path(area, name);
      const parent = join(path, "..");
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(text, "utf8");
        await file.sync();
        await this.path(area, name);
        const current = await snapshot(path);
        if (current.revision !== expected.revision || current.text !== expected.text) {
          throw new ConflictError("File changed; reread and recompute before retrying");
        }
        if (expected.text === null) {
          try {
            await link(temporary, path);
          } catch (error) {
            if (hasCode(error, "EEXIST")) throw new ConflictError("File appeared before creation");
            throw error;
          }
          await unlink(temporary);
        } else {
          await rename(temporary, path);
        }
        return await snapshot(path);
      } finally {
        await file.close();
        await unlink(temporary).catch((error: unknown) => {
          if (!hasCode(error, "ENOENT")) throw error;
        });
      }
    });
  }
}
