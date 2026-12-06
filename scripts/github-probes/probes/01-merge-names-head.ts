import { type Probe, answer, getPr, judge, pr, ready, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "01-merge-names-head",
  assumption: "A merge call naming a SHA that is not the head is refused.",
  async run(ctx) {
    const p = await pr(ctx, "01", { "probes/probe-01.txt": `${ctx.run}\n` });
    await ready(ctx, p);
    // The PR's base: a real commit, one behind the head.
    const merge = await ctx.reviewer.merge(p.number, p.base);
    const after = await getPr(ctx, p.number);
    return verdict(judge(merge, "mergeNamingAnotherSha") === "refused" && !after.merged, {
      head: p.head,
      named: p.base,
      merge: answer(merge),
      merged: after.merged,
    });
  },
};
