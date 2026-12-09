// Unified-diff path & added-line parser shared by runner/job.ts and server/github/calls.ts.
// Pure TypeScript with zero I/O so both runner and server agree on every path (including
// C-quoted octal escapes and astral UTF-8 characters).

import type { ChangedFile } from "./types.ts";

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, "\"": 34,
};

function unquoteGitPath(raw: string): string | null {
  if (!raw.startsWith("\"") || !raw.endsWith("\"") || raw.length < 2) return null;
  const bytes: number[] = [];
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      const cp = raw.codePointAt(i)!;
      const full = String.fromCodePoint(cp);
      bytes.push(...Buffer.from(full, "utf8"));
      i += full.length - 1;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) return null;
    if (next >= "0" && next <= "7") {
      const oct = raw.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) return null;
      bytes.push(parseInt(oct, 8));
      i += 2;
    } else if (C_ESCAPES[next] !== undefined) {
      bytes.push(C_ESCAPES[next]!);
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

// Reads a path from a git diff header (`diff --git`, `+++ `, `rename from `, `rename to `):
// strips the trailing tab git appends for names with spaces and unquotes C-quoted names.
function parseDiffPath(raw: string, prefix: "a/" | "b/" | "" = ""): string | null {
  const trimmed = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  const path = trimmed.startsWith("\"") ? unquoteGitPath(trimmed) : trimmed;
  if (path === null || !path.startsWith(prefix)) return null;
  return path.slice(prefix.length);
}

// Each file the diff touches (added, deleted, renamed, modified) mapped to the
// new-side line numbers it adds. A finding with `line: null` may name any key;
// a finding with a line number must name a line in that file's set.
export function changedLines(diff: string): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>();
  const touch = (path: string): Set<number> => {
    let s = lines.get(path);
    if (s === undefined) {
      s = new Set();
      lines.set(path, s);
    }
    return s;
  };
  let file: Set<number> | null = null;
  let inHunk = false;
  let n = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = null;
      inHunk = false;
      const rest = line.slice(11);
      const mid = (rest.length - 1) / 2;
      if (Number.isInteger(mid) && rest[mid] === " ") {
        const a = parseDiffPath(rest.slice(0, mid), "a/");
        const b = parseDiffPath(rest.slice(mid + 1), "b/");
        if (a !== null && a === b) touch(a);
      }
    } else if (!inHunk && line.startsWith("rename from ")) {
      const path = parseDiffPath(line.slice(12));
      if (path !== null) touch(path);
    } else if (!inHunk && line.startsWith("rename to ")) {
      const path = parseDiffPath(line.slice(10));
      if (path !== null) touch(path);
    } else if (!inHunk && line.startsWith("+++ ")) {
      const path = parseDiffPath(line.slice(4), "b/");
      file = path === null ? null : touch(path);
    } else if (line.startsWith("@@ ")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      inHunk = m !== null;
      n = m === null ? 0 : Number(m[1]);
    } else if (inHunk && line.startsWith("+")) {
      file?.add(n++);
    } else if (inHunk && line.startsWith(" ")) {
      n++;
    }
  }
  return lines;
}

export function parseDiffChangedLines(diff: string): ChangedFile[] {
  return [...changedLines(diff).entries()].map(([path, set]) => ({
    path,
    lines: [...set].sort((a, b) => a - b),
  }));
}
