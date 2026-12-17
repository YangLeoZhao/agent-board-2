import { type Json, must } from "../github.ts";
import { type Ctx, type Pr, type Probe, land, poll, pr, write } from "../sandbox.ts";

const PATH = "probes/probe-06.txt";
const LINES = ["one", "two", "three", "four", "five", "six", "seven"];

// What became of the approval `id` once the head moved from `from` to `to`, as the reviews API and the
// pull request's review decision report it: moved (`on_head`), left (`on_old_head`) or dismissed.
async function fate(ctx: Ctx, p: Pr, id: number, from: string, to: string) {
  const read = async (): Promise<Json> => (must(await ctx.reviewer.reviews(p.number), 200).body as Json[]).find((r) => r.id === id) ?? null;
  const r = (await poll(ctx.clock, read, (v) => v === null || v.state === "DISMISSED" || v.commit_id === to, ctx.time.minute, ctx.time.pollMs)).value;
  const decision = must(await ctx.reviewer.reviewDecision(p.number), 200).body?.data?.repository?.pullRequest?.reviewDecision ?? null;
  return {
    head: to,
    commit_id: r?.commit_id ?? null,
    state: r?.state ?? null,
    submitted_at: r?.submitted_at ?? null,
    on_head: r?.commit_id === to,
    on_old_head: r?.commit_id === from,
    review_decision: decision,
  };
}

export const probe: Probe = {
  name: "06-branch-update-dismissal",
  // No expected answer: the design works either way. An App cannot be a code owner and the
  // probes cannot act as the owner, so the approval measured is the reviewer App's. Each case
  // answers one row of REVIEW_ACROSS (server/sim/github.ts), which the three fakes follow.
  assumption:
    "Which head GitHub reports an approval on after the branch moves (GitHub's merge of main, the same with the diff's context moved, a merge of main pushed with git, a content push) sets how often design §6.5 asks the owner twice.",
  async run(ctx) {
    await land(ctx, "06-base", { [PATH]: `${LINES.join("\n")}\n` });
    const p = await pr(ctx, "06", { [PATH]: `${[...LINES.slice(0, 6), `seven ${ctx.run}`].join("\n")}\n` });
    let head = p.head;
    let id: number = must(await ctx.reviewer.review(p.number, head, "APPROVE"), 200).body.id;
    const approved_at = head;
    // After each case, an approval standing on the head for the next one.
    const again = async (o: { state: string | null; on_head: boolean }) => {
      if (!(o.state === "APPROVED" && o.on_head)) id = must(await ctx.reviewer.review(p.number, head, "APPROVE"), 200).body.id;
    };
    const moved = async (to: string) => {
      const o = await fate(ctx, p, id, head, to);
      head = to;
      await again(o);
      return o;
    };

    // (a) GitHub's merge of main, as the factory updates a branch; main's change is in another file.
    await land(ctx, "06-main", { "probes/probe-06-main.txt": `${ctx.run}\n` });
    const api_update = await moved(must(await ctx.builder.mergeBranch(p.name, "main"), 201).body.sha);
    // (a') The same, where main's edit sits two lines from the change: the diff's context moves (probe 10).
    await land(ctx, "06-near", { [PATH]: `${[...LINES.slice(0, 4), "five on main", ...LINES.slice(5)].join("\n")}\n` });
    const api_update_near = await moved(must(await ctx.builder.mergeBranch(p.name, "main"), 201).body.sha);
    // (c) A merge of main made with git and pushed, as a person or a runner would make it.
    await land(ctx, "06-git", { "probes/probe-06-git.txt": `${ctx.run}\n` });
    const push = await ctx.gitPush(p.name, {}, { mergeMain: true });
    const git_merge = push.exitCode === 0 ? await moved(must(await ctx.builder.getRef(p.name), 200).body.object.sha) : null;
    // (b) A commit that changes the diff.
    const content_push = await moved(await write(ctx, p.name, "probes/probe-06-more.txt", `${ctx.run}\n`));
    return {
      status: "answered",
      observed: { approved_at, api_update, api_update_near, git_merge, git_push: { exit_code: push.exitCode, output: push.output }, content_push },
    };
  },
};
