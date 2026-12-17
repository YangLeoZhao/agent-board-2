import { must } from "../github.ts";
import { type Probe, answer, caughtUp, green, judge, mergeableNow, pr, settled, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "14-conversation-resolution",
  assumption:
    'With "conversations must be resolved" on, an ordinary PR comment does not block a merge, and an unresolved review thread does.',
  async run(ctx) {
    const path = "probes/probe-14.txt";
    const p = await pr(ctx, "14", { [path]: `${ctx.run}\n` });
    const thread: number = must(await ctx.reviewer.reviewComment(p.number, p.head, path, 1), 201).body.id;
    must(await ctx.reviewer.comment(p.number, "probe 14: an ordinary comment"), 201);
    await green(ctx, p);
    // Approved after the thread, so that the approval is the reviewer App's latest review.
    must(await ctx.reviewer.review(p.number, p.head, "APPROVE"), 200);
    const withThread = (await settled(ctx, p.number)).mergeable_state;
    const blocked = await ctx.reviewer.merge(p.number, p.head);
    const threadBlocks = judge(blocked, "mergeBlocked") === "refused";
    if (threadBlocks) must(await ctx.reviewer.deleteReviewComment(thread), 204);
    const withComment = (await mergeableNow(ctx, p.number)).mergeable_state;
    const q = threadBlocks ? await caughtUp(ctx, p) : p;
    const open = threadBlocks ? await ctx.reviewer.merge(q.number, q.head) : blocked;
    return verdict(threadBlocks && judge(open, "mergeBlocked") === "accepted", {
      with_thread: { mergeable_state: withThread, merge: answer(blocked) },
      with_comment_only: { mergeable_state: withComment, merge: answer(open) },
    });
  },
};
