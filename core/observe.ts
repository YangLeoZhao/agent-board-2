// From a reading of GitHub to spec actions: the eight ordered rules. This is the
// one layer with no spec behind it, so it stays small and pure.
//
// `step` applies the rules one at a time, each on the row as the rules before
// it left it, and each only if its action's guard holds. `actionsFromReading`
// evaluates them all on one row, which is what the rules say of a row that no
// earlier rule changes.
import type { CiResult, Head } from "./ticket.ts";
import type { Hash, Observation, OwnerApproval, OwnerReviews, Sha, TicketRow } from "./types.ts";

export type ReadingAction =
  // `merge_sha` is set when someone else merged the PR: the ticket parks with `merged-outside`.
  | { readonly action: "OtherClose"; readonly merge_sha: Sha | null }
  | { readonly action: "OtherPush"; readonly head: Head; readonly head_sha: Sha; readonly diff_fp: Hash | null }
  | { readonly action: "MainAdvances" }
  | { readonly action: "OwnerLaneChange" }
  | { readonly action: "OwnerApprove"; readonly approval: OwnerApproval }
  | { readonly action: "OwnerRevoke" }
  | { readonly action: "CIDone"; readonly result: CiResult; readonly runs: readonly number[] };

// `main` is the name of the main branch (`repo.main` in the config).
export type Rule = (t: TicketRow, o: Observation, main: string) => ReadingAction | null;

// The approval the ticket accepted stands: GitHub still counts the same reviews as approving, on whatever
// commit it reports them, and the diff is the one they were accepted for (#180).
export function ownerStands(t: TicketRow, o: Observation): boolean {
  const r = o.owner_review, a = t.owner_reviews?.accepted ?? null;
  return r?.state === "approved" && a !== null && o.diff_fp !== null && r.id === a.id && o.diff_fp === a.fp;
}

// The approval the ticket may take: the one it accepted, if it stands; or reviews given on the head this diff is
// of that appeared after the ticket read this diff without them. A review already showing at the first reading of
// a diff may have been moved onto it by GitHub, so it never counts as new for that diff; a diff nobody could
// fingerprint takes none. No GitHub time is trusted.
export function ownerTakes(t: TicketRow, o: Observation): OwnerApproval | null {
  const r = o.owner_review, a = t.owner_reviews?.accepted ?? null, seen = t.owner_reviews?.seen ?? null;
  if (r?.state !== "approved" || o.diff_fp === null) return null;
  const ids = r.id.split(",");
  const fresh = r.on_head && seen !== null && seen.fp === o.diff_fp && !ids.some((i) => seen.ids.includes(i));
  // The safety rule stated directly: a review accepted for one diff is not accepted for another. The first-sighting
  // baseline is what normally prevents it (an accepted review shows at the next diff's first reading).
  const elsewhere = a !== null && a.fp !== o.diff_fp && ids.some((i) => a.id.split(",").includes(i));
  return ownerStands(t, o) || (fresh && !elsewhere) ? { id: r.id, fp: o.diff_fp } : null;
}

// The reviews a reading of a new diff on the owner lane finds already approving, counted or not: the ticket's `seen`.
export function ownerSeen(t: TicketRow, o: Observation): OwnerReviews["seen"] {
  const seen = t.owner_reviews?.seen ?? null;
  if (!o.owner_lane || o.diff_fp === null || seen?.fp === o.diff_fp) return seen;
  return { fp: o.diff_fp, ids: o.owner_review?.present.split(",") ?? [] };
}

// The same set of check-run ids: a result already consumed.
export function sameRuns(a: readonly number[], b: readonly number[] | null): boolean {
  if (b === null || a.length !== b.length) return false;
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  return x.every((v, i) => v === y[i]);
}

// A PR that was closed, merged by someone else, or retargeted off `main`.
export function prClosed(o: Observation, main: string): boolean {
  return o.state === "closed" || o.merged || o.base_ref !== main;
}

export const RULES: readonly Rule[] = [
  // 1. Closed, merged by someone else, or retargeted. A reopened PR stays abandoned: the rule needs `pr = open`.
  (t, o, main) =>
    t.pr === "open" && prClosed(o, main)
      ? { action: "OtherClose", merge_sha: o.merged ? (o.merge_sha ?? o.head_sha) : null }
      : null,
  // 2. The head moved.
  (t, o) =>
    t.pr === "open" && o.head_sha !== t.head_sha
      ? {
          action: "OtherPush",
          head: { upToDate: o.behind_by === 0, ownerLane: o.owner_lane },
          head_sha: o.head_sha,
          diff_fp: o.diff_fp,
        }
      : null,
  // 3. Main moved past the head.
  (t, o) => (t.up_to_date && o.behind_by > 0 ? { action: "MainAdvances" } : null),
  // 4. CODEOWNERS changed on main: the PR entered or left the owner lane without its head moving.
  (t, o) => (t.pr === "open" && o.owner_lane !== t.owner_lane ? { action: "OwnerLaneChange" } : null),
  // 5. The owner's approval the ticket accepted no longer stands: dismissed, replaced, or the diff changed.
  (t, o) => (t.owner_lane && t.owner_ok && !ownerStands(t, o) ? { action: "OwnerRevoke" } : null),
  // 6. The owner approved the current diff (after 5: a review that replaced the accepted one is taken at once).
  (t, o) => {
    const approval = t.owner_lane && !t.owner_ok ? ownerTakes(t, o) : null;
    return approval !== null ? { action: "OwnerApprove", approval } : null;
  },
  // 7. CI finished on our head, with runs not consumed before: a stale result after a rerun is not read twice.
  (t, o) =>
    t.ci === "pending" && o.ci.sha === t.head_sha && o.ci.state !== "pending" && !sameRuns(o.ci.runs, t.ci_seen)
      ? { action: "CIDone", result: o.ci.state, runs: o.ci.runs }
      : null,
  // 8. A required check ended but GitHub never closed it, and CI waits for nothing else (#383): a CI error, once a
  // head, before any other result on it. It consumes only the unclosed runs, so a late pass is still read. When
  // every run is unclosed, the first is given twice: sameRuns compares lengths, so the same runs, once closed, are
  // a new result for rule 7.
  (t, o) =>
    t.phase === "ci" && t.ci === "pending" && t.ci_seen === null && t.env_used < t.max_env &&
    o.ci.sha === t.head_sha && o.ci.state === "pending" && o.ci.unclosed !== undefined
      ? {
          action: "CIDone",
          result: "error",
          runs: o.ci.unclosed.length === o.ci.runs.length ? [...o.ci.unclosed, o.ci.unclosed[0]!] : o.ci.unclosed,
        }
      : null,
];

// Rules 1 to 3 change the PR; 4 to 6 are the owner and CI. A merge answer's
// reading applies the second group after the answer's action (core/step.ts, MergeAnswered).
export const PR_RULES: readonly Rule[] = RULES.slice(0, 3);
export const LATER_RULES: readonly Rule[] = RULES.slice(3);

export function actionsFromReading(t: TicketRow, o: Observation, main: string): ReadingAction[] {
  return RULES.map((rule) => rule(t, o, main)).filter((a): a is ReadingAction => a !== null);
}
