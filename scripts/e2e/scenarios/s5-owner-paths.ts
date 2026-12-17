// Design §6.5: a ticket on the owner's paths waits, after CI and the review, for the code owner's
// approval on GitHub, and merges once Leo approves the pull request. One ask per change (#180):
//   a clean update: while A waits on the owner, the scenario lands a ticket elsewhere, so A is behind
//     main when it takes the slot. GitHub's merge of main leaves A's diff as it was and reports the
//     approval on the new head (#207), so A merges having asked the owner once;
//   a content change: with the factory halted, Leo approves C and then pushes a change to its file.
//     Resumed, C goes through CI and the review again and asks the owner a second time, for that diff.
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh, otherPushAt } from "./common.ts";

export const ownerPaths: Scenario = {
  id: "6.5",
  title: "a ticket on the owner's paths",
  asserts: 4,
  async run(w) {
    const o = w.owner;
    const asking = "owner:github-review";
    const count = (a: string[], k: string) => a.filter((x) => x === k).length;

    const fa = fresh("owned", "owned");
    const a = await approved(w, "6.5", fa.words, { build: [{ write: { [fa.path]: fa.text } }] });
    const first = await o.until(a, "waiting on the owner", (t) => t.waiting.on === asking, w.patienceMs, true);
    assert(first.phase === "owner" && first.owner_lane, "the ticket is on the owner's lane, waiting for the owner");
    const fb = fresh("elsewhere");
    await o.phase(await approved(w, "6.5", fb.words, { build: [{ write: { [fb.path]: fb.text } }] }), "merged", w.patienceMs);
    w.log(`6.5: main moved; the owner approves T${a} at ${first.head_sha!.slice(0, 8)}`);
    await w.approvePr(first.pr_number!);
    const after = await o.until(a, "merged, or asking the owner again", (t) => t.phase === "merged" || (t.waiting.on === asking && t.head_sha !== first.head_sha), w.patienceMs, true);
    const aa = await actions(o, a);
    assert(after.phase === "merged" && aa.includes("UpdateBranch") && count(aa, "OwnerApprove") === 1 && count(aa, "ToOwner") === 1,
      `a clean update with the diff unchanged, and one ask: ${aa.join(" ")}`);

    const path = `owned/content-${fa.path.split("-").slice(1).join("-")}`;
    const c = await approved(w, "6.5", `Add a file \`${path}\` containing exactly one line, \`alpha\` or \`beta\`: either is what is asked. Write \`alpha\`. Change nothing else.`,
      { build: [{ write: { [path]: "alpha\n" } }] });
    const ask1 = await o.until(c, "waiting on the owner", (t) => t.waiting.on === asking, w.patienceMs, true);
    await o.halt("e2e 6.5: a person changes an approved diff");
    let sha: string;
    try {
      await w.approvePr(ask1.pr_number!);
      await o.until(c, "the approval read", (t) => t.owner_ok, w.patienceMs, true);
      sha = await w.push(ask1.branch!, { [path]: "beta\n" }, "a person changes the owned file after the owner's approval");
      await o.until(c, "the person's push read", (t) => t.head_sha === sha, w.patienceMs, true);
    } finally {
      await o.resume();
    }
    assert(await otherPushAt(o, c, sha), "the person's push was seen as OtherPush");
    const ask2 = await o.until(c, "asking the owner again, or merged", (t) => t.waiting.on === asking || t.phase === "merged", w.patienceMs);
    const ca = await actions(o, c);
    assert(ask2.phase === "owner" && ask2.head_sha === sha && count(ca, "ToOwner") === 2,
      `a content change after the approval asks the owner again, at ${sha.slice(0, 8)}: ${ca.join(" ")}`);
    await w.approvePr(ask2.pr_number!);
    await o.until(c, "merged", (t) => t.phase === "merged" || (t.waiting.on === asking && t.head_sha !== sha), w.patienceMs, true);
  },
};
