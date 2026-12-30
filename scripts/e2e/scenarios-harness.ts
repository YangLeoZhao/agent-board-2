// Shared LocalStack + replay harness for the §6 e2e scenario test files (split across
// three files so CI shards and local workers run them side by side, #248).
import { afterAll, beforeAll, expect, test } from "vitest";
import { UNLOGGED, type Table } from "../../server/store.ts";
import { LocalStack } from "./local.ts";
import { envFor, replays, snapshotOf, type Taken } from "./replay.ts";
import { made, runnerOnline } from "./scenarios/common.ts";
import { SCENARIOS } from "./scenarios/index.ts";
import { counted } from "./world.ts";

export const SCENARIO_GROUPS = {
  main: ["6.1", "6.2", "6.7"],
  mid: ["6.3", "6.4", "6.5", "6.6"],
  edge: ["6.8", "6.9"],
} as const;

// A snapshot without the columns that move without an event (server/store.ts UNLOGGED: the tick's `tick_at`, the
// heartbeat's, the effects'): the factory still ticks, and one between two reads changes them while `seq` stands
// (#225). That is still the same snapshot of the log; the replay copies those columns from `end` (replay.ts).
const logged = (s: Taken) => ({
  ...s,
  tables: s.tables.map(([t, rows]) => [t, rows.map((r) => Object.fromEntries(Object.entries(r).filter(([c]) => !(UNLOGGED[t as Table] ?? []).includes(c))))]),
});

export function registerScenarioGroup(ids: readonly string[], extra?: (getStack: () => LocalStack) => void): void {
  let stack: LocalStack;
  let start: Taken;
  beforeAll(async () => {
    made.tickets = 0;
    stack = await LocalStack.start();
    start = await snapshotOf(stack.owner);
  });
  afterAll(async () => {
    await stack?.close();
  });

  extra?.(() => stack);

  for (const s of SCENARIOS.filter((x) => ids.includes(x.id))) {
    test(`§${s.id} ${s.title}`, async () => {
      counted.asserts = 0;
      try {
        await runnerOnline(stack, stack.patienceMs);
        await s.run(stack);
      } catch (e) {
        const gh = stack.gh.requests.slice(-40).map((r) => `${r.method} ${r.path} (${r.who})`).join("\n");
        throw new Error(`${(e as Error).message}\n--- log\n${stack.lines.slice(-60).join("\n")}\n--- the fake GitHub's last requests\n${gh}`);
      }
      expect(counted.asserts, "the assertions this scenario declares").toBe(s.asserts);
      if (s.id === "6.5") expect(stack.lines.some((l) => l.includes("asked again at the person's head")), "the review accepted the person's push").toBe(true);
    });
  }

  test("the events of every run above, saved as main.ts saves them, replay to the same end state", async () => {
    // Two reads are compared only when no event came between them: a third read still at `end`'s seq.
    let end = await snapshotOf(stack.owner);
    let paged = await snapshotOf(stack.owner, 7);
    while ((await snapshotOf(stack.owner)).seq !== end.seq) {
      end = await snapshotOf(stack.owner);
      paged = await snapshotOf(stack.owner, 7);
    }
    expect(logged(paged)).toEqual(logged(end)); // read in pages, the same snapshot
    const r = replays(envFor(stack.configText), start, JSON.parse(JSON.stringify(end)));
    expect(r.tickets).toBe(made.tickets); // every ticket the scenarios made, and only those
  });
}
