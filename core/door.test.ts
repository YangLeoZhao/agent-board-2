// core/door.ts, for what core/test/door.conformance.ts cannot see. The graph does
// not hold mayFix's reasons, and the check compares the set of next states over all
// of an action's arguments, so it misses an action that acts on the wrong one.
import { expect, test } from "vitest";
import * as D from "./door.ts";
import type { DoorConst, DoorState, Refusal, Then } from "./door.ts";

const K: DoorConst = { tickets: ["p", "c", "e", "q"], req: ["r1", "r2"], opt: ["o"], passes: D.PASSES, break: D.BREAK, cap: D.CAP, caps: D.CAPS };
type Step = (s: DoorState) => DoorState | null;
const run = (...steps: Step[]): DoorState =>
  steps.reduce((s, f, i) => {
    const n = f(s);
    if (n === null) throw new Error(`step ${i} is not enabled`);
    return n;
  }, D.Init(K));

const park = (t: string, h = true): Step => (s) => D.Park(K, s, t, h);
const parked: Step[] = [(s) => D.OwnerCreate(K, s, "p"), park("p")];
const propose = (c: string, then: Then = "retry"): Step => (s) => D.Propose(K, s, "p", c, then, "d");
const approved = (c: string): Step[] => [
  (s) => D.CheckPass(K, s, c, "r1"), (s) => D.CheckPass(K, s, c, "r2"), (s) => D.Ripen(K, s, c), (s) => D.ApproveFix(K, s, c),
];
const merged = (c: string): Step[] => [(s) => D.Merge(K, s, c), (s) => D.AfterFix(K, s, c)];
const again: Step[] = [(s) => D.OwnerApprove(K, s, "p"), park("p")];

const CASES: [Refusal | null, string, Step[], (string | undefined)?, Then?][] = [
  [null, "a healable park", parked],
  ["door-closed", "the owner closed the door", [...parked, (s) => D.Close(K, s)]],
  ["breaker", "two fixes parked in a row", [...parked, propose("c"), ...approved("c"), park("c"), (s) => D.OwnerArchive(K, s, "c"), ...again,
    propose("e"), ...approved("e"), park("e")]],
  ["systemic", "a systemic fault", [...parked, (s) => D.Systemic(K, s)]],
  ["not-parked", "running", [(s) => D.OwnerCreate(K, s, "p")]],
  ["not-healable", "a park that needs a person", [(s) => D.OwnerCreate(K, s, "p"), park("p", false)]],
  ["not-healable", "the owner stopped it", [(s) => D.OwnerCreate(K, s, "p"), (s) => D.OwnerHold(K, s, "p")]],
  ["fix-of-fix", "the parked ticket is a fix", [...parked, propose("c"), ...approved("c"), park("c")], "c"],
  ["already-proposed", "this park had its proposal, and it was vetoed", [...parked, propose("c"), (s) => D.CheckFail(K, s, "c", "o"), (s) => D.Drop(K, s, "c")]],
  ["unfinished-fix", "an earlier park's fix still runs", [...parked, propose("c"), ...approved("c"), ...again]],
  ["retry-used", "a second retry", [...parked, propose("c"), ...approved("c"), ...merged("c"), park("p")]],
  [null, "a supersede after the retry", [...parked, propose("c"), ...approved("c"), ...merged("c"), park("p")], "p", "supersede"],
  ["cap", "a fourth proposal in a day", [...parked, (s) => ({ ...s, used: D.CAP })]],
];

test.each(CASES)("mayFix answers %s: %s", (want, _why, steps, on = "p", then = "retry") => {
  const s = run(...steps);
  expect(D.mayFix(K, s, on, then)).toBe(want);
  expect(D.Propose(K, s, on, "q", then, "d") === null).toBe(want !== null);
});

test("mayFix gives the first reason, in this order", () => {
  // p breaks every rule at once; each repair uncovers the next reason.
  let s: DoorState = {
    ...run(...parked, propose("c"), ...approved("c")), door: "killed", systemic: true, used: D.CAP,
    phase: { p: "working", c: "working", e: "none", q: "none" }, origin: { p: "doctor", c: "doctor", e: "none", q: "none" },
    healable: { p: false, c: true, e: false, q: false }, retries: { p: 1, c: 0, e: 0, q: 0 },
  };
  const repairs: [Refusal, (x: DoorState) => Partial<DoorState>][] = [
    ["door-closed", () => ({ door: "breaker" })],
    ["breaker", () => ({ door: "open" })],
    ["systemic", () => ({ systemic: false })],
    ["not-parked", (x) => ({ phase: { ...x.phase, p: "parked" } })],
    ["fix-of-fix", (x) => ({ origin: { ...x.origin, p: "owner" } })],
    ["not-healable", (x) => ({ healable: { ...x.healable, p: true } })],
    ["already-proposed", (x) => ({ fixes: { ...x.fixes, p: [] } })],
    ["unfinished-fix", (x) => ({ phase: { ...x.phase, c: "merged" } })],
    ["retry-used", (x) => ({ retries: { ...x.retries, p: 0 } })],
    ["cap", () => ({ used: 0 })],
  ];
  const got: (Refusal | null)[] = [];
  for (const [, repair] of repairs) {
    got.push(D.mayFix(K, s, "p", "retry"));
    s = { ...s, ...repair(s) };
  }
  expect(got).toEqual(repairs.map(([code]) => code));
  expect(D.mayFix(K, s, "p", "retry")).toBeNull();
});

// Two proposals side by side: each action must act on the ticket and the checker named.
const two = (): DoorState => run(...parked, (s) => D.OwnerCreate(K, s, "q"), park("q"), propose("c"), (s) => D.Propose(K, s, "q", "e", "supersede", "r1"));
const changed = (a: DoorState, b: DoorState | null) =>
  b && Object.fromEntries(Object.entries(b).flatMap(([k, v]) => {
    const was = a[k as keyof DoorState];
    if (typeof v !== "object") return v === was ? [] : [[k, v]];
    const d = Object.entries(v).filter(([t, x]) => JSON.stringify(x) !== JSON.stringify((was as Record<string, unknown>)[t]));
    return d.length === 0 ? [] : [[k, Object.fromEntries(d)]];
  }));
const after = (s: DoorState, ...steps: Step[]): DoorState => steps.reduce((x, f) => f(x)!, s);

test("Propose records its parent, what follows and who proposed", () => {
  const s = run(...parked);
  expect(changed(s, D.Propose(K, s, "p", "e", "supersede", "r1"))).toEqual({
    phase: { e: "proposed" }, origin: { e: "doctor" }, parent: { e: "p" }, after: { e: "supersede" }, fixes: { p: ["e"] },
    proposer: { e: "r1" }, used: 1,
  });
});

test("an answer is the named checker's, on the named proposal", () => {
  const s = two();
  expect(changed(s, D.CheckPass(K, s, "c", "r2"))).toEqual({ passes: { c: ["r2"] } });
  expect(changed(s, D.CheckFail(K, s, "e", "o"))).toEqual({ failed: { e: true } });
  for (const f of [D.CheckPass, D.CheckFail]) {
    expect(f(K, s, "e", "r1")).toBeNull(); // it proposed e
    expect(f(K, s, "c", "r1")).not.toBeNull();
    expect(f(K, s, "c", "nobody")).toBeNull();
    expect(f(K, after(s, (x) => D.CheckPass(K, x, "c", "o")), "c", "o")).toBeNull(); // once
    const ripe = after(s, (x) => D.Ripen(K, x, "c"));
    expect(f(K, ripe, "c", "o")).toBeNull();
    expect(f(K, ripe, "e", "o")).not.toBeNull();
    expect(f(K, ripe, "c", "r1")).not.toBeNull();
  }
});

test("the other actions act on the ticket named", () => {
  const s = two();
  const over = { proposer: { c: null }, passes: { c: [] }, ripe: { c: false } };
  const ready = after(s, ...approved("c").slice(0, 3));
  const built = after(ready, (x) => D.ApproveFix(K, x, "c"));
  const landed = after(built, (x) => D.Merge(K, x, "c"));
  const failed = after(s, (x) => D.CheckFail(K, x, "c", "r1"));
  expect(changed(s, D.Ripen(K, s, "c"))).toEqual({ ripe: { c: true } });
  expect(changed(failed, D.Drop(K, failed, "c"))).toEqual({ phase: { c: "dropped" }, proposer: { c: null }, failed: { c: false } });
  expect(D.Drop(K, failed, "e")).toBeNull();
  const late = after(s, (x) => D.Ripen(K, x, "c"));
  expect(changed(late, D.Expire(K, late, "c"))).toEqual({ failed: { c: true } });
  expect(changed(ready, built)).toEqual({ phase: { c: "working" }, by: { c: "door" }, healable: { c: true }, ...over });
  for (const h of [true, false])
    expect(changed(built, D.Park(K, built, "c", h))).toEqual({
      phase: { c: "parked" }, by: { c: "none" }, streak: 1, ...(h ? {} : { healable: { c: false } }),
    });
  expect(changed(built, D.OwnerHold(K, built, "c"))).toEqual({ phase: { c: "parked" }, by: { c: "none" }, healable: { c: false } });
  expect(changed(built, landed)).toEqual({ phase: { c: "landed" }, by: { c: "none" } });
  expect(changed(landed, D.AfterFix(K, landed, "c"))).toEqual({
    phase: { c: "merged", p: "working" }, by: { p: "retry" }, retries: { p: 1 }, fixes: { p: [] },
  });
  expect(changed(landed, D.OwnerArchive(K, landed, "c"))).toEqual({ phase: { c: "archived" } });
  expect(changed(s, D.OwnerArchive(K, s, "q"))).toEqual({ phase: { q: "archived" }, fixes: { q: [] } });
  expect(changed(s, D.OwnerApprove(K, s, "p"))).toEqual({ phase: { p: "working" }, by: { p: "owner" }, fixes: { p: [] } });
  expect(changed(s, D.OwnerEdit(K, s, "p"))).toEqual({ healable: { p: false }, fixes: { p: [] } });
  const none = D.Init(K);
  expect(changed(none, D.OwnerCreate(K, none, "p"))).toEqual({
    phase: { p: "working" }, origin: { p: "owner" }, by: { p: "owner" }, healable: { p: true },
  });
});

test("SetCap changes the number alone, also below the proposals made", () => {
  const s = run(...parked, propose("c"), (x) => D.CheckFail(K, x, "c", "r1"), (x) => D.Drop(K, x, "c"), ...again, propose("e"));
  expect(s.used).toBe(2);
  for (const n of [1, 2, 12]) expect(changed(s, D.SetCap(K, s, n))).toEqual({ cap: n });
  const closed = after(s, (x) => D.Close(K, x));
  expect(changed(closed, D.SetCap(K, closed, 1))).toEqual({ cap: 1 });
});

test("SetCap refuses a number out of bounds, and the number there is", () => {
  const s = run(...parked);
  for (const n of [0, 13, D.CAP]) expect(D.SetCap(K, s, n)).toBeNull();
  expect(D.SetCap(K, after(s, (x) => D.SetCap(K, x, 5)), 5)).toBeNull();
});

test("mayFix counts against the owner's number, not the one at the start", () => {
  const s = run(...parked);
  for (const [cap, used, want] of [[1, 0, null], [1, 1, "cap"], [5, 4, null], [5, 5, "cap"], [5, 6, "cap"]] as const)
    expect(D.mayFix(K, { ...s, cap, used }, "p", "retry")).toBe(want);
});

test("the owner's numbers (#406)", () => {
  expect([D.WINDOW_MS / 60_000, D.LIMIT_MS / 3_600_000, D.CAP, D.BREAK, D.PASSES]).toEqual([15, 2, 3, 2, 2]);
  expect(D.CAPS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  expect(D.Init(K).cap).toBe(D.CAP);
});
