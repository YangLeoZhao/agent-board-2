// What the owner's pauses leave with no runner (T301), on hand-made rows: each sentence in and out of its case,
// the runners that are not left, and the tickets that wait on a paused runner.
import { describe, expect, test } from "vitest";
import type { FaultRow, JobRow, RunnerRow, TicketRow } from "../core/types.ts";
import { holdsBy, pausedDetail, pausedFor, pausesLeave, pauseTells, ticketsWaiting, waitsOn, type Waits } from "./pause.ts";

const runner = (id: number, name: string, x: Partial<RunnerRow> = {}): RunnerRow =>
  ({ id, name, enabled: true, paused_since: null, limited: false, can: ["build:factory", "review"], ...x }) as RunnerRow;
const paused = (id: number, name: string, x: Partial<RunnerRow> = {}) => runner(id, name, { paused_since: 1000, ...x });
const ticket = (id: number, x: Partial<TicketRow> = {}): TicketRow => ({ id, lane: "factory", built_by: null, ...x }) as TicketRow;
const build = (id: number, ticket_id = id): JobRow => ({ id, ticket_id, kind: "build", seat: null, state: "queued" }) as JobRow;
const review = (id: number, ticket_id = id): JobRow => ({ id, ticket_id, kind: "review", seat: "claude", state: "queued" }) as JobRow;
const fault = (cls: "token-leak" | "builds-failing", runner: number, x: Partial<FaultRow> = {}): FaultRow =>
  ({ id: runner, class: cls, subject: `R${runner}`, detail: { runner }, acked_seq: null, resolved_seq: null, ...x }) as FaultRow;

interface Rows {
  readonly runners: RunnerRow[];
  readonly seats?: Waits["factory"]["seats"];
  readonly door?: Waits["factory"]["door"];
  readonly faults?: FaultRow[];
  readonly jobs?: JobRow[];
  readonly tickets?: TicketRow[];
}
const waits = (r: Rows): Waits => ({
  factory: { seats: r.seats ?? ["claude"], door: r.door ?? "owner" }, runners: r.runners, faults: r.faults ?? [], jobs: r.jobs ?? [], tickets: r.tickets ?? [],
});
const whats = (r: Rows) => pausesLeave(waits(r))?.consequences.map((c) => c.what) ?? [];
const tells = (r: Rows, id: number) => pauseTells(waits(r), id);

const STILL = "The factory stands still.";
const LAST = (name: string) => `Every change ${name} builds will wait.`;
const LANE = (lane: string) => `Nothing is built in the lane ${lane}.`;
const DOCTOR = "The doctor's fixes will be dropped.";
const reviewer = { can: ["review"] };

describe("no reviewer left", () => {
  test("is told with the names of each paused reviewer, one, two and three", () => {
    const why = (names: string) => `${STILL} No reviewer is left: no change that still needs a review can merge until ${names} is unpaused.`;
    const one = [paused(1, "mac", reviewer), runner(2, "devin", { can: ["build:devin"] })];
    expect(tells({ runners: one }, 1)).toEqual([why("mac")]);
    expect(tells({ runners: [...one, paused(3, "jessie", reviewer)] }, 1)).toEqual([why("mac or jessie")]);
    expect(tells({ runners: [...one, paused(3, "jessie", reviewer), paused(4, "kim", reviewer)] }, 1)).toEqual([why("mac, jessie or kim")]);
  });

  test("is not told while a reviewer is left, nor when the seat claude is not required", () => {
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", reviewer)] })).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", reviewer)], seats: ["instinct"] })).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", reviewer)], seats: ["claude", "instinct"] })).toEqual([STILL]);
  });

  test("a disabled reviewer is not left, and one disabled is no paused reviewer to unpause", () => {
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", { ...reviewer, enabled: false })] })).toEqual([STILL]);
    expect(whats({ runners: [paused(1, "mac", { ...reviewer, enabled: false })] })).toEqual([]);
    expect(pausesLeave(waits({ runners: [paused(1, "mac", reviewer), paused(2, "jessie", { ...reviewer, enabled: false })] }))?.runners)
      .toEqual([{ id: 1, name: "mac" }]);
  });

  test("a reviewer held by a token-leak or builds-failing fault is not left, nor helped by an unpause; one acknowledged is", () => {
    const rows = (f: FaultRow): Rows => ({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", reviewer)], faults: [f] });
    expect(whats(rows(fault("token-leak", 2)))).toEqual([STILL]);
    expect(whats(rows(fault("builds-failing", 2)))).toEqual([STILL]);
    expect(whats(rows(fault("token-leak", 2, { acked_seq: 5 })))).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", reviewer)], faults: [fault("builds-failing", 1)] })).toEqual([]);
  });
});

describe("the last reviewer", () => {
  test("is told of while it builds, and the paused reviewers are the ones an unpause helps", () => {
    const rows: Rows = { runners: [paused(1, "mac", reviewer), runner(2, "jessie")] };
    expect(tells(rows, 1)).toEqual([`${LAST("jessie")} jessie is now the only reviewer and cannot review its own builds.`]);
    expect(pausesLeave(waits(rows))).toEqual({
      consequences: [{ what: LAST("jessie"), why: "jessie is now the only reviewer and cannot review its own builds." }],
      runners: [{ id: 1, name: "mac" }], waiting: null,
    });
  });

  test("is not told of when it builds nothing, when two are left, or with no paused reviewer, or the seat not required", () => {
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", reviewer)] })).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie"), runner(3, "kim")] })).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", { can: ["build:factory"] }), runner(2, "jessie")] })).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie")], seats: ["instinct"] })).toEqual([]);
  });
});

describe("a lane with no runner left", () => {
  test("is told with the names of each paused runner of the lane, one, two and three", () => {
    const why = (names: string) => `${LANE("devin")} No runner is left for it until ${names} is unpaused.`;
    const devin = { can: ["build:devin"] };
    const base = [runner(1, "mac"), runner(2, "jessie")];
    expect(tells({ runners: [...base, paused(3, "devin", devin)] }, 3)).toEqual([why("devin")]);
    expect(tells({ runners: [...base, paused(3, "devin", devin), paused(4, "d2", devin)] }, 3)).toEqual([why("devin or d2")]);
    expect(tells({ runners: [...base, paused(3, "devin", devin), paused(4, "d2", devin), paused(5, "d3", devin)] }, 3)).toEqual([why("devin, d2 or d3")]);
  });

  test("is not told while a runner of the lane is left, nor for a lane none paused may build", () => {
    const devin = { can: ["build:devin"] };
    expect(whats({ runners: [runner(1, "mac"), runner(2, "jessie"), paused(3, "devin", devin), runner(4, "d2", devin)] })).toEqual([]);
    // No runner builds factory, and devin's only runner is disabled: neither lane is a pause's.
    expect(whats({ runners: [runner(1, "mac", reviewer), runner(2, "jessie", reviewer), runner(3, "devin", { ...devin, enabled: false })] })).toEqual([]);
    expect(whats({ runners: [runner(1, "mac", reviewer), runner(2, "jessie", reviewer), paused(3, "devin", { ...devin, enabled: false })] })).toEqual([]);
  });

  test("one held by a fault is not left; each lane is told in the order of its name", () => {
    const runners = [runner(1, "mac", reviewer), runner(2, "jessie", reviewer), paused(3, "zed", { can: ["build:zed"] }), paused(4, "devin", { can: ["build:devin"] }), runner(5, "d2", { can: ["build:devin"] })];
    expect(whats({ runners })).toEqual([LANE("zed")]);
    expect(whats({ runners: runners.slice(0, 4) })).toEqual([LANE("devin"), LANE("zed")]);
    expect(whats({ runners, faults: [fault("token-leak", 5)] })).toEqual([LANE("devin"), LANE("zed")]);
  });
});

describe("the doctor's fixes", () => {
  const why = (left: string) => `${DOCTOR} Each needs 2 runners to check it within 2 hours, and ${left} left.`;

  test("are told of with an open door and two enabled reviewers, while fewer than two are left", () => {
    expect(tells({ runners: [paused(1, "mac", reviewer), runner(2, "jessie")], door: "open" }, 1)).toEqual([
      `${LAST("jessie")} jessie is now the only reviewer and cannot review its own builds.`, why("only 1 is"),
    ]);
    expect(tells({ runners: [paused(1, "mac", reviewer), paused(2, "jessie", reviewer)], door: "open" }, 1).at(-1)).toBe(why("none is"));
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", reviewer)], door: "open", seats: ["instinct"] })).toEqual([DOCTOR]);
  });

  test("are not told of with the door shut, with one reviewer enabled, or one held by a fault, or with two left", () => {
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", reviewer)], door: "owner" })).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", reviewer)], door: "breaker" })).toEqual([]);
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", { ...reviewer, enabled: false })], door: "open" })).toEqual([STILL]);
    expect(whats({ runners: [paused(1, "mac", reviewer), paused(2, "jessie", reviewer)], door: "open", faults: [fault("token-leak", 2)] })).toEqual([STILL]);
    expect(whats({ runners: [paused(1, "mac", reviewer), runner(2, "jessie", reviewer), runner(3, "kim", reviewer)], door: "open" })).toEqual([]);
  });
});

describe("a pause alongside a usage limit", () => {
  const mac = paused(1, "mac", reviewer);
  const jessie = runner(2, "jessie", { ...reviewer, limited: true });
  const devin = paused(5, "devin", { can: ["build:devin"] });
  const d2 = runner(6, "d2", { can: ["build:devin"], limited: true });

  test("the factory stands still for now, with one or several of each reason", () => {
    const rows = { runners: [mac, jessie, d2] };
    expect(tells(rows, 1)).toEqual([
      "The factory stands still for now. mac is paused and jessie is at its usage limit: no change that still needs a review can merge until mac is unpaused or the usage limit of jessie ends.",
    ]);
    expect(pausesLeave(waits(rows))).toEqual({
      consequences: [{
        what: "The factory stands still for now.",
        why: "mac is paused and jessie is at its usage limit: no change that still needs a review can merge until mac is unpaused or the usage limit of jessie ends.",
      }],
      runners: [{ id: 1, name: "mac" }], waiting: null,
    });
    const kim = paused(3, "kim", reviewer);
    const leo = runner(4, "leo", { ...reviewer, limited: true });
    expect(tells({ runners: [mac, jessie, kim, leo] }, 1)).toEqual([
      "The factory stands still for now. mac and kim are paused and jessie and leo are at their usage limit: no change that still needs a review can merge until mac or kim is unpaused or the usage limit of jessie or leo ends.",
    ]);
  });

  test("the last reviewer cannot review its own builds for now", () => {
    const kim = runner(3, "kim", { ...reviewer, limited: true });
    expect(tells({ runners: [mac, runner(2, "jessie"), kim] }, 1)).toEqual([
      "Every change jessie builds will wait for now. jessie cannot review its own builds, mac is paused and kim is at its usage limit.",
    ]);
  });

  test("a lane waits for now, not on limits in other lanes or for other work", () => {
    expect(tells({ runners: [devin, d2, jessie] }, 5)).toEqual([
      "Nothing is built in the lane devin for now. devin is paused and d2 is at its usage limit: its tickets wait until devin is unpaused or the usage limit of d2 ends.",
    ]);
    expect(tells({ runners: [devin, jessie] }, 5)).toEqual([
      "Nothing is built in the lane devin. No runner is left for it until devin is unpaused.",
    ]);
    expect(tells({ runners: [mac, d2] }, 1)).toEqual([
      "The factory stands still. No reviewer is left: no change that still needs a review can merge until mac is unpaused.",
    ]);
  });

  test("the doctor's fixes may be dropped while reviewers are paused and at their usage limits", () => {
    expect(tells({ runners: [mac, jessie, runner(3, "kim", reviewer)], door: "open" }, 1)).toEqual([
      "The doctor's fixes may be dropped. Each needs 2 runners to check it within 2 hours, and only 1 is left while mac is paused and jessie is at its usage limit.",
    ]);
    expect(tells({ runners: [mac, jessie], door: "open", seats: ["instinct"] }, 1)).toEqual([
      "The doctor's fixes may be dropped. Each needs 2 runners to check it within 2 hours, and none is left while mac is paused and jessie is at its usage limit.",
    ]);
  });

  test("a limit alone is not a pause's consequence", () => {
    const rows: Rows = { runners: [jessie, d2], door: "open", jobs: [review(1), build(2)], tickets: [ticket(1), ticket(2, { lane: "devin" })] };
    expect(pausesLeave(waits(rows))).toBeNull();
    expect(tells(rows, 1)).toEqual([]);
  });

  test("a paused runner at its usage limit needs both holds to end", () => {
    const macLimited = { ...mac, limited: true };
    expect(tells({ runners: [macLimited] }, 1)).toEqual([
      "The factory stands still. No reviewer is left: no change that still needs a review can merge until mac is unpaused and its usage limit ends.",
    ]);
    const kim = paused(3, "kim", reviewer);
    expect(tells({ runners: [macLimited, jessie, kim] }, 1)).toEqual([
      "The factory stands still for now. mac and kim are paused and jessie is at its usage limit: no change that still needs a review can merge until kim is unpaused or the usage limit of jessie ends or mac is unpaused and its usage limit ends.",
    ]);
    expect(tells({ runners: [{ ...devin, limited: true }] }, 5)).toEqual([
      "Nothing is built in the lane devin. No runner is left for it until devin is unpaused and its usage limit ends.",
    ]);
  });

  test("a limit on a runner held by a fault does not change the words", () => {
    const jessiePaused = { ...jessie, paused_since: 1000 };
    for (const rows of [
      { runners: [mac, jessie], faults: [fault("token-leak", 2)] },
      { runners: [mac, jessiePaused], faults: [fault("builds-failing", 2)] },
    ]) {
      expect(tells(rows, 1)).toEqual(tells({ ...rows, runners: rows.runners.map((r) => ({ ...r, limited: false })) }, 1));
    }
  });

  test("the row and card include a ticket waiting on a pause and a usage limit", () => {
    const job = review(1);
    const t = ticket(1);
    const holds = holdsBy([]);
    const rows = { jobs: [job], tickets: [t], runners: [mac, jessie] };
    expect(pausedDetail(holds, job, t, rows.runners)).toBe("mac; at the usage limit: jessie");
    expect(pausesLeave(waits(rows))?.waiting).toBe("1 ticket waits on mac.");
    expect(tells(rows, 1).at(-1)).toBe("1 ticket waits on mac.");
    const free = [mac, { ...jessie, limited: false }];
    expect(pausedDetail(holds, job, t, free)).toBeNull();
    expect(pausesLeave(waits({ ...rows, runners: free }))).toBeNull();
    expect(pausedDetail(holds, job, { ...t, built_by: jessie.id }, rows.runners)).toBe("mac");
    expect(pausedDetail(holds, job, t, [jessie])).toBeNull();
  });
});

describe("the tickets that wait on a paused runner", () => {
  test("pausedFor: every enabled runner that may take the job, when each is paused; one free is enough for none", () => {
    const mac = paused(1, "mac");
    const jessie = paused(2, "jessie");
    expect(pausedFor(build(1), ticket(1), [mac, jessie])).toEqual([mac, jessie]);
    expect(pausedFor(build(1), ticket(1), [mac, runner(2, "jessie")])).toEqual([]);
    expect(pausedFor(build(1), ticket(1), [mac, jessie, runner(3, "kim", { enabled: false })])).toEqual([mac, jessie]);
    expect(pausedFor(build(1), ticket(1), [mac, runner(2, "devin", { can: ["build:devin"] })])).toEqual([mac]);
    expect(pausedFor(build(1), ticket(1), [])).toEqual([]);
    expect(pausedFor(build(1), ticket(1, { lane: "devin" }), [mac])).toEqual([]);
  });

  test("a review whose only free reviewer built it waits on the paused one; one a free runner may take does not", () => {
    const runners = [paused(1, "mac", reviewer), runner(2, "jessie"), runner(3, "kim")];
    const rows = (built_by: number): Rows => ({ runners, jobs: [review(1)], tickets: [ticket(1, { built_by })] });
    expect(ticketsWaiting(waits(rows(2)), [1])).toBe(0); // kim may take it
    const lone = { ...rows(2), runners: runners.slice(0, 2) };
    expect(ticketsWaiting(waits(lone), [1])).toBe(1);
    expect(ticketsWaiting(waits(lone), [2])).toBe(0);
    expect(tells(lone, 1).at(-1)).toBe("1 ticket waits on mac.");
    expect(tells(lone, 2).at(-1)).not.toMatch(/waits? on/);
  });

  test("are counted once each, for the runners asked, and told in /day with the paused runners waited on", () => {
    const devin = paused(3, "devin", { can: ["build:devin"] });
    const d2 = paused(4, "d2", { can: ["build:devin"] });
    const lane = { lane: "devin" };
    const rows: Rows = {
      runners: [runner(1, "mac"), runner(2, "jessie"), devin, d2],
      jobs: [build(1), build(2), build(3), build(4), review(5, 1)],
      tickets: [ticket(1, lane), ticket(2, lane), ticket(3, lane), ticket(4)],
    };
    expect(ticketsWaiting(waits(rows), [3])).toBe(3);
    expect(ticketsWaiting(waits(rows), [3, 4])).toBe(3);
    expect(ticketsWaiting(waits(rows), [1])).toBe(0);
    expect(tells(rows, 3)).toEqual([`${LANE("devin")} No runner is left for it until devin or d2 is unpaused.`, "3 tickets wait on devin."]);
    expect(pausesLeave(waits(rows))).toMatchObject({ runners: [{ id: 3, name: "devin" }, { id: 4, name: "d2" }], waiting: "3 tickets wait on devin or d2." });
  });

  test("a ticket waited on with nothing else to say is still told; with nothing at all, null and no sentence", () => {
    // The seat claude not required, so no reviewer is told of; jessie built the ticket, so its review waits on mac.
    const rows: Rows = { runners: [paused(1, "mac", reviewer), runner(2, "jessie")], seats: ["instinct"], jobs: [review(1)], tickets: [ticket(1, { built_by: 2 })] };
    expect(pausesLeave(waits(rows))).toEqual({ consequences: [], runners: [{ id: 1, name: "mac" }], waiting: "1 ticket waits on mac." });
    expect(pausesLeave(waits({ runners: [runner(1, "mac"), runner(2, "jessie")] }))).toBeNull();
    expect(tells({ runners: [runner(1, "mac"), runner(2, "jessie")] }, 1)).toEqual([]);
  });

  test("a job whose only runner is paused and held by a fault waits on no one: its unpause would not help", () => {
    const rows = (f: FaultRow): Rows => ({
      runners: [paused(1, "mac", { can: ["build:devin"] }), runner(2, "jessie")], faults: [f], jobs: [build(1)], tickets: [ticket(1, { lane: "devin" })],
    });
    for (const cls of ["token-leak", "builds-failing"] as const) {
      expect(ticketsWaiting(waits(rows(fault(cls, 1))), [1])).toBe(0);
      expect(pausesLeave(waits(rows(fault(cls, 1))))).toBeNull();
      expect(tells(rows(fault(cls, 1)), 1)).toEqual([]);
    }
    // Acknowledged, the fault holds it no more: the ticket waits on mac, and the lane is told.
    expect(ticketsWaiting(waits(rows(fault("token-leak", 1, { acked_seq: 5 }))), [1])).toBe(1);
    expect(pausesLeave(waits(rows(fault("token-leak", 1, { acked_seq: 5 }))))).toMatchObject({ runners: [{ id: 1, name: "mac" }], waiting: "1 ticket waits on mac." });
  });

  test("a job two runners may take, one paused by the owner and one held by a fault only, waits on the paused one", () => {
    const devin = { can: ["build:devin"] };
    const runners = [paused(1, "mac", devin), runner(2, "d2", devin), runner(3, "jessie")];
    const rows = (f: FaultRow): Rows => ({ runners, faults: [f], jobs: [build(1)], tickets: [ticket(1, { lane: "devin" })] });
    for (const cls of ["token-leak", "builds-failing"] as const) {
      expect(ticketsWaiting(waits(rows(fault(cls, 2))), [1])).toBe(1);
      expect(ticketsWaiting(waits(rows(fault(cls, 2))), [2])).toBe(0);
      expect(pausesLeave(waits(rows(fault(cls, 2))))).toMatchObject({ runners: [{ id: 1, name: "mac" }], waiting: "1 ticket waits on mac." });
      expect(tells(rows(fault(cls, 2)), 1).at(-1)).toBe("1 ticket waits on mac.");
    }
    // The alarms' rule is unchanged: d2 is no owner's pause, so the job is not the owner's wait.
    expect(pausedFor(build(1), ticket(1, { lane: "devin" }), runners)).toEqual([]);
    // Acknowledged, d2 is free and may take the job: it waits on no one.
    expect(ticketsWaiting(waits(rows(fault("token-leak", 2, { acked_seq: 5 }))), [1])).toBe(0);
  });
});

// T325: the row (pausedDetail) and the card (ticketsWaiting, pausesLeave) ask one function what holds a runner back.
describe("what holds a runner back", () => {
  const STATES = ["free", "paused", "fault", "both", "disabled", "limited", "paused and limited"] as const;
  type State = (typeof STATES)[number];
  const mixes: State[][] = STATES.flatMap((a) => STATES.flatMap((b) => STATES.map((c) => [a, b, c])));

  test("holdsBy: the owner's pause, an open token-leak or builds-failing fault, both, or nothing", () => {
    const holds = holdsBy([fault("token-leak", 2), fault("builds-failing", 3), fault("token-leak", 4, { acked_seq: 5 }), fault("token-leak", 5, { resolved_seq: 5 })]);
    expect([runner(1, "a"), paused(1, "a"), runner(2, "b"), paused(2, "b"), paused(3, "c"), runner(4, "d"), runner(5, "e")].map(holds))
      .toEqual([[], ["paused"], ["fault"], ["paused", "fault"], ["paused", "fault"], [], []]);
  });

  test(`every mix of three runners (${mixes.length}): the row and the card name the same paused runners`, () => {
    expect(mixes).toHaveLength(343);
    const names = ["mac", "jessie", "kim"];
    for (const mix of mixes) {
      const runners = mix.map((s, i) => (s === "paused" || s === "both" || s === "paused and limited" ? paused : runner)(
        i + 1, names[i]!, { enabled: s !== "disabled", limited: s === "limited" || s === "paused and limited" },
      ));
      const faults = mix.flatMap((s, i) => (s === "fault" || s === "both" ? [fault(i % 2 === 0 ? "token-leak" : "builds-failing", i + 1)] : []));
      const v = waits({ runners, faults, jobs: [build(1)], tickets: [ticket(1)] });
      const holds = holdsBy(faults);
      const enabled = runners.filter((_, i) => mix[i] !== "disabled");
      const frees = runners.filter((_, i) => mix[i] === "paused" || mix[i] === "paused and limited");
      const limited = runners.filter((_, i) => mix[i] === "limited");
      const waited = mix.some((s) => s === "free") ? [] : frees;
      const card = runners.filter((r) => ticketsWaiting(v, [r.id]) > 0);
      const row = pausedDetail(holds, build(1), ticket(1), runners);
      const alarm = enabled.length > 0 && mix.every((s) => s === "fault" || s === "both" || s === "disabled");
      const why = mix.join(", ");
      const said = waited.length < 2 ? waited.map((r) => r.name).join("") : `${waited.slice(0, -1).map((r) => r.name).join(", ")} or ${waited.at(-1)!.name}`;

      expect(waitsOn(holds, build(1), ticket(1), runners), why).toEqual(waited);
      expect(card, why).toEqual(waited);
      expect(pausesLeave(v)?.waiting ?? null, why).toBe(waited.length === 0 ? null : `1 ticket waits on ${said}.`);
      const limits = limited.length > 0 ? `; at the usage limit: ${limited.map((r) => r.name).join(", ")}` : "";
      expect(row, why).toBe(waited.length > 0 ? waited.map((r) => r.name).join(", ") + limits : alarm ? `${enabled.map((r) => r.name).join(", ")}, by an open alarm` : null);
      // The alarms keep their own rule: every enabled taker paused by the owner, faults or not.
      const alarmsSilent = enabled.length > 0 && mix.every((s) => s === "paused" || s === "both" || s === "disabled" || s === "paused and limited");
      expect(pausedFor(build(1), ticket(1), runners), why).toEqual(alarmsSilent ? enabled : []);
    }
  });

  test("the ticket's two cases: one paused and the other held; the only one paused and held", () => {
    const one = [paused(1, "mac"), runner(2, "jessie")];
    const rows: Rows = { runners: one, faults: [fault("token-leak", 2)], jobs: [build(1)], tickets: [ticket(1)] };
    expect(pausedDetail(holdsBy(rows.faults!), build(1), ticket(1), one)).toBe("mac");
    expect(pausesLeave(waits(rows))?.waiting).toBe("1 ticket waits on mac.");
    const lone = [paused(1, "mac")];
    const alone: Rows = { runners: lone, faults: [fault("builds-failing", 1)], jobs: [build(1)], tickets: [ticket(1)] };
    expect(pausedDetail(holdsBy(alone.faults!), build(1), ticket(1), lone)).toBe("mac, by an open alarm");
    expect(pausesLeave(waits(alone))).toBeNull();
  });

  test("a runner that built the change or lacks the capability is no taker", () => {
    const runners = [paused(1, "mac", reviewer), runner(2, "jessie", reviewer), runner(3, "devin", { can: ["build:devin"] })];
    const holds = holdsBy([fault("token-leak", 3)]);
    expect(pausedDetail(holds, review(1), ticket(1, { built_by: 2 }), runners)).toBe("mac");
    expect(pausedDetail(holds, review(1), ticket(1, { built_by: 1 }), runners)).toBeNull();
    expect(pausedDetail(holds, build(1), ticket(1, { lane: "devin" }), runners)).toBe("devin, by an open alarm");
    expect(pausedDetail(holds, build(1), ticket(1, { lane: "zed" }), runners)).toBeNull();
  });
});
