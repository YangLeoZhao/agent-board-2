import type { Json } from "../github.ts";
import { must } from "../github.ts";
import { type Probe, answer, branch, getPr, green, judge, poll, pr, settled, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "15-github-owner-path",
  assumption: "A pull request that changes `.github/` asks for the owner and cannot merge without his approval.",
  async run(ctx) {
    const p = await pr(ctx, "15", { ".github/probe-15.txt": `${ctx.run}\n` });
    const asked = await poll(
      ctx.clock,
      () => getPr(ctx, p.number),
      (x: Json) => x.requested_reviewers.length > 0,
      // Reviewer requests are filled asynchronously, as in probe 11. The sandbox is on a
      // personal account, which has no teams, so the owner is a user.
      ctx.time.minute,
      ctx.time.pollMs,
    );
    const owners: string[] = asked.value.requested_reviewers.map((u: Json) => u.login);
    // Everything else the branch rules ask for, so the owner is the only one missing.
    await green(ctx, p);
    must(await ctx.reviewer.review(p.number, p.head, "APPROVE"), 200);
    const before = await settled(ctx, p.number);
    const merge = await ctx.reviewer.merge(p.number, p.head);
    const refused = judge(merge, "mergeBlocked") === "refused";
    const after = await getPr(ctx, p.number);
    // Recorded, not judged: a workflow file needs the Workflows permission, which the builder App must never have.
    const w = await branch(ctx, "15-workflow", {});
    const workflow = await ctx.builder.putFile(w.name, ".github/workflows/probe-15.yml", "# probe 15: the builder App must not write this\n", null);
    return verdict(owners.length > 0 && refused && !after.merged, {
      owners,
      mergeable_state: before.mergeable_state,
      merge: answer(merge),
      merged: after.merged,
      workflow_write: answer(workflow),
    });
  },
};
