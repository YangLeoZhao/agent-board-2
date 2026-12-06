import { type Probe, answer, getPr, green, pr, settled, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "03-merge-needs-approval",
  assumption: "A merge without the required approval is refused, also for the builder App.",
  async run(ctx) {
    const p = await pr(ctx, "03", { "probes/probe-03.txt": `${ctx.run}\n` });
    await green(ctx, p);
    const before = await settled(ctx, p.number);
    const asReviewer = await ctx.reviewer.merge(p.number, p.head);
    const asBuilder = await ctx.builder.merge(p.number, p.head);
    const after = await getPr(ctx, p.number);
    return verdict(asReviewer.status !== 200 && asBuilder.status !== 200 && !after.merged, {
      mergeable_state: before.mergeable_state,
      reviewer: answer(asReviewer),
      builder: answer(asBuilder),
      merged: after.merged,
    });
  },
};
