// Design §6.5: a ticket on the owner's paths waits, after CI and the review, for the code owner's
// approval on GitHub, and merges once Leo approves the pull request. GitHub has both kept and dismissed
// an approval across its own merge of main (#207), so this asserts what holds either way:
//   an update: while A waits on the owner, the scenario lands a ticket elsewhere, so A is behind main
//     when it takes the slot and is updated. Leo answers each ask. A merges only with an approval the
//     reading shows on the merged head with that diff's fingerprint, and it asked the owner once plus
//     once for each update after which the reading showed no approval (`clean-dismissed`);
//   a content change: with the factory halted, Leo approves C and then pushes a change to its file.
//     Resumed, C goes through CI and the review again and asks the owner a second time, for that diff.
import type { Logged } from "../owner.ts";
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh, otherPushAt } from "./common.ts";

// The reading an event carries, and whether it shows the owner's approval of the head's own diff.
const reading = (e: Logged): any => (e.kind === "PrObserved" ? e.payload : e.payload?.observation ?? null);
const approves = (r: any): boolean => r?.owner_review?.state === "approved" && r.owner_review.sha === r.head_sha && r.owner_review.fp === r.diff_fp;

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
    let asked = first.head_sha!;
    for (let asks = 1; ; asks++) {
      w.log(`6.5: the owner approves T${a} at ${asked.slice(0, 8)} (ask ${asks})`);
      await w.approvePr(first.pr_number!);
      const t = await o.until(a, "merged, or asking the owner again", (x) => x.phase === "merged" || (x.waiting.on === asking && x.head_sha !== asked), w.patienceMs, true);
      if (t.phase === "merged") break;
      if (asks >= 3) throw new Error(`T${a}: asked the owner ${asks + 1} times`);
      asked = t.head_sha!;
    }
    const merged = await o.ticket(a);
    const ev = (await o.events(a)).filter((e) => e.rejected === null);
    const updates = ev.filter((e) => e.kind === "BranchAnswered" && e.actions.includes("UpdateBranch")).map((e) => (approves(reading(e)) ? "kept" : "dismissed"));
    const before = ev.slice(0, ev.findIndex((e) => e.kind === "MergeAnswered" && e.payload?.outcome === "merged"));
    const lastRead = before.map(reading).filter((r) => r?.head_sha === merged.head_sha).at(-1);
    const aa = ev.flatMap((e) => [...e.actions]);
    const dismissed = updates.filter((u) => u === "dismissed").length;
    assert(updates.length > 0 && approves(lastRead) && count(aa, "ToOwner") === 1 + dismissed && count(aa, "OwnerApprove") === 1 + dismissed,
      `merged with the owner's approval of the merged diff, asked once plus once per dismissed update (updates: ${updates.join(", ") || "none"}): ${aa.join(" ")}`);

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
