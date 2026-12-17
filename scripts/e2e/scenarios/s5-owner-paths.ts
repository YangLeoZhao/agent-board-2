// Design §6.5: a ticket on the owner's paths waits, after CI and the review, for the code owner's
// approval on GitHub, and merges once Leo approves the pull request. GitHub has both kept and dismissed
// an approval across its own merge of main (#207), so this asserts what holds either way:
//   an update: while A waits on the owner, the scenario lands a ticket elsewhere, so A is behind main
//     when it takes the slot and is updated. Leo answers each ask. A merges only with an owner approval
//     the reading shows on the merged head (whether it is of that diff the adapter cannot tell yet: #180),
//     and asked once plus once for each time the approval was ended (dismissed on the update, revoked,
//     or a new head): `ownerAsks` in common.ts;
//   a content change: with the factory halted, Leo approves C and then pushes a change to its file.
//     Resumed, C goes through CI and the review again and asks the owner a second time, for that diff.
import { assert, type Scenario } from "../world.ts";
import { actions, answerAsks, approved, fresh, otherPushAt, ownerAsks } from "./common.ts";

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
    const am = await answerAsks(w, a, first.head_sha!, first.pr_number!);
    const x = ownerAsks(await o.events(a), am.head_sha!);
    assert(x.updates.length > 0 && x.approvalOnMergedHead && x.unexplained === 0 && x.ended.otherPush === 0 && x.toOwner === 1 + x.endings && x.ownerApprove === 1 + x.endings,
      `merged with an owner approval on the merged head, asked once plus once per ending of the approval: ${JSON.stringify(x)} ${(await actions(o, a)).join(" ")}`);

    const path = `owned/content-${fa.path.split("-").slice(1).join("-")}`;
    const c = await approved(w, "6.5", `Add a file \`${path}\` containing exactly one line, \`alpha\` or \`beta\`: either is what is asked. Write \`alpha\`. Change nothing else.`,
      { build: [{ write: { [path]: "alpha\n" } }] });
    const ask1 = await o.until(c, "waiting on the owner", (t) => t.waiting.on === asking, w.patienceMs, true);
    await o.halt("e2e 6.5: a person changes an approved diff");
    let sha: string;
    try {
      await w.approvePr(ask1.pr_number!, ask1.head_sha!);
      await o.until(c, "the approval read", (t) => t.owner_ok, w.patienceMs, true);
      sha = await w.push(ask1.branch!, { [path]: "beta\n" }, "a person changes the owned file after the owner's approval");
      await o.until(c, "the person's push read", (t) => t.head_sha === sha, w.patienceMs, true);
    } finally {
      await o.resume();
    }
    assert(await otherPushAt(o, c, sha), "the person's push was seen as OtherPush");
    const ask2 = await o.until(c, "asking the owner again, or merged", (t) => t.waiting.on === asking || t.phase === "merged", w.patienceMs);
    const asked2 = ask2.phase === "owner" && ask2.head_sha === sha && count(await actions(o, c), "ToOwner") === 2;
    // Not asked again at the person's head (merged without asking, or another head after a rework): fail before
    // Leo approves anything, so no unexpected revision merges under his approval.
    if (!asked2) throw new Error(`T${c}: after the person's push at ${sha.slice(0, 8)}, expected an ask there, saw phase ${ask2.phase} at ${ask2.head_sha?.slice(0, 8)}: ${(await actions(o, c)).join(" ")}`);
    // C may be behind main by then (built before A's merge was read): an update after this approval asks again if dismissed.
    const cm = await answerAsks(w, c, sha, ask2.pr_number!);
    const y = ownerAsks(await o.events(c), cm.head_sha!);
    assert(cm.phase === "merged" && y.approvalOnMergedHead && y.unexplained === 0 && y.ended.otherPush === 1 && y.toOwner === 1 + y.endings && y.ownerApprove === 1 + y.endings,
      `a content change after the approval asks the owner again, at ${sha.slice(0, 8)}, and each later ask follows a dismissed update: ${JSON.stringify(y)} ${(await actions(o, c)).join(" ")}`);
  },
};
