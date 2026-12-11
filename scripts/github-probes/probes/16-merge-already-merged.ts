import { must } from "../github.ts";
import { type Probe, answer, getPr, pr, ready } from "../sandbox.ts";

export const probe: Probe = {
  name: "16-merge-already-merged",
  assumption: "Merging a pull request that is already merged returns a refusal status while the PR reads back as merged.",
  async run(ctx) {
    const p = await pr(ctx, "16", { "probes/probe-16.txt": `${ctx.run}\n` });
    await ready(ctx, p);
    const first = must(await ctx.reviewer.merge(p.number, p.head), 200);
    const again = await ctx.reviewer.merge(p.number, p.head);
    const after = await getPr(ctx, p.number);
    return {
      status: "answered",
      observed: {
        first: answer(first),
        again: answer(again),
        merged: after.merged,
        state: after.state,
      },
    };
  },
};
