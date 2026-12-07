import { type Probe, answer, getPr, judge, land, pr, ready, settled, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "02-merge-behind-main",
  assumption: "A merge of a head that is behind main is refused.",
  async run(ctx) {
    const p = await pr(ctx, "02", { "probes/probe-02.txt": `${ctx.run}\n` });
    await ready(ctx, p);
    const main = await land(ctx, "02-main", { "probes/probe-02-main.txt": `${ctx.run}\n` });
    const before = await settled(ctx, p.number);
    const merge = await ctx.reviewer.merge(p.number, p.head);
    const after = await getPr(ctx, p.number);
    return verdict(judge(merge, "mergeBlocked") === "refused" && !after.merged, {
      main,
      mergeable_state: before.mergeable_state,
      merge: answer(merge),
      merged: after.merged,
    });
  },
};
