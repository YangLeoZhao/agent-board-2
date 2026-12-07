// core/queue.ts on hand-built states, for what the conformance check cannot
// see: it compares the set of next states over all of an action's arguments,
// so it misses an action that acts on the wrong ticket, or a Ready that
// records the wrong base. Each case names the ticket acted on and gives the
// whole next state.
import { describe, expect, test } from "vitest";
import * as Q from "./queue.ts";
import type { QueueConst, QueueState } from "./queue.ts";

// spec/Queue.cfg, and the same without the slot and the strict base.
const K: QueueConst = { tickets: ["t1", "t2", "t3"], maxWork: 1, maxAdvance: 1, maxFail: 1, useSlot: true, strictBase: true };
const LOOSE: QueueConst = { ...K, useSlot: false, strictBase: false };

const base0 = {
  base: { t1: 0, t2: 0, t3: 0 }, tested: { t1: false, t2: false, t3: false }, work: { t1: 0, t2: 0, t3: 0 },
  grants: { t1: 0, t2: 0, t3: 0 }, upd: { t1: 0, t2: 0, t3: 0 }, nAdvance: 0, nFail: 0, bad: false,
};

describe("Ready(t, b)", () => {
  // t1 and t2 are at work, t3 waits; main is at version 2.
  const s: QueueState = {
    ...base0, st: { t1: "work", t2: "work", t3: "queued" }, base: { t1: 0, t2: 0, t3: 1 }, tested: { t1: false, t2: false, t3: true },
    queue: ["t3"], holder: null, main: 2, nAdvance: 1,
  };
  // st[t] = "queued", base[t] = b for some b \in 0..main, tested[t] = TRUE, queue' = Append(queue, t)
  test.each([0, 1, 2])("t1 joins on base %i", (b) => {
    expect(Q.Ready(K, s, "t1", b)).toEqual({
      ...s, st: { t1: "queued", t2: "work", t3: "queued" }, base: { t1: b, t2: 0, t3: 1 }, tested: { t1: true, t2: false, t3: true },
      queue: ["t3", "t1"],
    });
  });
  test.each([0, 1, 2])("t2 joins on base %i", (b) => {
    expect(Q.Ready(K, s, "t2", b)).toEqual({
      ...s, st: { t1: "work", t2: "queued", t3: "queued" }, base: { t1: 0, t2: b, t3: 1 }, tested: { t1: false, t2: true, t3: true },
      queue: ["t3", "t2"],
    });
  });
  // st[t] = "work"; b \in 0..main
  test("t3 is not at work, and no base is past main: no step", () => {
    for (const b of [0, 1, 2]) expect(Q.Ready(K, s, "t3", b)).toBeNull();
    expect(Q.Ready(K, s, "t1", 3)).toBeNull();
    expect(Q.Ready(K, s, "t1", -1)).toBeNull();
  });
});

describe("Grant(t)", () => {
  // t2 then t1 wait, t3 is at work, the slot is free.
  const s: QueueState = { ...base0, st: { t1: "queued", t2: "queued", t3: "work" }, queue: ["t2", "t1"], holder: null, main: 0 };
  // UseSlot => holder = None /\ Head(queue) = t. holder' = t. grants[t] = @ + 1
  test("with the slot, t2, the oldest waiter, takes it", () => {
    expect(Q.Grant(K, s, "t2")).toEqual({
      ...s, st: { t1: "queued", t2: "front", t3: "work" }, queue: ["t1"], holder: "t2", grants: { t1: 0, t2: 1, t3: 0 },
    });
  });
  test("with the slot, t1 is not first and t3 is not waiting: no step", () => {
    expect(Q.Grant(K, s, "t1")).toBeNull();
    expect(Q.Grant(K, s, "t3")).toBeNull();
    expect(Q.Grant(K, { ...s, holder: "t3" }, "t2")).toBeNull();
  });
  // Without the slot any waiter goes to the front, and holder is unchanged.
  test("without the slot, t1 goes to the front", () => {
    expect(Q.Grant(LOOSE, s, "t1")).toEqual({
      ...s, st: { t1: "front", t2: "queued", t3: "work" }, queue: ["t2"], grants: { t1: 1, t2: 0, t3: 0 },
    });
  });
  test("without the slot, t2 goes to the front", () => {
    expect(Q.Grant(LOOSE, s, "t2")).toEqual({
      ...s, st: { t1: "queued", t2: "front", t3: "work" }, queue: ["t1"], grants: { t1: 0, t2: 1, t3: 0 },
    });
  });
});

// Without the slot several tickets are at the front at once. Main is at 2:
// t1 was tested on 0 with no rework used, t2 on 1 with its one rework used,
// t3 is being re-tested on 2.
const front: QueueState = {
  ...base0, st: { t1: "front", t2: "front", t3: "testing" }, base: { t1: 0, t2: 1, t3: 2 }, tested: { t1: true, t2: true, t3: false },
  work: { t1: 0, t2: 1, t3: 0 }, queue: [], holder: null, main: 2, grants: { t1: 1, t2: 1, t3: 1 }, upd: { t1: 0, t2: 0, t3: 1 }, nAdvance: 1,
};

describe("Update(t)", () => {
  // st[t] = "front" /\ base[t] # main: st[t] = "testing", base[t] = main, tested[t] = FALSE, upd[t] = @ + 1
  test("t1 brings main in", () => {
    expect(Q.Update(LOOSE, front, "t1")).toEqual({
      ...front, st: { t1: "testing", t2: "front", t3: "testing" }, base: { t1: 2, t2: 1, t3: 2 },
      tested: { t1: false, t2: true, t3: false }, upd: { t1: 1, t2: 0, t3: 1 },
    });
  });
  test("t2 brings main in", () => {
    expect(Q.Update(LOOSE, front, "t2")).toEqual({
      ...front, st: { t1: "front", t2: "testing", t3: "testing" }, base: { t1: 0, t2: 2, t3: 2 },
      tested: { t1: true, t2: false, t3: false }, upd: { t1: 0, t2: 1, t3: 1 },
    });
  });
  test("t3 is testing: no step", () => {
    expect(Q.Update(LOOSE, front, "t3")).toBeNull();
  });
});

describe("Conflict(t)", () => {
  // Rework(t): IF work[t] < MaxWork THEN work[t] = @ + 1, st[t] = "work" ELSE st[t] = "parked"
  test("t1 has a rework left: back to work", () => {
    expect(Q.Conflict(LOOSE, front, "t1")).toEqual({ ...front, st: { t1: "work", t2: "front", t3: "testing" }, work: { t1: 1, t2: 1, t3: 0 } });
  });
  test("t2 has none: it parks", () => {
    expect(Q.Conflict(LOOSE, front, "t2")).toEqual({ ...front, st: { t1: "front", t2: "parked", t3: "testing" } });
  });
  test("t3 is testing: no step", () => {
    expect(Q.Conflict(LOOSE, front, "t3")).toBeNull();
  });
});

describe("CiPass(t) and CiFail(t)", () => {
  // CiPass: st[t] = "front", tested[t] = TRUE
  test("t3 passes", () => {
    expect(Q.CiPass(LOOSE, front, "t3")).toEqual({ ...front, st: { t1: "front", t2: "front", t3: "front" }, tested: { t1: true, t2: true, t3: true } });
  });
  // CiFail: Rework(t)
  test("t3 fails: back to work", () => {
    expect(Q.CiFail(LOOSE, front, "t3")).toEqual({ ...front, st: { t1: "front", t2: "front", t3: "work" }, work: { t1: 0, t2: 1, t3: 1 } });
  });
  test("t1 and t2 are not testing: no step", () => {
    for (const t of ["t1", "t2"]) {
      expect(Q.CiPass(LOOSE, front, t)).toBeNull();
      expect(Q.CiFail(LOOSE, front, t)).toBeNull();
    }
  });
  // Release(t): holder' = IF holder = t THEN None ELSE holder
  test("with the slot, t3 fails and gives the slot up", () => {
    const s: QueueState = { ...base0, st: { t1: "queued", t2: "work", t3: "testing" }, queue: ["t1"], holder: "t3", main: 1, grants: { t1: 0, t2: 0, t3: 1 } };
    expect(Q.CiFail(K, s, "t3")).toEqual({ ...s, st: { t1: "queued", t2: "work", t3: "work" }, work: { t1: 0, t2: 0, t3: 1 }, holder: null });
  });
});

describe("Leave(t)", () => {
  // st[t] \in {"queued", "front", "testing"}: queue' = Without(queue, t) /\ Rework(t)
  test("t1, at the front with a rework left: back to work", () => {
    expect(Q.Leave(LOOSE, front, "t1")).toEqual({ ...front, st: { t1: "work", t2: "front", t3: "testing" }, work: { t1: 1, t2: 1, t3: 0 } });
  });
  test("t2, at the front with none left: parks", () => {
    expect(Q.Leave(LOOSE, front, "t2")).toEqual({ ...front, st: { t1: "front", t2: "parked", t3: "testing" } });
  });
  test("t3, testing: back to work", () => {
    expect(Q.Leave(LOOSE, front, "t3")).toEqual({ ...front, st: { t1: "front", t2: "front", t3: "work" }, work: { t1: 0, t2: 1, t3: 1 } });
  });
  // t3 holds the slot and is merging; t2 then t1 wait.
  const s: QueueState = { ...base0, st: { t1: "queued", t2: "queued", t3: "merging" }, queue: ["t2", "t1"], holder: "t3", main: 1, tested: { t1: true, t2: true, t3: true } };
  test("t2 leaves the line; t3 keeps the slot", () => {
    expect(Q.Leave(K, s, "t2")).toEqual({ ...s, st: { t1: "queued", t2: "work", t3: "merging" }, queue: ["t1"], work: { t1: 0, t2: 1, t3: 0 } });
  });
  test("t1 leaves the line", () => {
    expect(Q.Leave(K, s, "t1")).toEqual({ ...s, st: { t1: "work", t2: "queued", t3: "merging" }, queue: ["t2"], work: { t1: 1, t2: 0, t3: 0 } });
  });
  test("t3 is merging: no step", () => {
    expect(Q.Leave(K, s, "t3")).toBeNull();
  });
});

// Main is at 2. t1 and t2 are merging, t1 on main 2 and t2 on main 1; t3 is
// at the front, tested on main 2.
const merging: QueueState = {
  ...base0, st: { t1: "merging", t2: "merging", t3: "front" }, base: { t1: 2, t2: 1, t3: 2 }, tested: { t1: true, t2: true, t3: true },
  queue: [], holder: null, main: 2, grants: { t1: 1, t2: 1, t3: 1 }, nAdvance: 1,
};

describe("Request(t)", () => {
  // st[t] = "front" /\ tested[t] /\ base[t] = main: st[t] = "merging"
  test("t3 calls the merge", () => {
    expect(Q.Request(LOOSE, merging, "t3")).toEqual({ ...merging, st: { t1: "merging", t2: "merging", t3: "merging" } });
  });
  test("t1 and t2 are merging already: no step", () => {
    expect(Q.Request(LOOSE, merging, "t1")).toBeNull();
    expect(Q.Request(LOOSE, merging, "t2")).toBeNull();
  });
  test("t1 at the front but behind main, or untested: no step", () => {
    const s: QueueState = { ...merging, st: { t1: "front", t2: "front", t3: "front" }, tested: { t1: true, t2: true, t3: false } };
    expect(Q.Request(LOOSE, s, "t2")).toBeNull();
    expect(Q.Request(LOOSE, s, "t3")).toBeNull();
    expect(Q.Request(LOOSE, s, "t1")).toEqual({ ...s, st: { t1: "merging", t2: "front", t3: "front" } });
  });
});

describe("Merged(t)", () => {
  // st[t] = "merged", bad' = (bad \/ base[t] # main), main' = main + 1, Release(t)
  test("t1, on main: merged, not bad", () => {
    expect(Q.Merged(LOOSE, merging, "t1")).toEqual({ ...merging, st: { t1: "merged", t2: "merging", t3: "front" }, main: 3 });
  });
  test("t2, behind main, without the strict base: merged, and bad", () => {
    expect(Q.Merged(LOOSE, merging, "t2")).toEqual({ ...merging, st: { t1: "merging", t2: "merged", t3: "front" }, main: 3, bad: true });
  });
  // StrictBase => base[t] = main
  test("t2, behind main, with the strict base: no step", () => {
    expect(Q.Merged(K, merging, "t2")).toBeNull();
  });
  test("t3 is not merging: no step", () => {
    expect(Q.Merged(LOOSE, merging, "t3")).toBeNull();
  });
  test("with the slot, t1 merges and gives the slot up", () => {
    const s: QueueState = { ...merging, st: { t1: "merging", t2: "queued", t3: "queued" }, queue: ["t3", "t2"], holder: "t1" };
    expect(Q.Merged(K, s, "t1")).toEqual({ ...s, st: { t1: "merged", t2: "queued", t3: "queued" }, main: 3, holder: null });
  });
});

describe("Refused(t)", () => {
  // st[t] = "merging" /\ StrictBase /\ base[t] # main: st[t] = "front"
  test("t2, behind main: back to the front", () => {
    expect(Q.Refused(K, merging, "t2")).toEqual({ ...merging, st: { t1: "merging", t2: "front", t3: "front" } });
  });
  test("t1 is on main, and t3 is not merging: no step", () => {
    expect(Q.Refused(K, merging, "t1")).toBeNull();
    expect(Q.Refused(K, merging, "t3")).toBeNull();
  });
});

describe("Failed(t)", () => {
  // st[t] = "merging" /\ nFail < MaxFail: nFail' = nFail + 1, st[t] = "front"
  test("t1's call fails", () => {
    expect(Q.Failed(LOOSE, merging, "t1")).toEqual({ ...merging, st: { t1: "front", t2: "merging", t3: "front" }, nFail: 1 });
  });
  test("t2's call fails", () => {
    expect(Q.Failed(LOOSE, merging, "t2")).toEqual({ ...merging, st: { t1: "merging", t2: "front", t3: "front" }, nFail: 1 });
  });
  test("t3 is not merging: no step", () => {
    expect(Q.Failed(LOOSE, merging, "t3")).toBeNull();
  });
});

describe("Stop(t)", () => {
  // t3 holds the slot and is merging; t2 then t1 wait.
  const s: QueueState = { ...base0, st: { t1: "queued", t2: "queued", t3: "merging" }, queue: ["t2", "t1"], holder: "t3", main: 1, tested: { t1: true, t2: true, t3: true } };
  // st[t] = "parked", queue' = Without(queue, t), Release(t)
  test("t1 stops and leaves the line", () => {
    expect(Q.Stop(K, s, "t1")).toEqual({ ...s, st: { t1: "parked", t2: "queued", t3: "merging" }, queue: ["t2"] });
  });
  test("t2 stops and leaves the line; t3 keeps the slot", () => {
    expect(Q.Stop(K, s, "t2")).toEqual({ ...s, st: { t1: "queued", t2: "parked", t3: "merging" }, queue: ["t1"] });
  });
  test("t3 stops and gives the slot up", () => {
    expect(Q.Stop(K, s, "t3")).toEqual({ ...s, st: { t1: "queued", t2: "queued", t3: "parked" }, holder: null });
  });
  test("a merged ticket: no step", () => {
    expect(Q.Stop(K, { ...s, st: { t1: "queued", t2: "queued", t3: "merged" }, holder: null }, "t3")).toBeNull();
  });
});
