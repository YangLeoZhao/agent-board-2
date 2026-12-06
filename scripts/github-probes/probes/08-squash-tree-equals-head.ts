import { must } from "../github.ts";
import { type Probe, pr, ready, verdict } from "../sandbox.ts";

export const probe: Probe = {
  name: "08-squash-tree-equals-head",
  assumption: "A squash merge of an up-to-date head produces a tree identical to the head's.",
  async run(ctx) {
    const p = await pr(ctx, "08", { "probes/probe-08.txt": `${ctx.run}\n` });
    await ready(ctx, p);
    const merged: string = must(await ctx.reviewer.merge(p.number, p.head), 200).body.sha;
    const tree = async (sha: string): Promise<string> => must(await ctx.reviewer.commit(sha), 200).body.tree.sha;
    const [mergedTree, headTree] = [await tree(merged), await tree(p.head)];
    return verdict(mergedTree === headTree, { head: p.head, merged, head_tree: headTree, merged_tree: mergedTree });
  },
};
