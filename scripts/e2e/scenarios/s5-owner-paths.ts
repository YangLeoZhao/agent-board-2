// Design §6.5: a ticket on the owner's paths waits, after CI and the review, for the code owner's
// approval on GitHub, and merges once Leo approves the pull request. GitHub has both kept and dismissed
// an approval across its own merge of main (#207), so this asserts what holds either way:
//   an update: while A waits on the owner, the scenario lands a ticket elsewhere, so A is behind main
//     when it takes the slot and is updated. Leo answers each ask. A merges only while the reading of the
//     merged head shows the very reviews the factory took, for the diff it took them for (#180), and asked
//     once plus once for each time the approval was ended (dismissed on the update, revoked, or a new
//     head): `ownerAsks` in common.ts;
//   a content change: with the factory halted, Leo approves C and then pushes a change to its file.
//     Resumed, C goes through CI and the review again and, before any merge, asks the owner a second
//     time: at the person's head if the review accepts it, or at the head of the rework it asks for
//     (#221, which may put back the very diff first approved). Leo answers each ask wherever it lands.
// `review` is what the scripted agent's review says of the person's push (local runs, both in
// scripts/e2e/scenarios.test.ts); the real model decides for itself, and either way must pass.
import { assert, type Scenario } from "../world.ts";
import { actions, answerAsks, approved, fresh, otherPushAt, ownerAsks } from "./common.ts";

export const ownerPathsWith = (review: "approve" | "changes"): Scenario => ({
  id: "6.5",
  title: "a ticket on the owner's paths",
  asserts: 5,
  async run(w) {
    const o = w.owner;
    const asking = "owner:github-review";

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
      { build: [{ write: { [path]: "alpha\n" } }], ...(review === "changes" ? { changes_on: "beta" } : {}) });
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
    // What C did since its log took the person's push to `sha`, and whether the rework a later review asked for
    // brought it to a head: by the build's `BuildPush`, or, when the rework's push is read before its report, by an
    // `OtherPush` to the head that build reports pushing (the report is then stale).
    const log = (await o.events(c)).filter((e) => e.rejected === null);
    const headOf = (e: (typeof log)[number]) => e.payload?.head_sha ?? e.payload?.observation?.head_sha;
    const since = log.slice(log.findIndex((e) => e.actions.includes("OtherPush") && headOf(e) === sha) + 1);
    const did = since.flatMap((e) => [...e.actions]);
    const changes = since.findIndex((e) => e.actions.includes("ReviewChanges"));
    const after = changes < 0 ? [] : since.slice(changes);
    const built = (h: string, push: boolean) => after.some((e) => e.kind === "JobReported" && e.payload?.result?.pushed === h && (!push || e.actions.includes("BuildPush")));
    const reworkedTo = (h: string) => built(h, true) || (built(h, false) && after.some((e) => e.actions.includes("OtherPush") && headOf(e) === h));
    // Asked once since the push, before any merge call: at the person's head with no review asking for changes,
    // or at the head the rework that review asked for brought it to.
    const where = ask2.head_sha === sha && changes < 0 ? "the person's head" : reworkedTo(ask2.head_sha!) ? "the rework's head" : null;
    const asked2 = ask2.phase === "owner" && where !== null && did.filter((a) => a === "ToOwner").length === 1 && !did.includes("RequestMerge");
    // Otherwise fail before Leo approves anything, so no unexpected revision merges under his approval.
    assert(asked2, `T${c}: after the person's push at ${sha.slice(0, 8)}, asked the owner again before any merge, at ${where}: phase ${ask2.phase} at ${ask2.head_sha?.slice(0, 8)}: ${(await actions(o, c)).join(" ")}`);
    w.log(`T${c}: the review ${where === "the person's head" ? "accepted" : "asked for changes to"} the person's push; asked again at ${where}`);
    // C may be behind main by then (built before A's merge was read): an update after this approval asks again if dismissed.
    const cm = await answerAsks(w, c, ask2.head_sha!, ask2.pr_number!);
    const y = ownerAsks(await o.events(c), cm.head_sha!);
    assert(cm.phase === "merged" && y.approvalOnMergedHead && y.unexplained === 0 && y.ended.otherPush === 1 && y.toOwner === 1 + y.endings && y.ownerApprove === 1 + y.endings,
      `a content change after the approval asks the owner again, and each later ask follows an ending of the approval: ${JSON.stringify(y)} ${(await actions(o, c)).join(" ")}`);
  },
});

export const ownerPaths = ownerPathsWith("approve");
