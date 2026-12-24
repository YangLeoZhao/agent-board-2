// core/lease.ts on hand-built states, for what the conformance check cannot
// see: it compares the set of next states over all of an action's arguments,
// so it misses an argument mapped to the wrong result. Each case names the
// runner, job, outcome or message acted on, and gives the whole next state.
import { describe, expect, test } from "vitest";
import * as L from "./lease.ts";
import type { LeaseConst, LeaseState, Msg } from "./lease.ts";

// spec/Lease.cfg
const K: LeaseConst = { jobs: ["j1", "j2"], runners: ["r1", "r2"], maxGen: 2, fenced: true, picky: [], picker: [], maxMain: 1 };
const UNFENCED: LeaseConst = { ...K, fenced: false };
const msg = (job: string, tok: number, out: L.Out): Msg => ({ job, tok, out });

describe("Lease(r, j)", () => {
  // Both runners idle, both jobs queued; j1 was leased once before.
  const s: LeaseState = {
    st: { j1: "queued", j2: "queued" }, gen: { j1: 1, j2: 0 }, tok: { j1: 0, j2: 0 }, holder: { j1: null, j2: null },
    next: 2, rjob: { r1: null, r2: null }, rtok: { r1: 0, r2: 0 }, paused: { r1: false, r2: false }, net: [msg("j1", 1, "fail")], stale: false, main: 1, low: { r1: 0, r2: 0 }, old: false,
  };
  // st[j] = "leased", gen[j] = @ + 1, tok[j] = next, holder[j] = r, rjob[r] = j, rtok[r] = next, next' = next + 1
  test("r1 takes j1", () => {
    expect(L.Lease(K, s, "r1", "j1")).toEqual({
      ...s, st: { j1: "leased", j2: "queued" }, gen: { j1: 2, j2: 0 }, tok: { j1: 2, j2: 0 }, holder: { j1: "r1", j2: null },
      next: 3, rjob: { r1: "j1", r2: null }, rtok: { r1: 2, r2: 0 }, low: { r1: 1, r2: 0 },
    });
  });
  test("r1 takes j2", () => {
    expect(L.Lease(K, s, "r1", "j2")).toEqual({
      ...s, st: { j1: "queued", j2: "leased" }, gen: { j1: 1, j2: 1 }, tok: { j1: 0, j2: 2 }, holder: { j1: null, j2: "r1" },
      next: 3, rjob: { r1: "j2", r2: null }, rtok: { r1: 2, r2: 0 }, low: { r1: 1, r2: 0 },
    });
  });
  test("r2 takes j1", () => {
    expect(L.Lease(K, s, "r2", "j1")).toEqual({
      ...s, st: { j1: "leased", j2: "queued" }, gen: { j1: 2, j2: 0 }, tok: { j1: 2, j2: 0 }, holder: { j1: "r2", j2: null },
      next: 3, rjob: { r1: null, r2: "j1" }, rtok: { r1: 0, r2: 2 }, low: { r1: 0, r2: 1 },
    });
  });
  test("a job in Picky goes only to a runner in Picker (#337)", () => {
    const k: LeaseConst = { ...K, picky: ["j1"], picker: ["r1"] };
    expect(L.Lease(k, s, "r2", "j1")).toBeNull();
    expect(L.Lease(k, s, "r1", "j1")).toEqual(L.Lease(K, s, "r1", "j1"));
    expect(L.Lease(k, s, "r2", "j2")).toEqual(L.Lease(K, s, "r2", "j2"));
  });
  test("r2 takes j2", () => {
    expect(L.Lease(K, s, "r2", "j2")).toEqual({
      ...s, st: { j1: "queued", j2: "leased" }, gen: { j1: 1, j2: 1 }, tok: { j1: 0, j2: 2 }, holder: { j1: null, j2: "r2" },
      next: 3, rjob: { r1: null, r2: "j2" }, rtok: { r1: 0, r2: 2 }, low: { r1: 0, r2: 1 },
    });
  });

  // rjob[r] = NoJob /\ st[j] = "queued": r1 works on j2, so only r2 may take j1.
  const busy: LeaseState = {
    ...s, st: { j1: "queued", j2: "leased" }, gen: { j1: 0, j2: 1 }, tok: { j1: 0, j2: 1 }, holder: { j1: null, j2: "r1" },
    rjob: { r1: "j2", r2: null }, rtok: { r1: 1, r2: 0 },
  };
  test("a busy runner or a leased job: no step", () => {
    expect(L.Lease(K, busy, "r1", "j1")).toBeNull();
    expect(L.Lease(K, busy, "r1", "j2")).toBeNull();
    expect(L.Lease(K, busy, "r2", "j2")).toBeNull();
    expect(L.Lease(K, busy, "r2", "j1")).toEqual({
      ...busy, st: { j1: "leased", j2: "leased" }, gen: { j1: 1, j2: 1 }, tok: { j1: 2, j2: 1 }, holder: { j1: "r2", j2: "r1" },
      next: 3, rjob: { r1: "j2", r2: "j1" }, rtok: { r1: 1, r2: 2 }, low: { r1: 0, r2: 1 },
    });
  });
  test("a paused runner cannot lease, and Ack unpauses it", () => {
    const p: LeaseState = { ...s, paused: { r1: true, r2: false } };
    expect(L.Lease(K, p, "r1", "j1")).toBeNull();
    expect(L.Lease(K, p, "r2", "j1")).not.toBeNull();
    expect(L.Ack(K, p, "r2")).toBeNull();
    expect(L.Ack(K, p, "r1")).toEqual(s);
  });
});

// r1 works on j1 under token 3, r2 on j2 under token 2. One report is out already.
const working: LeaseState = {
  st: { j1: "leased", j2: "leased" }, gen: { j1: 2, j2: 1 }, tok: { j1: 3, j2: 2 }, holder: { j1: "r1", j2: "r2" },
  next: 4, rjob: { r1: "j1", r2: "j2" }, rtok: { r1: 3, r2: 2 }, paused: { r1: false, r2: false }, net: [msg("j1", 1, "fail")], stale: false, main: 1, low: { r1: 0, r2: 0 }, old: false,
};

describe("Finish(r, o)", () => {
  // net' = net \cup {[job |-> rjob[r], tok |-> rtok[r], out |-> o]} /\ Forget(r)
  test("r1 reports ok: j1, token 3", () => {
    expect(L.Finish(K, working, "r1", "ok")).toEqual({
      ...working, net: [msg("j1", 1, "fail"), msg("j1", 3, "ok")], rjob: { r1: null, r2: "j2" }, rtok: { r1: 0, r2: 2 },
    });
  });
  test("r1 reports fail: j1, token 3", () => {
    expect(L.Finish(K, working, "r1", "fail")).toEqual({
      ...working, net: [msg("j1", 1, "fail"), msg("j1", 3, "fail")], rjob: { r1: null, r2: "j2" }, rtok: { r1: 0, r2: 2 },
    });
  });
  test("r2 reports ok: j2, token 2", () => {
    expect(L.Finish(K, working, "r2", "ok")).toEqual({
      ...working, net: [msg("j1", 1, "fail"), msg("j2", 2, "ok")], rjob: { r1: "j1", r2: null }, rtok: { r1: 3, r2: 0 },
    });
  });
  test("r2 reports fail: j2, token 2", () => {
    expect(L.Finish(K, working, "r2", "fail")).toEqual({
      ...working, net: [msg("j1", 1, "fail"), msg("j2", 2, "fail")], rjob: { r1: "j1", r2: null }, rtok: { r1: 3, r2: 0 },
    });
  });
  // net is a set: the same report again leaves it as it is.
  test("a report already in net is not added twice", () => {
    const zombie: LeaseState = { ...working, rtok: { r1: 1, r2: 2 } };
    expect(L.Finish(K, zombie, "r1", "fail")).toEqual({ ...zombie, rjob: { r1: null, r2: "j2" }, rtok: { r1: 0, r2: 2 } });
  });
  // rjob[r] # NoJob
  test("an idle runner: no step", () => {
    const idle: LeaseState = { ...working, rjob: { r1: "j1", r2: null }, rtok: { r1: 3, r2: 0 } };
    expect(L.Finish(K, idle, "r2", "ok")).toBeNull();
    expect(L.Finish(K, idle, "r2", "fail")).toBeNull();
  });
});

describe("MainMoves and Fetch(r)", () => {
  const k: LeaseConst = { ...K, maxMain: 3 };
  // r1 was leased j1 when main was 1, r2 was leased j2 when it was 2. Neither has its base.
  const s: LeaseState = { ...working, main: 2, low: { r1: 1, r2: 2 } };
  test("main moves up to MaxMain", () => {
    expect(L.MainMoves(k, s)).toEqual({ ...s, main: 3 });
    expect(L.MainMoves(k, { ...s, main: 3 })).toBeNull();
  });
  test("a lease records main as it is then", () => {
    const idle: LeaseState = { ...s, st: { j1: "queued", j2: "leased" }, rjob: { r1: null, r2: "j2" }, low: { r1: 0, r2: 1 } };
    expect(L.Lease(k, idle, "r1", "j1")!.low).toEqual({ r1: 2, r2: 1 });
  });
  test("a runner takes the main there is now, once", () => {
    expect(L.Fetch(k, s, "r1")).toEqual({ ...s, low: { r1: 0, r2: 2 } });
    expect(L.Fetch(k, s, "r2")).toEqual({ ...s, low: { r1: 1, r2: 0 } });
    expect(L.Fetch(k, L.Fetch(k, s, "r1")!, "r1")).toBeNull();
  });
  // old' = (old \/ b < low[r]). Main never goes back, so no reachable state has main < low[r].
  test("a base older than main at the lease is recorded for good", () => {
    const back: LeaseState = { ...s, main: 1 };
    const n = L.Fetch(k, back, "r2")!;
    expect(n).toEqual({ ...back, low: { r1: 1, r2: 0 }, old: true });
    expect(L.Fetch(k, n, "r1")!.old).toBe(true);
  });
  test("without a base a runner can only fail, and that clears it", () => {
    expect(L.Finish(k, s, "r1", "ok")).toBeNull();
    expect(L.Finish(k, s, "r1", "leak")).toBeNull();
    expect(L.Finish(k, s, "r1", "fail")!.low).toEqual({ r1: 0, r2: 2 });
    expect(L.Crash(k, s, "r2")!.low).toEqual({ r1: 1, r2: 0 });
  });
});

describe("Crash(r)", () => {
  // Forget(r) /\ UNCHANGED <<st, gen, tok, holder, next, net, stale>>
  test("r1 forgets j1; j1 stays leased to it", () => {
    expect(L.Crash(K, working, "r1")).toEqual({ ...working, rjob: { r1: null, r2: "j2" }, rtok: { r1: 0, r2: 2 } });
  });
  test("r2 forgets j2; j2 stays leased to it", () => {
    expect(L.Crash(K, working, "r2")).toEqual({ ...working, rjob: { r1: "j1", r2: null }, rtok: { r1: 3, r2: 0 } });
  });
});

describe("LeaseLost(r)", () => {
  // j1's lease to r1 (token 1) expired and j1 was leased again to r2 (token 3).
  const s: LeaseState = {
    st: { j1: "leased", j2: "queued" }, gen: { j1: 2, j2: 0 }, tok: { j1: 3, j2: 0 }, holder: { j1: "r2", j2: null },
    next: 4, rjob: { r1: "j1", r2: "j1" }, rtok: { r1: 1, r2: 3 }, paused: { r1: false, r2: false }, net: [], stale: false, main: 1, low: { r1: 0, r2: 0 }, old: false,
  };
  // rjob[r] # NoJob /\ tok[rjob[r]] # rtok[r]
  test("r1, the zombie, stops", () => {
    expect(L.LeaseLost(K, s, "r1")).toEqual({ ...s, rjob: { r1: null, r2: "j1" }, rtok: { r1: 0, r2: 3 } });
  });
  test("r2 holds the live lease: no step", () => {
    expect(L.LeaseLost(K, s, "r2")).toBeNull();
  });
});

describe("Expire(j)", () => {
  // Retry(j): st[j] = IF gen[j] < MaxGen THEN "queued" ELSE "parked". Release(j). rjob and rtok unchanged.
  test("j1 has had MaxGen leases: it parks", () => {
    expect(L.Expire(K, working, "j1")).toEqual({
      ...working, st: { j1: "parked", j2: "leased" }, tok: { j1: 0, j2: 2 }, holder: { j1: null, j2: "r2" },
    });
  });
  test("j2 has had one lease: it is queued again", () => {
    expect(L.Expire(K, working, "j2")).toEqual({
      ...working, st: { j1: "leased", j2: "queued" }, tok: { j1: 3, j2: 0 }, holder: { j1: "r1", j2: null },
    });
  });
  // st[j] = "leased"
  test("a job not leased: no step", () => {
    const s: LeaseState = { ...working, st: { j1: "leased", j2: "queued" } };
    expect(L.Expire(K, s, "j2")).toBeNull();
  });
});

describe("Cancel(j)", () => {
  // st[j] \in {"queued", "leased"}: st[j] = "parked" /\ Release(j)
  test("j1 parks and is released", () => {
    expect(L.Cancel(K, working, "j1")).toEqual({
      ...working, st: { j1: "parked", j2: "leased" }, tok: { j1: 0, j2: 2 }, holder: { j1: null, j2: "r2" },
    });
  });
  test("j2 parks and is released", () => {
    expect(L.Cancel(K, working, "j2")).toEqual({
      ...working, st: { j1: "leased", j2: "parked" }, tok: { j1: 3, j2: 0 }, holder: { j1: "r1", j2: null },
    });
  });
  test("a succeeded job: no step", () => {
    const s: LeaseState = { ...working, st: { j1: "leased", j2: "succeeded" } };
    expect(L.Cancel(K, s, "j2")).toBeNull();
  });
});

describe("Deliver(m)", () => {
  // j1 (one retry left) is leased under token 3, j2 (none left) under token 4.
  // Every report on the live tokens is in net, and one from j1's dead lease.
  const s: LeaseState = {
    st: { j1: "leased", j2: "leased" }, gen: { j1: 1, j2: 2 }, tok: { j1: 3, j2: 4 }, holder: { j1: "r1", j2: "r2" },
    next: 5, rjob: { r1: "j1", r2: "j2" }, rtok: { r1: 3, r2: 4 }, paused: { r1: false, r2: false },
    net: [msg("j1", 1, "ok"), msg("j1", 3, "fail"), msg("j1", 3, "leak"), msg("j1", 3, "ok"), msg("j2", 4, "fail"), msg("j2", 4, "ok")],
    stale: false, main: 1, low: { r1: 0, r2: 0 }, old: false,
  };
  // IF m.out = "fail" THEN Retry(m.job) ELSE st' = [st EXCEPT ![m.job] = "succeeded"]. Release(m.job).
  test("leak for j1: j1 succeeds and r1 is paused", () => {
    expect(L.Deliver(K, s, msg("j1", 3, "leak"))).toEqual({
      ...s, st: { j1: "succeeded", j2: "leased" }, tok: { j1: 0, j2: 4 }, holder: { j1: null, j2: "r2" }, paused: { r1: true, r2: false },
    });
  });
  test("ok for j1: j1 succeeds", () => {
    expect(L.Deliver(K, s, msg("j1", 3, "ok"))).toEqual({
      ...s, st: { j1: "succeeded", j2: "leased" }, tok: { j1: 0, j2: 4 }, holder: { j1: null, j2: "r2" },
    });
  });
  test("fail for j1, gen 1 < MaxGen: j1 is queued again", () => {
    expect(L.Deliver(K, s, msg("j1", 3, "fail"))).toEqual({
      ...s, st: { j1: "queued", j2: "leased" }, tok: { j1: 0, j2: 4 }, holder: { j1: null, j2: "r2" },
    });
  });
  test("ok for j2: j2 succeeds", () => {
    expect(L.Deliver(K, s, msg("j2", 4, "ok"))).toEqual({
      ...s, st: { j1: "leased", j2: "succeeded" }, tok: { j1: 3, j2: 0 }, holder: { j1: "r1", j2: null },
    });
  });
  test("fail for j2, gen 2 = MaxGen: j2 parks", () => {
    expect(L.Deliver(K, s, msg("j2", 4, "fail"))).toEqual({
      ...s, st: { j1: "leased", j2: "parked" }, tok: { j1: 3, j2: 0 }, holder: { j1: "r1", j2: null },
    });
  });
  // m \in net
  test("a report not in net: no step", () => {
    expect(L.Deliver(K, s, msg("j2", 3, "ok"))).toBeNull();
  });
  // Accepts(m): Fenced => tok[m.job] = m.tok. stale' = (stale \/ tok[m.job] # m.tok)
  test("the dead lease's report: refused when fenced, accepted and stale when not", () => {
    expect(L.Deliver(K, s, msg("j1", 1, "ok"))).toBeNull();
    expect(L.Deliver(UNFENCED, s, msg("j1", 1, "ok"))).toEqual({
      ...s, st: { j1: "succeeded", j2: "leased" }, tok: { j1: 0, j2: 4 }, holder: { j1: null, j2: "r2" }, stale: true,
    });
  });
});
