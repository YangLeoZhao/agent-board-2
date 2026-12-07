import { must } from "../github.ts";
import { type Probe, poll, pr, reviewState, verdict, write } from "../sandbox.ts";

export const probe: Probe = {
  name: "05-commit-dismisses-approval",
  assumption: "A new commit dismisses earlier approvals.",
  async run(ctx) {
    const path = "probes/probe-05.txt";
    const p = await pr(ctx, "05", { [path]: `${ctx.run}\n` });
    const id: number = must(await ctx.reviewer.review(p.number, p.head, "APPROVE"), 200).body.id;
    const head = await write(ctx, p.name, path, `${ctx.run}\na second commit\n`);
    const state = await poll(ctx.clock, () => reviewState(ctx, p.number, id), (s) => s === "DISMISSED", ctx.time.minute, ctx.time.pollMs);
    return verdict(state.done, { approved_at: p.head, new_head: head, review_state: state.value });
  },
};
