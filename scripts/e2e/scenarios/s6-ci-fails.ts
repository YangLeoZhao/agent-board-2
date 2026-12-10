// Design §6.6: CI fails for three of its four causes. A flaky check is run again and costs
// nothing; a change that is wrong fails twice on green main and costs one rework; CI that
// never judged the code (timed out) costs one environment retry. (The fourth, main
// broken, halts the factory and needs the owner to resume: see §6.7's halt.)
import { assert, type Scenario } from "../world.ts";
import { actions, approved } from "./common.ts";

export const ciFails: Scenario = {
  id: "6.6",
  title: "CI fails: flaky, wrong, and broken",
  asserts: 3,
  async run(w) {
    const flaky = await approved(w, "6.6", "Add `e2e/flaky.txt` containing `flaky`, and mark this commit's CI flaky.",
      { build: [{ write: { "e2e/flaky.txt": "flaky\n" }, ci: "flaky" }] });
    const wrong = await approved(w, "6.6", "Add `e2e/wrong.txt` containing `wrong`, with a CI rule that fails; when CI fails, remove the rule.",
      { build: [{ write: { "e2e/wrong.txt": "wrong\n" }, ci: "fail" }, { ci: null }] });
    const broke = await approved(w, "6.6", "Add `e2e/broke.txt` containing `broke`, with a CI rule that times out once.",
      { build: [{ write: { "e2e/broke.txt": "broke\n" }, ci: "error" }] });
    const [f, x, b] = [await w.owner.phase(flaky, "merged", w.patienceMs), await w.owner.phase(wrong, "merged", w.patienceMs), await w.owner.phase(broke, "merged", w.patienceMs)];
    const [af, ax, ab] = [await actions(w.owner, flaky), await actions(w.owner, wrong), await actions(w.owner, broke)];
    assert(af.includes("CiRetry") && f.work_used === 0 && f.env_used === 0, `flaky: run again, no cost: ${af.join(" ")}`);
    assert(ax.includes("CiRetry") && ax.includes("CiBlame") && x.work_used === 1, `wrong: blamed, one rework: ${ax.join(" ")}`);
    assert(ab.includes("CiEnv") && b.env_used >= 1 && b.work_used === 0, `broke: an environment retry, no rework: ${ab.join(" ")}`);
  },
};
