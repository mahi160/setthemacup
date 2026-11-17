import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";

export interface ProjectIdentity {
  id: string;
  kind: "git" | "directory";
  canonicalDir: string;
  cwd: string;
  branch: string | null;
  sessionId: string;
}

export function stableId(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

class GitFailure extends Error {
  code: number | string | null | undefined;
  stderr: string;

  constructor(code: number | string | null | undefined, stderr: string) {
    super("Git identity query failed");
    this.code = code;
    this.stderr = stderr;
  }
}

function git(cwd: string, args: string[]): Promise<string> {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), LC_ALL: "C" };
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env, encoding: "utf8", timeout: 5000 }, (error, stdout, stderr) => {
      if (error) reject(new GitFailure(error.code, stderr));
      else resolve(stdout.replace(/\n$/, ""));
    });
  });
}

export async function identifyProject(directory: string, sessionId: string): Promise<ProjectIdentity> {
  const cwd = await realpath(directory);
  let commonDir: string;
  try {
    commonDir = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  } catch (error) {
    if (!(error instanceof GitFailure) || error.code !== 128 || !error.stderr.startsWith("fatal: not a git repository")) throw error;
    return { id: stableId("directory", cwd), kind: "directory", canonicalDir: cwd, cwd, branch: null, sessionId };
  }
  const canonicalDir = await realpath(commonDir);
  let branch: string | null;
  try {
    branch = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch (error) {
    if (!(error instanceof GitFailure) || error.code !== 1) throw error;
    branch = null;
  }
  return { id: stableId("git", canonicalDir), kind: "git", canonicalDir, cwd, branch, sessionId };
}
