// The nine scenarios of design §6 on the local stack (local.ts): the same scripts the owner
// runs against the deployment (main.ts), so a script that is wrong fails here first. A run
// must make the assertions its scenario declares, so one that lost an assertion fails; and
// at the end the events since the start replay to the same end state (replay.ts).
import { afterAll, beforeAll, expect, test } from "vitest";
import { UNLOGGED, type Table } from "../../server/store.ts";
import { LocalStack } from "./local.ts";
import { envFor, replays, snapshotOf, type Taken } from "./replay.ts";
import { approved, fresh, holdCi, made } from "./scenarios/common.ts";
import { SCENARIOS } from "./scenarios/index.ts";
import { ownerPathsWith } from "./scenarios/s5-owner-paths.ts";
import { mergeAround } from "./scenarios/s9-outside.ts";
import { counted } from "./world.ts";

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

for (const s of SCENARIOS) {
  test(`§${s.id} ${s.title}`, async () => {
    counted.asserts = 0;
    try {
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
