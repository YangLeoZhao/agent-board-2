import { must } from "../github.ts";
import { type Probe, answer, green, mergeableNow, pr, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "04-author-cannot-approve",
  assumption:
    "An App cannot approve a PR it authored, and an approval by another App counts as the required review.",
  async run(ctx) {
    const p = await pr(ctx, "04", { "probes/probe-04.txt": `${ctx.run}\n` });
    await green(ctx, p);
    const own = await ctx.builder.review(p.number, p.head, "APPROVE");
    must(await ctx.reviewer.review(p.number, p.head, "APPROVE"), 200);
    const state = (await mergeableNow(ctx, p.number)).mergeable_state;
    const merge = await ctx.reviewer.merge(p.number, p.head);
    return verdict(own.status !== 200 && merge.status === 200, {
      builder_approves_own: answer(own),
      mergeable_state: state,
      merge_after_reviewer_approval: answer(merge),
    });
  },
};
