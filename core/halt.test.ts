// `step` against core/halt.ts: from each factory row the spec's state can be, every event that
// moves a halt gives the row core/halt.ts says, and halt_seq moves only with the halt.
import { describe, expect, test } from "vitest";
import * as H from "./halt.ts";
import { step, type State } from "./step.ts";
import { initial, sha } from "./test/fixture.ts";
import type { Actor, Baseline, EventKind, EventPayloads, FactoryRow, Seq } from "./types.ts";

const MAIN = sha("main"); // the newest commit the factory has seen
const OLDER = sha("older");
const SEQ: Seq = 100;
const BEGAN: Seq = 7;

const VERDICTS: readonly Baseline[] = ["green", "red", "unknown"];
const REASONS = ["none", "owner", "baseline", "invariant"] as const;

interface Row { readonly baseline: Baseline; readonly at: boolean; readonly red: boolean; readonly reason: (typeof REASONS)[number] }
// `main_red`: true when read red, false when read green, and either when unknown, as after a new commit.
const REDS = (b: Baseline): readonly boolean[] => (b === "unknown" ? [false, true] : [b === "red"]);
const ROWS: readonly Row[] = VERDICTS.flatMap((baseline) =>
  REDS(baseline).flatMap((red) => [true, false].flatMap((at) => REASONS.map((reason) => ({ baseline, at, red, reason })))));

function stateOf(r: Row): State {
  const s = initial();
  const factory: FactoryRow = {
    ...s.factory, main_sha: MAIN, baseline: r.baseline, baseline_sha: r.at ? MAIN : OLDER, main_red: r.red,
    halted: r.reason !== "none", halt_reason: r.reason === "none" ? null : r.reason, halt_seq: r.reason === "none" ? null : BEGAN,
  };
  return { ...s, factory };
}

interface Case<K extends EventKind = EventKind> {
  readonly name: string;
  readonly kind: K;
  readonly payload: EventPayloads[K];
  readonly actor: Actor;
  readonly model: (s: H.HaltState) => H.HaltState | null; // null: nothing changes
}
const c = <K extends EventKind>(x: Case<K>): Case => x as unknown as Case;

const CASES: readonly Case[] = [
  c({ name: "the owner's resume", kind: "Resumed", payload: {}, actor: "owner:leo", model: H.Resume }),
  c({ name: "the owner's resume unless main is red", kind: "Resumed", payload: { unless_red: true }, actor: "owner:leo", model: H.ResumeUnlessRed }),
  // A rollout's: the server has found no Halt of the owner's since, which `step` cannot see.
  c({ name: "a rollout's resume of its own halt", kind: "Resumed", payload: { unless_red: true, if_halt: BEGAN }, actor: "owner:leo", model: (s) => H.RolloutEnds(s, false) }),
  c({ name: "a rollout's resume of another halt", kind: "Resumed", payload: { unless_red: true, if_halt: BEGAN + 1 }, actor: "owner:leo", model: () => null }),
  c({ name: "the factory's own resume on the newest commit", kind: "Resumed", payload: { main: MAIN }, actor: "server", model: H.Go }),
  c({ name: "the factory's own resume on another commit", kind: "Resumed", payload: { main: OLDER }, actor: "server", model: () => null }),
  c({ name: "the owner's halt", kind: "Halted", payload: { reason: "owner", note: null }, actor: "owner:leo", model: H.Press }),
  c({ name: "an invariant", kind: "InvariantViolated", payload: { invariant: "x", ticket: null, event: 1 }, actor: "server", model: H.Trip }),
  c({ name: "main read green", kind: "MainObserved", payload: { main_sha: MAIN, ci: "pass" }, actor: "github", model: (s) => H.Read(s, "pass") }),
  c({ name: "main read red", kind: "MainObserved", payload: { main_sha: MAIN, ci: "fail" }, actor: "github", model: (s) => H.Read(s, "fail") }),
  c({ name: "main read pending", kind: "MainObserved", payload: { main_sha: MAIN, ci: "pending" }, actor: "github", model: (s) => H.Read(s, "pending") }),
];

const run = (s: State, x: Case) =>
  step(s, { seq: SEQ, ts: 1_000_000, actor: x.actor, ticket_id: null, kind: x.kind, payload: x.payload } as Parameters<typeof step>[1]);

const label = (r: Row) => `${r.baseline}, ${r.at ? "on the newest commit" : "on an older one"}, ${r.red ? "red" : "not red"}, ${r.reason}`;
const own = CASES.find((x) => x.name === "the factory's own resume on the newest commit")!;
const elsewhere = CASES.find((x) => x.name === "the factory's own resume on another commit")!;
const unlessRed = CASES.find((x) => x.name === "the owner's resume unless main is red")!;

describe("step against core/halt.ts, from each of the 32 rows", () => {
  for (const x of CASES) {
    test(x.name, () => {
      for (const r of ROWS) {
        const s = stateOf(r);
        const before = H.haltOf(s.factory);
        expect(before, label(r)).toEqual({ base: r.baseline === "green" ? "pass" : r.baseline === "red" ? "fail" : "unknown", at: r.at, red: r.red, reason: r.reason });
        const res = run(s, x);
        const f = res.state.factory;
        const want = x.model(before) ?? before;
        expect(H.haltOf(f), label(r)).toEqual(want);
        expect(f.halted, label(r)).toBe(want.reason !== "none");
        // A halt that changes hands between the owner and a red main starts anew from this event.
        const seq = want.reason === "none" ? null
          : before.reason === "none" || (before.reason === "baseline" && want.reason === "owner") || (before.reason === "owner" && want.reason === "baseline") ? SEQ
          : s.factory.halt_seq;
        expect(f.halt_seq, label(r)).toBe(seq);
        // A resume its rule does not allow is refused; any other event is taken, a no-op included.
        const rejected = x.kind === "Resumed" && x.model(before) === null ? "not-enabled" : null;
        const actions = before.reason === "none" && want.reason !== "none" ? ["Halt"]
          : before.reason !== "none" && want.reason === "none" ? ["Resume"]
          : [];
        expect([res.rejected, res.actions], label(r)).toEqual([rejected, actions]);
      }
    });
  }

  test("of the 32 rows exactly one takes the factory's own resume: main read green on the newest commit, halted because main was red", () => {
    const takes = ROWS.filter((r) => {
      const res = run(stateOf(r), own);
      return res.rejected === null && !res.state.factory.halted;
    });
    expect(takes).toEqual([{ baseline: "green", at: true, red: false, reason: "baseline" }]);
    expect(ROWS.filter((r) => run(stateOf(r), elsewhere).rejected === null)).toEqual([]);
  });

  test("a rollout's resume is refused, and changes nothing, without unless_red, of a halt that is no event's, or of an earlier one", () => {
    for (const r of ROWS) {
      const s = stateOf(r);
      const seq = s.factory.halt_seq ?? BEGAN; // no halt: the number the others would have
      const refusals: [EventPayloads["Resumed"], string][] = [
        [{ if_halt: seq }, "invalid"],
        [{ unless_red: true, if_halt: seq + 0.5 }, "invalid"],
        [{ unless_red: true, if_halt: seq - 1 }, "not-enabled"],
      ];
      for (const [payload, why] of refusals) {
        const res = run(s, c({ name: "", kind: "Resumed", payload, actor: "owner:leo", model: () => null }));
        expect([res.rejected, res.actions, res.state], `${label(r)}, ${JSON.stringify(payload)}`).toEqual([why, [], s]);
      }
    }
  });

  test("the owner's resume unless main is red takes the owner's halt alone, and starts no factory whose main is red", () => {
    const taken = ROWS.filter((r) => run(stateOf(r), unlessRed).rejected === null);
    expect(taken.map((r) => r.reason)).toEqual(taken.map(() => "owner"));
    expect(taken).toHaveLength(ROWS.filter((r) => r.reason === "owner").length);
    for (const r of taken) {
      const f = run(stateOf(r), unlessRed).state.factory;
      expect([f.halted, f.halt_reason], label(r)).toEqual(r.red ? [true, "baseline"] : [false, null]);
    }
    // Red is `main_red`: a new commit whose checks still run is red.
    expect(taken.filter((r) => r.red && r.baseline === "unknown")).toHaveLength(2);
  });
});
