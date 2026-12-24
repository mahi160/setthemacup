import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
// Never \s: macOS screenshot names contain U+202F, which \s matches.
const CANDIDATES: [RegExp, (match: RegExpMatchArray) => string][] = [
  // @"a b.png" and '/a b.png'
  [/"([^"\n]+)"|'([^'\n]+)'/g, (m) => m[1] ?? m[2]],
  // plain words, @refs, and backslash-escaped drag and drop
  [/(?:\\.|[^ \t\n\\])+/g, (m) => m[0].replace(/^[@(<[`]+|[.,:;!?)>\]`]+$/g, "").replace(/\\(.)/g, "$1")],
  // unquoted paths with spaces, as pi pastes files copied in Finder
  [/(?:~|\.{1,2})?\/[^\n"']*?\.(?:png|jpe?g|gif|webp)(?![\w.])/gi, (m) => m[0]],
];

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** Existing image files mentioned in the text, in order of first appearance. */
export function findImagePaths(text: string, cwd: string): string[] {
  const found: { at: number; path: string }[] = [];
  for (const [pattern, extract] of CANDIDATES) {
    for (const match of text.matchAll(pattern)) {
      const candidate = extract(match);
      if (!IMAGE.test(candidate)) continue;
      const path = resolve(cwd, candidate.replace(/^~(?=\/)/, homedir()));
      if (isFile(path)) found.push({ at: match.index, path });
    }
  }
  return [...new Set(found.sort((a, b) => a.at - b.at).map((f) => f.path))];
}
