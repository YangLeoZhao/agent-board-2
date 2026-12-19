import { type Json, must } from "../github.ts";
import { type Ctx, type Pr, type Probe, land, poll, pr, write } from "../sandbox.ts";

const PATH = "probes/probe-06.txt";
const LINES = ["one", "two", "three", "four", "five", "six", "seven"];

const review = async (ctx: Ctx, p: Pr, id: number): Promise<Json> =>
  (must(await ctx.reviewer.reviews(p.number), 200).body as Json[]).find((r) => r.id === id) ?? null;

// What an App can read of main's review rules. The sandbox uses classic protection, which needs the
// Administration permission neither App has: expect 403 there and no rulesets. The rules themselves are seen
// in the rehearsal's read as Leo (scripts/e2e/real.ts reviewRules); this records only what the probe was told.
async function rules(ctx: Ctx) {
  const classic = await ctx.reviewer.protection("main");
  const reviews = classic.body?.required_pull_request_reviews ?? null;
  const rulesets = await ctx.reviewer.rules("main");
  return {
    protection: { status: classic.status, message: classic.body?.message ?? null },
    dismiss_stale_reviews: reviews?.dismiss_stale_reviews ?? null,
    require_code_owner_reviews: reviews?.require_code_owner_reviews ?? null,
    require_last_push_approval: reviews?.require_last_push_approval ?? null,
    required_approving_review_count: reviews?.required_approving_review_count ?? null,
    rulesets: { status: rulesets.status, rules: Array.isArray(rulesets.body) ? rulesets.body.map((x: Json) => ({ type: x.type, parameters: x.parameters ?? null })) : null },
  };
}

// What became of the approval `id` once the head moved from `from` to `to`, as the reviews API and the
// pull request's review decision report it: moved (`on_head`), left (`on_old_head`) or dismissed. With
// the review as it stood before, who wrote it and the new head, and what the App could read of main's rules.
async function fate(ctx: Ctx, p: Pr, id: number, from: string, to: string, before: Json, rulesNow: Json) {
  const r = (await poll(ctx.clock, () => review(ctx, p, id), (v) => v === null || v.state === "DISMISSED" || v.commit_id === to, ctx.time.minute, ctx.time.pollMs)).value;
  // GraphQL answers 200 with `errors` when it fails: a failed read is recorded in this case as
  // `review_decision_error` (the decision then null and not an answer); a null decision with no error is one.
  const g = must(await ctx.reviewer.reviewDecision(p.number), 200).body;
  const pull = g?.data?.repository?.pullRequest;
  const failed = (g?.errors?.length ?? 0) > 0 || pull == null;
  const decision = failed ? null : (pull.reviewDecision ?? null);
  const made = must(await ctx.reviewer.repoCommit(to), 200).body;
  return {
    rules: rulesNow,
    before: { state: before?.state ?? null, commit_id: before?.commit_id ?? null },
    review_by: before?.user?.login ?? null,
    head_by: { author: made.author?.login ?? null, committer: made.committer?.login ?? null },
    head: to,
    commit_id: r?.commit_id ?? null,
    state: r?.state ?? null,
    submitted_at: r?.submitted_at ?? null,
    on_head: r?.commit_id === to,
    on_old_head: r?.commit_id === from,
    review_decision: decision,
    review_decision_error: failed ? `not read: ${JSON.stringify(g).slice(0, 500)}` : null,
  };
}

export const probe: Probe = {
  name: "06-branch-update-dismissal",
  // No expected answer: the design works either way. An App cannot be a code owner and the
  // probes cannot act as the owner, so the approval measured is the reviewer App's. Each case
  // answers one row of REVIEW_ACROSS (server/sim/github.ts), which the three fakes follow.
  // With "dismiss stale approvals" on (design §10.1, D5), GitHub dismissed on a content push, and on its
  // own merge of main both kept the approval (Dec 10, Dec 15) and dismissed it (Dec 17): each case records
  // who made the move and what the App could read of the rules; the rehearsal logs the rules themselves.
  assumption:
    "With stale approvals dismissed on new commits, which head GitHub reports an approval on after the branch moves (GitHub's merge of main, the same with the diff's context moved, a merge of main pushed with git, a content push) sets how often design §6.5 asks the owner twice.",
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
    // Read just before each move: the review as it stands, and main's review rules.
    let pre: [Json, Json] = [null, null];
    const ahead = async () => (pre = [await review(ctx, p, id), await rules(ctx)]);
    const moved = async (to: string) => {
      const o = await fate(ctx, p, id, head, to, ...pre);
      head = to;
      await again(o);
      return o;
    };

    // (a) GitHub's merge of main, as the factory updates a branch; main's change is in another file.
    await land(ctx, "06-main", { "probes/probe-06-main.txt": `${ctx.run}\n` });
    await ahead();
    const api_update = await moved(must(await ctx.builder.mergeBranch(p.name, "main"), 201).body.sha);
    // (a') The same, where main's edit sits two lines from the change: the diff's context moves (probe 10).
    await land(ctx, "06-near", { [PATH]: `${[...LINES.slice(0, 4), "five on main", ...LINES.slice(5)].join("\n")}\n` });
    await ahead();
    const api_update_near = await moved(must(await ctx.builder.mergeBranch(p.name, "main"), 201).body.sha);
    // (c) A merge of main made with git and pushed, as a person or a runner would make it.
    await land(ctx, "06-git", { "probes/probe-06-git.txt": `${ctx.run}\n` });
    await ahead();
    const push = await ctx.gitPush(p.name, {}, { mergeMain: true });
    const git_merge = push.exitCode === 0 ? await moved(must(await ctx.builder.getRef(p.name), 200).body.object.sha) : null;
    // (b) A commit that changes the diff.
    await ahead();
    const content_push = await moved(await write(ctx, p.name, "probes/probe-06-more.txt", `${ctx.run}\n`));
    return {
      status: "answered",
      observed: { approved_at, api_update, api_update_near, git_merge, git_push: { exit_code: push.exitCode, output: push.output }, content_push },
    };
  },
};
