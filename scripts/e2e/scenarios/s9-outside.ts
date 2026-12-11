// Design §6.9: someone else touches the PR. Each ticket's build leaves CI waiting (a rule
// that never finishes), so the person acts while the ticket is in `ci`:
//   a push to the PR (one that removes the CI rule): OtherPush, CI and review again, merged;
//   closing the PR: parked with pr-closed;
//   merging it on GitHub around the factory: parked with merged-outside, and a fault.
// Someone merging something else into main is §6.4's MainAdvances.
import { assert, type Scenario } from "../world.ts";
import { actions, approved, ciRuleFile, eventually, fresh } from "./common.ts";

export const outside: Scenario = {
  id: "6.9",
  title: "someone else pushes to, closes, or merges the PR",
  asserts: 3,
  async run(w) {
    const o = w.owner;
    const inCi = async (name: string) => {
      const f = fresh(name);
      const id = await approved(w, "6.9", `${f.words} Add the CI rule below as well; a person may remove it later, which is fine.`,
        { build: [{ write: { [f.path]: f.text }, ci: "hang" }] });
      return o.until(id, "in ci with a PR", (t) => t.phase === "ci" && t.pr_number !== null, w.patienceMs);
    };

    const pushed = await inCi("pushed");
    // The person removes the CI rule and nothing else: what the ticket asks for stands, so a real review can approve.
    await w.push(pushed.branch!, { [ciRuleFile(pushed.id)]: null }, "a person removes the CI rule");
    await o.phase(pushed.id, "merged", w.patienceMs);
    assert((await actions(o, pushed.id)).includes("OtherPush"), "the person's push was seen as OtherPush");

    const closed = await inCi("closed");
    await w.closePr(closed.pr_number!);
    const c = await o.phase(closed.id, "parked", w.patienceMs);
    assert(c.park_reason === "pr-closed", `parked with pr-closed, not ${c.park_reason}`);

    const merged = await inCi("outside");
    await w.mergePr(merged.pr_number!);
    const m = await o.phase(merged.id, "parked", w.patienceMs);
    assert(m.park_reason === "merged-outside", `parked with merged-outside, not ${m.park_reason}`);
    await eventually("a merged-outside fault for it", async () => (await o.faults()).some((f) => f.class === "merged-outside" && f.subject === `T${merged.id}`), w.patienceMs);
  },
};
