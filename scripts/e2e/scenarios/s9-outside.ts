// Design §6.9: someone else touches the PR. Each ticket asks for one file; once its PR is open the
// scenario pushes a CI rule that never finishes (common.ts holdCi), so the person acts while the
// ticket is in `ci`, and everything the ticket asks for stays in place:
//   a push to the PR that takes the scenario's rule out (the diff is the ticket's alone again):
//     OtherPush at that push's head, CI and review again, merged;
//   closing the PR: parked with pr-closed;
//   merging it on GitHub around the factory: parked with merged-outside, and a fault. Branch protection
//     binds Leo too (setup record 1.5), so he does what it asks first, with the factory halted so that it
//     does not merge the PR itself: a push takes the hold out, CI passes, the branch is brought up to date
//     if main moved, he approves the head he checked, and merges; then the factory is resumed.
// Someone merging something else into main is §6.4's MainAdvances.
import type { Ticket } from "../owner.ts";
import { assert, type Scenario, type World } from "../world.ts";
import { approved, ciRuleFile, eventually, fresh, holdCi, otherPushAt } from "./common.ts";

// Leo merges the PR around the factory as branch protection lets him, with the factory halted: the hold out,
// CI green, the branch updated from main if main moved, the head he checked approved and merged. The update
// names the head it updates, and its result must be that update (a merge of that head and main) before he
// approves anything. Returns whether the branch had to be updated.
export async function mergeAround(w: World, held: Ticket): Promise<boolean> {
  const o = w.owner;
  await o.halt("e2e 6.9: a person merges the PR around the factory");
  try {
    const freed = await w.push(held.branch!, { [ciRuleFile(held.id)]: null }, "a person takes the CI hold out");
    let t = await o.until(held.id, "CI green at the person's push", (x) => x.head_sha === freed && x.ci === "pass", w.patienceMs, true);
    const behind = !t.up_to_date;
    if (behind) {
      const main = await w.mainSha();
      await w.updatePr(held.pr_number!, freed);
      t = await o.until(held.id, "CI green on the updated branch", (x) => x.head_sha !== freed && x.up_to_date && x.ci === "pass", w.patienceMs, true);
      const ps = await w.parents(t.head_sha!);
      if (!(ps.length === 2 && ps[0] === freed && ps[1] === main)) {
        throw new Error(`T${held.id}: ${t.head_sha!.slice(0, 8)} is not the update of ${freed.slice(0, 8)} with main ${main.slice(0, 8)} (parents ${ps.join(", ")}); nothing approved`);
      }
    }
    await w.approvePr(held.pr_number!, t.head_sha!);
    await w.mergePr(held.pr_number!, t.head_sha!);
    return behind;
  } finally {
    await o.resume();
  }
}

export const outside: Scenario = {
  id: "6.9",
  title: "someone else pushes to, closes, or merges the PR",
  asserts: 3,
  async run(w) {
    const o = w.owner;
    const inCi = async (name: string) => {
      const f = fresh(name);
      return holdCi(w, await approved(w, "6.9", f.words, { build: [{ write: { [f.path]: f.text } }] }), "hang");
    };

    const pushed = await inCi("pushed");
    const sha = await w.push(pushed.branch!, { [ciRuleFile(pushed.id)]: null }, "a person removes the CI rule");
    await o.phase(pushed.id, "merged", w.patienceMs);
    assert(await otherPushAt(o, pushed.id, sha), "the person's push was seen as OtherPush");

    const closed = await inCi("closed");
    await w.closePr(closed.pr_number!);
    const c = await o.phase(closed.id, "parked", w.patienceMs);
    assert(c.park_reason === "pr-closed", `parked with pr-closed, not ${c.park_reason}`);

    const merged = await inCi("outside");
    w.log(`6.9: merged around the factory${(await mergeAround(w, merged)) ? ", after updating the branch from main" : ""}`);
    const m = await o.phase(merged.id, "parked", w.patienceMs);
    assert(m.park_reason === "merged-outside", `parked with merged-outside, not ${m.park_reason}`);
    await eventually("a merged-outside fault for it", async () => (await o.faults()).some((f) => f.class === "merged-outside" && f.subject === `T${merged.id}`), w.patienceMs);
  },
};
