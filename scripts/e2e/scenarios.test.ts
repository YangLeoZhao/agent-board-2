// The nine scenarios of design §6 on the local stack (local.ts): the same scripts the owner
// runs against the deployment (main.ts), so a script that is wrong fails here first. A run
// must make the assertions its scenario declares, so one that lost an assertion fails; and
// at the end the events since the start replay to the same end state (replay.ts).
import { afterAll, beforeAll, expect, test } from "vitest";
import { LocalStack } from "./local.ts";
import { envFor, replays, snapshotOf, type Taken } from "./replay.ts";
import { made } from "./scenarios/common.ts";
import { SCENARIOS } from "./scenarios/index.ts";
import { ownerPaths } from "./scenarios/s5-owner-paths.ts";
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

// #207: GitHub has also dismissed the approval across its merge of main; §6.5 holds either way. It runs
// first: the last test before the replay must leave the factory settled, as §6.9's last wait does.
test("§6.5 with GitHub dismissing the owner's approval on a branch update", async () => {
  counted.asserts = 0;
  stack.gh.updateFate = "dismissed";
  try {
    await ownerPaths.run(stack);
  } finally {
    stack.gh.updateFate = "moved";
  }
  expect(counted.asserts).toBe(ownerPaths.asserts);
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
  }, 120_000);
}

test("the events of every run above, saved as main.ts saves them, replay to the same end state", async () => {
  const end = await snapshotOf(stack.owner);
  expect(await snapshotOf(stack.owner, 7)).toEqual(end); // read in pages, the same snapshot
  const r = replays(envFor(stack.configText), start, JSON.parse(JSON.stringify(end)));
  expect(r.tickets).toBe(made.tickets); // every ticket the scenarios made, and only those
});
