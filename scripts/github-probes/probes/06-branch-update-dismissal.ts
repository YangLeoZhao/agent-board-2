import { must } from "../github.ts";
import { type Probe, land, poll, pr, reviewState } from "../sandbox.ts";

export const probe: Probe = {
  name: "06-branch-update-dismissal",
  // No expected answer: the design works either way. An App cannot be a code owner and the
  // probes cannot act as the owner, so the approval measured is the reviewer App's.
  assumption:
    "Whether a clean merge of main into the branch dismisses a code owner's approval sets how often design §6.5 asks the owner twice.",
  async run(ctx) {
    const p = await pr(ctx, "06", { "probes/probe-06.txt": `${ctx.run}\n` });
    const id: number = must(await ctx.reviewer.review(p.number, p.head, "APPROVE"), 200).body.id;
    const main = await land(ctx, "06-main", { "probes/probe-06-main.txt": `${ctx.run}\n` });
    const update = must(await ctx.builder.mergeBranch(p.name, "main"), 201);
    const state = await poll(ctx.clock, () => reviewState(ctx, p.number, id), (s) => s === "DISMISSED", ctx.time.minute, ctx.time.pollMs);
    return {
      status: "answered",
      observed: {
        dismissed: state.done,
        review_state: state.value,
        approved_at: p.head,
        main,
        updated_head: update.body.sha,
      },
    };
  },
};
