// Design §6.6: CI fails for three of its four causes. A flaky check is run again and costs
// nothing; a change that is wrong fails twice on green main and costs one rework; CI that
// never judged the code (timed out) costs one environment retry. Each rule is one the ticket asks
// for, in its final diff exactly as asked (common.ts). (The fourth, main
// broken, halts the factory and needs the owner to resume: see §6.7's halt.)
import { assert, type Scenario } from "../world.ts";
import { actions, approved, fresh } from "./common.ts";

export const ciFails: Scenario = {
  id: "6.6",
  title: "CI fails: flaky, wrong, and broken",
  asserts: 3,
  async run(w) {
    const [ff, fx, fb] = [fresh("flaky"), fresh("wrong"), fresh("broke")];
    const flaky = await approved(w, "6.6", `${ff.words} Add the CI rule below as well.`, { build: [{ write: { [ff.path]: ff.text }, ci: "flaky" }] });
    // Its first build writes the rule `fail`, the build after CI's blame writes `pass`: the final diff is what the ticket asks.
    const wrong = await approved(w, "6.6", `${fx.words} Add the CI rule below as well.`,
      { build: [{ write: { [fx.path]: fx.text }, ci: "fail" }, { ci: "pass" }] });
    const [f, x] = [await w.owner.phase(flaky, "merged", w.patienceMs), await w.owner.phase(wrong, "merged", w.patienceMs)];
    // Approved only once main stops moving: every new head times out once, so an update from main would spend a second retry.
    const broke = await approved(w, "6.6", `${fb.words} Add the CI rule below as well.`, { build: [{ write: { [fb.path]: fb.text }, ci: "error" }] });
    const b = await w.owner.phase(broke, "merged", w.patienceMs);
    const [af, ax, ab] = [await actions(w.owner, flaky), await actions(w.owner, wrong), await actions(w.owner, broke)];
    assert(af.includes("CiRetry") && f.work_used === 0 && f.env_used === 0, `flaky: run again, no cost: ${af.join(" ")}`);
    assert(ax.includes("CiRetry") && ax.includes("CiBlame") && x.work_used === 1, `wrong: blamed, one rework: ${ax.join(" ")}`);
    assert(ab.includes("CiEnv") && b.env_used >= 1 && b.work_used === 0, `broke: an environment retry, no rework: ${ab.join(" ")}`);
  },
};
