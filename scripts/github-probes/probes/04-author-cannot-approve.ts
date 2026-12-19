import { must } from "../github.ts";
import { type Probe, answer, caughtUp, green, judge, mergeableNow, pr, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "04-author-cannot-approve",
  assumption:
    "An App cannot approve a PR it authored, and an approval by another App counts as the required review.",
  async run(ctx) {
    const p = await pr(ctx, "04", { "probes/probe-04.txt": `${ctx.run}\n` });
    await green(ctx, p);
    const own = await ctx.builder.review(p.number, p.head, "APPROVE");
    const ownRefused = judge(own, "review") === "refused";
    must(await ctx.reviewer.review(p.number, p.head, "APPROVE"), 200);
    const q = await caughtUp(ctx, p);
    const state = (await mergeableNow(ctx, q.number)).mergeable_state;
    const merge = await ctx.reviewer.merge(q.number, q.head);
    return verdict(ownRefused && judge(merge, "mergeBlocked") === "accepted", {
      builder_approves_own: answer(own),
      mergeable_state: state,
      merge_after_reviewer_approval: answer(merge),
    });
  },
};
