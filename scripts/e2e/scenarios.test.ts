// The nine scenarios of design §6 on the local stack (local.ts): the same scripts the owner
// runs against the deployment (main.ts), so a script that is wrong fails here first. A run
// must make the assertions its scenario declares, so one that lost an assertion fails; and
// at the end the events since the start replay to the same end state (replay.ts).
import { afterAll, beforeAll, expect, test } from "vitest";
import { UNLOGGED, type Table } from "../../server/store.ts";
import { LocalStack } from "./local.ts";
import { envFor, replays, snapshotOf, type Taken } from "./replay.ts";
import type { Owner } from "./owner.ts";
import { approved, fresh, holdCi, leaseBoundMs, made, runnerOnline } from "./scenarios/common.ts";
import { SCENARIOS } from "./scenarios/index.ts";
import { runnerDiesWith } from "./scenarios/s3-runner-dies.ts";
import { movingMain } from "./scenarios/s4-moving-main.ts";
import { ownerPathsWith } from "./scenarios/s5-owner-paths.ts";
import { mergeAround } from "./scenarios/s9-outside.ts";
import { counted, type World } from "./world.ts";

let stack: LocalStack;
let start: Taken;
beforeAll(async () => {
  stack = await LocalStack.start();
  start = await snapshotOf(stack.owner);
}, 60_000);
afterAll(async () => {
  await stack?.close();
});

// #207: GitHub has also dismissed the approval across its merge of main; §6.5 holds either way. #221: the review
// of the person's push may accept it (the run in SCENARIOS below) or ask for changes (this one); the same. It runs
// first: the last test before the replay must leave the factory settled, as §6.9's last wait does.
test("§6.5 with GitHub dismissing the owner's approval on a branch update, and the review asking for changes to the person's push", async () => {
  counted.asserts = 0;
  stack.gh.updateFate = "dismissed";
  const s = ownerPathsWith("changes");
  try {
    await s.run(stack);
  } finally {
    stack.gh.updateFate = "moved";
  }
  expect(counted.asserts).toBe(s.asserts);
  expect(stack.lines.some((l) => l.includes("asked again at the rework's head")), "the review asked for changes to the person's push").toBe(true);
}, 120_000);

// §6.9's merge around the factory when main moved under the PR: the branch is updated from main (as Leo,
// GitHub's update-branch) and CI passes again before he approves and merges, all under branch protection.
test("§6.9's merge around the factory, with main moved first, updates the branch and is parked merged-outside", async () => {
  const f = fresh("behind");
  const held = await holdCi(stack, await approved(stack, "6.9", f.words, { build: [{ write: { [f.path]: f.text } }] }), "hang");
  await stack.push("main", { [`e2e/moved-${held.id}.txt`]: "main moved\n" }, "main moves under the PR");
  await stack.owner.until(held.id, "behind main", (t) => !t.up_to_date, stack.patienceMs);
  expect(await mergeAround(stack, held)).toBe(true);
  const t = await stack.owner.phase(held.id, "parked", stack.patienceMs);
  expect(t.park_reason).toBe("merged-outside");
}, 120_000);

// #237: the stack with §6.3's kill changed: the ticket §6.3 makes is `made.id`, and `kill` runs in place of the kill.
function killedBy(kill: (id: number) => Promise<void>): { w: World; made: { id: number } } {
  const made = { id: 0 };
  const o: Owner = Object.create(stack.owner);
  o.create = async (title, body) => (made.id = await stack.owner.create(title, body));
  // The stack keeps its runner: one started through `w` is the stack's to kill.
  const w = Object.create(stack, { owner: { value: o }, killRunner: { value: () => kill(made.id) }, startRunner: { value: () => stack.startRunner() } });
  return { w, made };
}
// The runner was killed since line `since` of the stack's log, and started again after.
const runnerBack = (since: number) => {
  const lines = stack.lines.slice(since);
  const killed = lines.findLastIndex((l) => l.endsWith("runner: killed"));
  return killed !== -1 && lines.findLastIndex((l) => l.endsWith("runner: started")) > killed;
};

// The kill landed late (a password typed late, #237): the ticket merged first. §6.3 fails within the lease's bound,
// saying so, and the runner is started again.
test("§6.3 whose ticket merges before the kill fails within the lease's bound, and leaves the runner running", async () => {
  const since = stack.lines.length;
  let killedAt = 0;
  const { w } = killedBy(async (id) => {
    await stack.owner.phase(id, "merged", stack.patienceMs);
    await stack.killRunner();
    killedAt = Date.now();
  });
  await expect(runnerDiesWith(3_000).run(w)).rejects.toThrow(/assertion failed: the build was still running when the runner was killed \(reported: /);
  expect(Date.now() - killedAt).toBeLessThan(leaseBoundMs(stack));
  expect(runnerBack(since), "the runner started again after the kill").toBe(true);
  await runnerOnline(stack, 10_000);
}, 120_000);

// A failure inside §6.3 after the kill costs the next scenario nothing: its runner is back.
test("a failure inside §6.3 after the kill, then §6.4 passes", async () => {
  const since = stack.lines.length;
  const { w, made } = killedBy(async () => {
    await stack.killRunner();
    throw new Error("planted: §6.3 fails after the kill");
  });
  await expect(runnerDiesWith(10_000).run(w)).rejects.toThrow("planted: §6.3 fails after the kill");
  expect(runnerBack(since), "the runner started again after the kill").toBe(true);
  counted.asserts = 0;
  await runnerOnline(stack, 10_000);
  await movingMain.run(stack);
  expect(counted.asserts).toBe(movingMain.asserts);
  await stack.owner.phase(made.id, "merged", stack.patienceMs); // the killed job, taken again: the factory settles
}, 180_000);

for (const s of SCENARIOS) {
  test(`§${s.id} ${s.title}`, async () => {
    counted.asserts = 0;
    try {
      await runnerOnline(stack);
      await s.run(stack);
    } catch (e) {
      const gh = stack.gh.requests.slice(-40).map((r) => `${r.method} ${r.path} (${r.who})`).join("\n");
      throw new Error(`${(e as Error).message}\n--- log\n${stack.lines.slice(-60).join("\n")}\n--- the fake GitHub's last requests\n${gh}`);
    }
    expect(counted.asserts, "the assertions this scenario declares").toBe(s.asserts);
    if (s.id === "6.5") expect(stack.lines.some((l) => l.includes("asked again at the person's head")), "the review accepted the person's push").toBe(true);
  }, 120_000);
}

// A snapshot without the columns that move without an event (server/store.ts UNLOGGED: the tick's `tick_at`, the
// heartbeat's, the effects'): the factory still ticks, and one between two reads changes them while `seq` stands
// (#225). That is still the same snapshot of the log; the replay copies those columns from `end` (replay.ts).
const logged = (s: Taken) => ({
  ...s,
  tables: s.tables.map(([t, rows]) => [t, rows.map((r) => Object.fromEntries(Object.entries(r).filter(([c]) => !(UNLOGGED[t as Table] ?? []).includes(c))))]),
});

test("the events of every run above, saved as main.ts saves them, replay to the same end state", async () => {
  const end = await snapshotOf(stack.owner);
  expect(logged(await snapshotOf(stack.owner, 7))).toEqual(logged(end)); // read in pages, the same snapshot
  const r = replays(envFor(stack.configText), start, JSON.parse(JSON.stringify(end)));
  expect(r.tickets).toBe(made.tickets); // every ticket the scenarios made, and only those
});
