// Diff fingerprint (`diff_fp`) over GitHub's `compare main...head` response.
// Identifies a PR's own changes independent of which `main` commit they sit on:
// sorted by filename, each file contributes [status, filename, previous_filename,
// patch-without-hunk-line-numbers | blob-sha]. Returns null when GitHub truncates
// the comparison, or when a file has neither a patch nor a blob sha, so callers fail
// closed and re-request review.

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
      // GitHub gives no `patch` for a binary or mode-only file, and none for a text file whose diff is
      // large (T446: an added lock file of 2,808 lines, in a complete list of five files). The blob id
      // stands for such a file: its content at the head, or for a removed file the content removed.
      // Equal ids are equal content, so the entry is the same after an update from main unless main
      // changed that file too. One form for every file without a patch, whatever its line counts: a
      // patch starts with `@@` and an id does not, so the two never meet.
      if (typeof f.sha !== "string" || f.sha === "") return null;
      body = f.sha;
    }
    entries.push([f.status, f.filename, f.previous_filename ?? null, body]);
  }

  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

// A compare whose file list cannot be vouched for (#201): no `files` array, or one GitHub cut. An owner
// path past the cut is unseen, and compare pages its commits, never its files: the owner lane is held.
export function listUnverified(c: CompareResponse): boolean {
  return !Array.isArray(c.files) || c.truncated === true || c.files.length >= COMPARE_FILE_LIMIT;
}

// The fingerprint of an empty diff: what a compare with no files gives.
export const EMPTY_DIFF_FP: Hash = diffFingerprint({ files: [] })!;

// GitHub's compare can answer 200 with no files before it has caught up with a push (#195,
// probe 10), and two such answers for different heads give the same EMPTY_DIFF_FP. An open PR
// whose head is not main's has commits of its own, so its empty compare is that lag or a real
// empty diff. Only an independent fact vouches for a real one: the head's tree is its merge base's
// (git objects do not lag), so its own change is nothing. Otherwise the reading is incomplete and read
// again for EMPTY_SETTLE_MS; after that it is reported unverified: no fingerprint, and the owner
// gate held (observe.ts), so no review is carried forward and no merge goes out on it.
export const EMPTY_SETTLE_MS = 30_000;
const EMPTY_KEPT = 1000;

// "diff": the compare is the PR's diff. "empty": a real empty diff. "wait": read again.
// "unverified": still empty past the window, with nothing to vouch for it.
export type CompareVerdict = "diff" | "empty" | "wait" | "unverified";

export interface CompareFacts {
  readonly open: boolean;
  readonly main_sha: string;
  readonly head_sha: string;
  readonly files: number;
  readonly sameTree: boolean; // the head's tree is its merge base's (observe.ts vouchedEmpty)
}

export class EmptyCompares {
  private readonly first = new Map<string, number>();

  judge(c: CompareFacts, now: number): CompareVerdict {
    if (!c.open || c.files > 0 || c.head_sha === c.main_sha) return "diff";
    if (c.sameTree) return "empty";
    const key = `${c.main_sha}...${c.head_sha}`;
    const seen = this.first.get(key);
    if (seen !== undefined) return now - seen >= EMPTY_SETTLE_MS ? "unverified" : "wait";
    if (this.first.size >= EMPTY_KEPT) this.first.delete(this.first.keys().next().value!);
    this.first.set(key, now);
    return "wait";
  }
}
