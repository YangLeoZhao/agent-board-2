// The seeded random events of core/step.random.test.ts, fewer seeds of the same
// length, each event applied through `apply` as well as `step`. After every
// event the store's answer, its tables and its effects must equal step's
// (server/test/harness.ts), and each run must rebuild byte-identically.
import { expect, test } from "vitest";
import { events, prng } from "../core/test/events.ts";
import { Run, initial, withDoctor } from "../core/test/fixture.ts";
import type { EffectKind } from "../core/types.ts";
import { backed, opened } from "./test/harness.ts";

const SEEDS = 8;
const EVENTS = 1000;
const StoreRun = backed(Run);

test(`${SEEDS * EVENTS} random events through apply agree with step, and rebuild`, () => {
  let applied = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const g = prng(seed);
    const run = new StoreRun(withDoctor(initial(3)));
    const effectKinds = new Map<number, EffectKind>();
    let n = 0;
    const fresh = () => String(seed * 1_000_000 + ++n);
    for (let i = 0; i < EVENTS; i++) {
      try {
        for (const send of events(run, g, effectKinds, fresh)) send();
      } catch (err) {
        throw new Error(`seed ${seed}, event ${i}: ${(err as Error).message}`);
      }
      const r = run.last!;
      if (r.rejected === null) applied++;
      for (const e of r.effects) effectKinds.set(e.id, e.kind);
    }
  }
  for (const run of opened.splice(0)) run.rebuilt();
  expect(applied).toBeGreaterThan(SEEDS * EVENTS / 2);
}, 120_000);
