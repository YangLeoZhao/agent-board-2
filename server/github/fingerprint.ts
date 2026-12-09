// Diff fingerprint (`diff_fp`) over GitHub's `compare main...head` response.
// Identifies a PR's own changes independent of which `main` commit they sit on:
// sorted by filename, each file contributes [status, filename, previous_filename,
// patch-without-hunk-line-numbers | blob-sha]. Returns null when GitHub truncates
// the comparison so callers fail closed and re-request review.

import { createHash } from "node:crypto";
import type { Hash } from "../../core/types.ts";

// GitHub's compare endpoint caps `files` at 300 entries.
export const COMPARE_FILE_LIMIT = 300;

export interface CompareFile {
  readonly status: string;
  readonly filename: string;
  readonly previous_filename?: string | null;
  readonly patch?: string | null;
  readonly sha?: string | null;
  readonly additions?: number;
  readonly deletions?: number;
  readonly changes?: number;
}

export interface CompareResponse {
  readonly files?: readonly CompareFile[] | null;
  readonly truncated?: boolean;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm;

export function diffFingerprint(compare: CompareResponse): Hash | null {
  if (compare.truncated === true || !Array.isArray(compare.files)) return null;
  if (compare.files.length >= COMPARE_FILE_LIMIT) return null;

  const sorted = [...compare.files].sort((a, b) =>
    a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0,
  );

  const entries: [string, string, string | null, string][] = [];
  for (const f of sorted) {
    let body: string;
    if (typeof f.patch === "string") {
      body = f.patch.replace(HUNK_HEADER, "@@ @@");
    } else {
      // GitHub omits `patch` both for binary/mode-only files (changes === 0)
      // and for text files whose diff was truncated (changes > 0).
      const lineChanges = (f.changes ?? 0) + (f.additions ?? 0) + (f.deletions ?? 0);
      if (lineChanges > 0 || typeof f.sha !== "string" || f.sha === "") return null;
      body = f.sha;
    }
    entries.push([f.status, f.filename, f.previous_filename ?? null, body]);
  }

  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
