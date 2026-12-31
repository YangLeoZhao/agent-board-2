// core/order.ts on hand-built states, for what the conformance check cannot see:
// it compares the set of next states over all of an action's arguments, so it
// misses an action that moves the wrong ticket; it never gives names out of
// order, or a state without some ticket; and three tickets are too few for a
// rule that looks at a ticket many times. Each action case gives the whole
// next state.
import { describe, expect, test } from "vitest";
import * as O from "./order.ts";
import type { Names, OrderConst, OrderState, St, Ticket } from "./order.ts";

const K: OrderConst = { n: 4 };
const told = { 1: false, 2: false, 3: false, 4: false };

describe("nameable(t, named)", () => {
  test("any set of earlier tickets, ascending", () => {
    for (const named of [[], [1], [2], [3], [1, 2], [1, 3], [2, 3], [1, 2, 3]]) expect(O.nameable(4, named)).toBe(true);
    expect(O.nameable(1, [])).toBe(true);
  });
  test("not the ticket itself, nor a later one", () => {
    expect(O.nameable(3, [3])).toBe(false);
    expect(O.nameable(3, [1, 3])).toBe(false);
    expect(O.nameable(3, [4])).toBe(false);
    expect(O.nameable(1, [1])).toBe(false);
  });
  test("only ticket numbers: whole and from 1", () => {
    for (const d of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(O.nameable(4, [d])).toBe(false);
  });
  test("each once, in ascending order", () => {
    expect(O.nameable(4, [2, 1])).toBe(false);
    expect(O.nameable(4, [1, 3, 2])).toBe(false);
    expect(O.nameable(4, [1, 1])).toBe(false);
    expect(O.nameable(4, [2, 2, 3])).toBe(false);
  });
});

describe("unmerged and ready", () => {
  const s: Names = { st: { 1: "merged", 2: "work", 3: "merged", 4: "wait" }, after: { 1: [], 2: [1], 3: [1], 4: [1, 2, 3] } };
  test("ready once all it names have merged", () => {
    expect(O.unmerged(s, 3)).toEqual([]);
    expect(O.ready(s, 3)).toBe(true);
    expect(O.ready(s, 1)).toBe(true); // it names none
  });
  test("not ready while one it names has not merged, though others have", () => {
    expect(O.unmerged(s, 4)).toEqual([2]);
    expect(O.ready(s, 4)).toBe(false);
  });
  test("a ticket not in the state has not merged", () => {
    const partial: Names = { st: { 3: "merged", 4: "wait" }, after: { 4: [1, 3] } };
    expect(O.unmerged(partial, 4)).toEqual([1]);
    expect(O.ready(partial, 4)).toBe(false);
  });
});

describe("blockers(t)", () => {
  // 4 names 3, which names 2, which names 1.
  const chain = (st: Record<Ticket, St>): Names => ({ st, after: { 1: [], 2: [1], 3: [2], 4: [3] } });

  test.each(["idle", "hold", "parked", "archived"] as const)("a ticket it names that is %s", (x) => {
    expect(O.blockers(chain({ 1: "merged", 2: "merged", 3: x, 4: "wait" }), 4)).toEqual([3]);
  });
  test.each(["idle", "hold", "parked", "archived"] as const)("a ticket further back that is %s", (x) => {
    expect(O.blockers(chain({ 1: x, 2: "wait", 3: "wait", 4: "wait" }), 4)).toEqual([1]);
    expect(O.blockers(chain({ 1: "merged", 2: x, 3: "work", 4: "wait" }), 4)).toEqual([2]);
  });
  test("none that waits, works or has merged", () => {
    expect(O.blockers(chain({ 1: "merged", 2: "work", 3: "wait", 4: "wait" }), 4)).toEqual([]);
  });
  test("every one, near and far, ascending, each once", () => {
    const s: Names = { st: { 1: "hold", 2: "idle", 3: "parked", 4: "wait" }, after: { 1: [], 2: [1], 3: [1, 2], 4: [2, 3] } };
    expect(O.blockers(s, 4)).toEqual([1, 2, 3]);
  });
  test("a ticket not in the state blocks nothing and is not followed", () => {
    expect(O.blockers({ st: { 3: "wait", 4: "wait" }, after: { 3: [1], 4: [2, 3] } }, 4)).toEqual([]);
  });
});

describe("a hundred tickets, each after all before it", () => {
  const T = Array.from({ length: 100 }, (_, i) => i + 1);
  const after = Object.fromEntries(T.map((t) => [t, T.slice(0, t - 1)]));
  // Fails on a second look at any ticket's names.
  const once = (): Names["after"] => {
    const seen = new Set<string | symbol>();
    return new Proxy(after, {
      get(target, key) {
        if (seen.has(key)) throw new Error(`the names of ${String(key)} looked at twice`);
        seen.add(key);
        return Reflect.get(target, key);
      },
    });
  };

  test("blockers looks at each ticket once, and finds every one", () => {
    const st = Object.fromEntries(T.map((t): [Ticket, St] => [t, t === 100 ? "wait" : "idle"]));
    expect(O.blockers({ st, after: once() }, 100)).toEqual(T.slice(0, 99));
    const far = Object.fromEntries(T.map((t): [Ticket, St] => [t, t === 1 ? "parked" : "wait"]));
    expect(O.blockers({ st: far, after: once() }, 100)).toEqual([1]);
  });
  test("ready once all ninety-nine have merged, and not while one has not", () => {
    const st = Object.fromEntries(T.map((t): [Ticket, St] => [t, t === 100 ? "wait" : "merged"]));
    expect(O.ready({ st, after }, 100)).toBe(true);
    const one = { ...st, 50: "work" as St };
    expect(O.unmerged({ st: one, after }, 100)).toEqual([50]);
    expect(O.ready({ st: one, after }, 100)).toBe(false);
  });
});

describe("File(t, named)", () => {
  const s: OrderState = { st: { 1: "merged", 2: "idle", 3: "none", 4: "none" }, after: { 1: [], 2: [1], 3: [], 4: [] }, told };
  test("the next ticket, 3, is filed idle with its names", () => {
    expect(O.File(K, s, 3, [1, 2])).toEqual({ ...s, st: { ...s.st, 3: "idle" }, after: { ...s.after, 3: [1, 2] } });
    expect(O.File(K, s, 3, [])).toEqual({ ...s, st: { ...s.st, 3: "idle" } });
  });
  test("not 4 before 3, not 2 again, and no name that is not earlier: no step", () => {
    expect(O.File(K, s, 4, [])).toBeNull();
    expect(O.File(K, s, 2, [])).toBeNull();
    expect(O.File(K, s, 3, [3])).toBeNull();
    expect(O.File(K, s, 3, [4])).toBeNull();
    expect(O.File(K, s, 3, [2, 1])).toBeNull();
  });
  test("the first ticket needs none before it", () => {
    const empty = O.Init(K);
    expect(O.File(K, empty, 1, [])).toEqual({ ...empty, st: { ...empty.st, 1: "idle" } });
    expect(O.File(K, empty, 2, [1])).toBeNull();
  });
});

describe("the owner's other actions", () => {
  // One ticket in each state an action starts from, all naming 1 but 1.
  const s: OrderState = {
    st: { 1: "idle", 2: "wait", 3: "work", 4: "hold" },
    after: { 1: [], 2: [1], 3: [1], 4: [1] },
    told: { 1: false, 2: true, 3: false, 4: false },
  };
  const parked: OrderState = { ...s, st: { ...s.st, 4: "parked" } };
  const moved = (base: OrderState, t: Ticket, to: St): OrderState => ({ ...base, st: { ...base.st, [t]: to } });

  test("Approve: an idle, held or parked ticket waits", () => {
    expect(O.Approve(K, s, 1)).toEqual(moved(s, 1, "wait"));
    expect(O.Approve(K, s, 4)).toEqual(moved(s, 4, "wait"));
    expect(O.Approve(K, parked, 4)).toEqual(moved(parked, 4, "wait"));
    expect(O.Approve(K, s, 2)).toBeNull();
    expect(O.Approve(K, s, 3)).toBeNull();
  });
  test("Stop: a waiting or working ticket holds", () => {
    expect(O.Stop(K, s, 2)).toEqual(moved(s, 2, "hold"));
    expect(O.Stop(K, s, 3)).toEqual(moved(s, 3, "hold"));
    expect(O.Stop(K, s, 1)).toBeNull();
    expect(O.Stop(K, s, 4)).toBeNull();
  });
  test("Archive: an idle, held or parked ticket", () => {
    expect(O.Archive(K, s, 1)).toEqual(moved(s, 1, "archived"));
    expect(O.Archive(K, s, 4)).toEqual(moved(s, 4, "archived"));
    expect(O.Archive(K, parked, 4)).toEqual(moved(parked, 4, "archived"));
    expect(O.Archive(K, s, 2)).toBeNull();
    expect(O.Archive(K, s, 3)).toBeNull();
  });
  test("Edit takes the approval back: a waiting or working ticket holds, with its new names", () => {
    expect(O.Edit(K, s, 2, [])).toEqual({ ...moved(s, 2, "hold"), after: { ...s.after, 2: [] } });
    expect(O.Edit(K, s, 3, [1, 2])).toEqual({ ...moved(s, 3, "hold"), after: { ...s.after, 3: [1, 2] } });
    expect(O.Edit(K, s, 4, [2, 3])).toEqual({ ...s, after: { ...s.after, 4: [2, 3] } });
  });
  test("Edit leaves an idle or a parked ticket where it is", () => {
    const idle: OrderState = { ...s, st: { ...s.st, 2: "idle" } };
    expect(O.Edit(K, idle, 2, [])).toEqual({ ...idle, after: { ...s.after, 2: [] } });
    expect(O.Edit(K, parked, 4, [3])).toEqual({ ...parked, after: { ...s.after, 4: [3] } });
  });
  test("Edit names only earlier tickets, ascending, and not of a merged or archived ticket", () => {
    expect(O.Edit(K, s, 2, [2])).toBeNull();
    expect(O.Edit(K, s, 2, [3])).toBeNull();
    expect(O.Edit(K, s, 4, [2, 1])).toBeNull();
    for (const x of ["merged", "archived"] as const) expect(O.Edit(K, moved(s, 2, x), 2, [])).toBeNull();
  });
});

describe("the factory's actions", () => {
  // 2 and 3 wait: 2 names 1, which has merged; 3 names 1 and 2. 4 works.
  const s: OrderState = {
    st: { 1: "merged", 2: "wait", 3: "wait", 4: "work" },
    after: { 1: [], 2: [1], 3: [1, 2], 4: [1] },
    told,
  };
  test("Start: the waiting ticket all of whose names have merged, and only it", () => {
    expect(O.Start(K, s, 2)).toEqual({ ...s, st: { ...s.st, 2: "work" } });
    expect(O.Start(K, s, 3)).toBeNull(); // 2 has not merged
    expect(O.Start(K, s, 4)).toBeNull();
  });
  test("Merge and Park: the working ticket", () => {
    expect(O.Merge(K, s, 4)).toEqual({ ...s, st: { ...s.st, 4: "merged" } });
    expect(O.Park(K, s, 4)).toEqual({ ...s, st: { ...s.st, 4: "parked" } });
    for (const t of [1, 2, 3]) {
      expect(O.Merge(K, s, t)).toBeNull();
      expect(O.Park(K, s, t)).toBeNull();
    }
  });
});

describe("Tell(t)", () => {
  // 4 waits for 3, which waits for 2, which is held: 4 and 3 are blocked. 1 is idle and waits for nothing.
  const s: OrderState = {
    st: { 1: "idle", 2: "hold", 3: "wait", 4: "wait" },
    after: { 1: [], 2: [], 3: [2], 4: [3] },
    told,
  };
  test("raises the alarm of the blocked ticket asked, by one further back too", () => {
    expect(O.Tell(K, s, 4)).toEqual({ ...s, told: { ...told, 4: true } });
    expect(O.Tell(K, s, 3)).toEqual({ ...s, told: { ...told, 3: true } });
    expect(O.Tell(K, s, 1)).toBeNull();
    expect(O.Tell(K, s, 2)).toBeNull(); // it does not wait
  });
  test("lowers it once the ticket is not blocked, and not before", () => {
    const raised: OrderState = { ...s, told: { ...told, 3: true, 4: true } };
    expect(O.Tell(K, raised, 4)).toBeNull();
    const freed: OrderState = { ...raised, st: { ...raised.st, 2: "wait" } };
    expect(O.Tell(K, freed, 4)).toEqual({ ...freed, told: { ...told, 3: true } });
    expect(O.Tell(K, freed, 3)).toEqual({ ...freed, told: { ...told, 4: true } });
  });
});

describe("Supersede(t)", () => {
  // 2 is parked and names 1, which has merged; 3 has merged; 4 waits and names 2, and its alarm is raised.
  const s: OrderState = {
    st: { 1: "merged", 2: "parked", 3: "merged", 4: "wait" },
    after: { 1: [], 2: [1], 3: [], 4: [2] },
    told: { ...told, 4: true },
  };
  const moved = (base: OrderState, t: Ticket, to: St): OrderState => ({ ...base, st: { ...base.st, [t]: to } });

  test("closes the parked ticket: for the order it has merged, and what waits for it may start", () => {
    expect(O.ready(s, 4)).toBe(false);
    expect(O.blockers(s, 4)).toEqual([2]);
    const closed = O.Supersede(K, s, 2);
    expect(closed).toEqual(moved(s, 2, "merged"));
    expect(O.ready(closed!, 4)).toBe(true);
    expect(O.blockers(closed!, 4)).toEqual([]);
    expect(O.Start(K, closed!, 4)).toEqual(moved(closed!, 4, "work"));
    expect(O.Tell(K, closed!, 4)).toEqual({ ...closed!, told });
  });
  test("only once a later ticket has merged, though an earlier one has", () => {
    for (const x of ["none", "idle", "wait", "work", "hold", "parked", "archived"] as const)
      expect(O.Supersede(K, moved(s, 3, x), 2)).toBeNull();
    const later: OrderState = { ...s, st: { ...s.st, 3: "work", 4: "merged" } };
    expect(O.Supersede(K, later, 2)).toEqual(moved(later, 2, "merged"));
  });
  test("only once all it names have merged", () => {
    for (const x of ["idle", "wait", "work", "hold", "parked", "archived"] as const)
      expect(O.Supersede(K, moved(s, 1, x), 2)).toBeNull();
    // 3 is parked and names 1 and 2; 4 has merged: each name counts, not only the first or the last.
    const two: OrderState = { ...s, st: { 1: "merged", 2: "merged", 3: "parked", 4: "merged" }, after: { ...s.after, 3: [1, 2] } };
    expect(O.Supersede(K, two, 3)).toEqual(moved(two, 3, "merged"));
    expect(O.Supersede(K, moved(two, 1, "work"), 3)).toBeNull();
    expect(O.Supersede(K, moved(two, 2, "work"), 3)).toBeNull();
  });
  test("only a parked ticket: not an archived one, nor any other", () => {
    for (const x of ["none", "idle", "wait", "work", "hold", "archived", "merged"] as const)
      expect(O.Supersede(K, moved(s, 2, x), 2)).toBeNull();
    expect(O.Supersede(K, s, 3)).toBeNull();
    expect(O.Supersede(K, s, 4)).toBeNull();
  });
});
