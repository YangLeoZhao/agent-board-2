import type { Json } from "../github.ts";
import { type Probe, answer, branch, judge, land, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "07-merge-branch-answers",
  assumption: '"Merge a branch" returns the new commit at once, and reports a conflict as a distinct answer.',
  async run(ctx) {
    const clean = await branch(ctx, "07-clean", { "probes/probe-07-clean.txt": `${ctx.run}\n` });
    const conflict = await branch(ctx, "07-conflict", { "probes/probe-07.txt": `${ctx.run} from the branch\n` });
    const main = await land(ctx, "07-main", { "probes/probe-07.txt": `${ctx.run} from main\n` });
    const merged = await ctx.builder.mergeBranch(clean.name, "main");
    judge(merged, "mergeBranch");
    const commit = merged.status === 201 ? await ctx.builder.commit(merged.body.sha) : null;
    const parents: string[] = commit?.status === 200 ? commit.body.parents.map((x: Json) => x.sha) : [];
    const repoCommit = merged.status === 201 ? await ctx.reviewer.repoCommit(merged.body.sha) : null;
    const committerLogin: string | null = repoCommit?.status === 200 ? (repoCommit.body?.committer?.login ?? null) : null;
    const verified: boolean | null =
      repoCommit?.status === 200 ? (repoCommit.body?.commit?.verification?.verified ?? null) : null;
    // Recorded for the adapter, not asserted: a second merge with nothing left to bring in.
    const again = await ctx.builder.mergeBranch(clean.name, "main");
    const conflicted = await ctx.builder.mergeBranch(conflict.name, "main");
    const conflictRefused = judge(conflicted, "mergeBranch") === "refused";
    // An empty `head` is refused, distinctly from a 409 conflict: run 48788191511 answered 404 "Head does not
    // exist" where 422 was expected (#195). updateBranch reads both as `error`; which one came is recorded.
    const invalid = await ctx.builder.mergeBranch(clean.name, "");
    return verdict(
      // A clean merge that answered 204 has no commit to read, so its parents are empty.
      parents.includes(main) &&
        parents.includes(clean.head) &&
        committerLogin === "web-flow" &&
        verified === true &&
        conflictRefused &&
        (invalid.status === 404 || invalid.status === 422),
      {
        main,
        clean: {
          ...answer(merged),
          sha: merged.body?.sha ?? null,
          commit_read: commit?.status ?? null,
          parents,
          committer_login: committerLogin,
          verified,
        },
        nothing_to_merge: answer(again),
        conflict: answer(conflicted),
        invalid: answer(invalid),
      },
    );
  },
};
