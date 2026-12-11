// Design §6.4: two tickets and a moving main. Both are approved on the same main; the
// first to the slot merges, which leaves the second behind, so the second's branch is
// updated from main, tested again, and merges without a second review. Main moved under
// the second either after its build was pushed (`MainAdvances` on a read) or before
// (the read that came with its `BuildPush` saw it behind, spec `NewHead`); both lead to `UpdateBranch`.
import type { Logged } from "../owner.ts";
import { assert, type Scenario } from "../world.ts";
import { approved, fresh } from "./common.ts";

const done = (es: readonly Logged[]) => es.filter((e) => e.rejected === null);
const seqOf = (es: readonly Logged[], action: string) => done(es).find((e) => e.actions.includes(action))?.seq ?? Infinity;
const pushedBehind = (es: readonly Logged[]) => done(es).some((e) => e.actions.includes("BuildPush") && e.payload?.observation?.behind_by > 0);

export const movingMain: Scenario = {
  id: "6.4",
  title: "two tickets and a moving main",
  asserts: 2,
  async run(w) {
    const [fa, fb] = [fresh("first"), fresh("second")];
    const a = await approved(w, "6.4", fa.words, { build: [{ write: { [fa.path]: fa.text } }] });
    const b = await approved(w, "6.4", fb.words, { build: [{ write: { [fb.path]: fb.text } }] });
    await w.owner.phase(a, "merged", w.patienceMs);
    await w.owner.phase(b, "merged", w.patienceMs);
    const [ea, eb] = [await w.owner.events(a), await w.owner.events(b)];
    const second = seqOf(ea, "MergeOk") < seqOf(eb, "MergeOk") ? eb : ea;
    const acts = done(second).flatMap((e) => [...e.actions]);
    const moved = acts.includes("MainAdvances") || pushedBehind(second);
    assert(moved && acts.includes("UpdateBranch"), `the ticket second to the slot saw main move and was updated: ${acts.join(" ")}`);
    assert(acts.filter((k) => k === "ReviewApprove").length === 1, "the update kept the review: one review");
  },
};
