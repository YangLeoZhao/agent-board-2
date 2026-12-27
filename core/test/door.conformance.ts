// core/door.ts against TLC's state graphs of core/test/Door.conf.cfg, Door.disable.conf.cfg, in which the
// owner also disables checkers, and Door.setcap.conf.cfg, in which the owner also sets the number of proposals
// a day. Needs the graphs: scripts/tlc-graph.sh Door core/test/<name>.cfg
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import * as D from "../door.ts";
import type { By, DoorConst, DoorState, Party, Phase, Then, Ticket } from "../door.ts";
import { conform, explain, type Action, type Report } from "./conform.ts";
import { graphExists } from "./graph.ts";
import { bool, fnByName, mvName, num, parseValue, setItems, str, type TlaState, type TlaValue } from "./tla.ts";

const root = new URL("../../", import.meta.url);
const NAMES = ["Door.conf", "Door.disable.conf", "Door.setcap.conf"] as const;
type Name = (typeof NAMES)[number];
const graphOf = (name: Name): string => new URL(`.tlc/graph/${name}.dot`, root).pathname;
// No guard reads these, so the code does not keep them.
const GHOSTS = ["bad", "builds", "chain", "stale"];
const VARS = [
  "after", "by", "cap", "door", "failed", "fixes", "healable", "off", "origin", "parent", "passes", "phase", "proposer", "retries",
  "ripe", "streak", "systemic", "used",
];

// The constants, read from each cfg so the two cannot drift. Caps is {Cap}, or the spec's SomeCaps where the cfg says so.
const names = (v: TlaValue | undefined): string[] => setItems(v).map(mvName).sort();
const someCaps = (): number[] => {
  const m = /^SomeCaps == (.+)$/m.exec(readFileSync(new URL("spec/Door.tla", root), "utf8"));
  expect(m, "spec/Door.tla defines SomeCaps").not.toBeNull();
  return setItems(parseValue(m![1]!)).map(num).sort((a, b) => a - b);
};
function constants(name: Name): { K: DoorConst; proposers: string[]; disables: boolean; setsCap: boolean } {
  const text = readFileSync(new URL(`core/test/${name}.cfg`, root), "utf8");
  const cfg = new Map<string, TlaValue>();
  for (const m of text.matchAll(/^ +(\w+) = (.+)$/gm)) cfg.set(m[1]!, parseValue(m[2]!));
  expect(mvName(cfg.get("None"))).toBe(NONE);
  const setsCap = /^ +Caps <- SomeCaps$/m.test(text);
  return {
    K: {
      tickets: names(cfg.get("Tickets")),
      req: names(cfg.get("Req")),
      opt: names(cfg.get("Opt")),
      passes: num(cfg.get("Passes")),
      break: num(cfg.get("KBreak")),
      cap: num(cfg.get("Cap")),
      caps: setsCap ? someCaps() : [num(cfg.get("Cap"))],
    },
    proposers: names(cfg.get("Proposers")),
    disables: bool(cfg.get("Disables")),
    setsCap,
  };
}
const NONE = "None";
const orNull = (v: TlaValue): string | null => (mvName(v) === NONE ? null : mvName(v));

const decode = (v: TlaState): DoorState => {
  expect([...v.keys()].sort()).toEqual(VARS);
  return {
    phase: fnByName(v.get("phase"), (x) => str(x) as Phase),
    origin: fnByName(v.get("origin"), (x) => str(x) as "none" | "owner" | "doctor"),
    parent: fnByName(v.get("parent"), orNull),
    after: fnByName(v.get("after"), (x) => str(x) as "none" | Then),
    healable: fnByName(v.get("healable"), bool),
    fixes: fnByName(v.get("fixes"), names),
    proposer: fnByName(v.get("proposer"), orNull),
    passes: fnByName(v.get("passes"), names),
    failed: fnByName(v.get("failed"), bool),
    ripe: fnByName(v.get("ripe"), bool),
    retries: fnByName(v.get("retries"), num),
    by: fnByName(v.get("by"), (x) => str(x) as By),
    used: num(v.get("used")),
    systemic: bool(v.get("systemic")),
    door: str(v.get("door")) as DoorState["door"],
    streak: num(v.get("streak")),
    off: names(v.get("off")),
    cap: num(v.get("cap")),
  };
};

type ByTicket =
  | "OwnerCreate" | "OwnerApprove" | "OwnerArchive" | "OwnerEdit" | "OwnerHold" | "Merge" | "Ripen" | "Expire"
  | "ApproveFix" | "Drop" | "AfterFix";
const BY_TICKET: readonly ByTicket[] = [
  "OwnerCreate", "OwnerApprove", "OwnerArchive", "OwnerEdit", "OwnerHold", "Merge", "Ripen", "Expire",
  "ApproveFix", "Drop", "AfterFix",
];
type Impl = Pick<typeof D, ByTicket | "Close" | "Reopen" | "Park" | "Systemic" | "CheckPass" | "CheckFail" | "Propose" | "Disable" | "SetCap">;

const table = (impl: Impl, { K, proposers, disables, setsCap }: ReturnType<typeof constants>): Action<DoorState>[] => {
  const who = [...K.req, ...K.opt];
  return [
    ...BY_TICKET.map((a) => ({ name: a, params: [K.tickets], fn: (s: DoorState, t: Ticket) => impl[a](K, s, t) })),
    ...(["Close", "Reopen", "Systemic"] as const).map((a) => ({ name: a, params: [], fn: (s: DoorState) => impl[a](K, s) })),
    { name: "Park", params: [K.tickets, [true, false]], fn: (s: DoorState, t: Ticket, h: boolean) => impl.Park(K, s, t, h) },
    ...(["CheckPass", "CheckFail"] as const).map((a) => ({
      name: a, params: [K.tickets, who], fn: (s: DoorState, c: Ticket, w: Party) => impl[a](K, s, c, w),
    })),
    {
      name: "Propose",
      params: [K.tickets, K.tickets, ["retry", "supersede"], proposers],
      fn: (s: DoorState, p: Ticket, c: Ticket, a: Then, q: Party) => impl.Propose(K, s, p, c, a, q),
    },
    ...(disables ? [{ name: "Disable", params: [who], fn: (s: DoorState, w: Party) => impl.Disable(K, s, w) }] : []),
    ...(setsCap ? [{ name: "SetCap", params: [K.caps], fn: (s: DoorState, n: number) => impl.SetCap(K, s, n) }] : []),
  ];
};

// The state in which c answers its parent's current park, whatever it was made for.
const pinned = (s: DoorState, c: Ticket): DoorState => {
  const p = s.parent[c];
  return p ? { ...s, fixes: { ...s.fixes, [p]: [c] } } : s;
};

// Deliberate mistakes. The check must report each one.
const MUTANTS: { name: string; action: string; impl: Impl; in?: Name }[] = [
  {
    name: "ApproveFix with one required pass",
    action: "ApproveFix",
    impl: { ...D, ApproveFix: (k, s, c) => D.ApproveFix({ ...k, passes: 1 }, s, c) },
  },
  {
    name: "ApproveFix for a park that is over",
    action: "ApproveFix",
    impl: { ...D, ApproveFix: (k, s, c) => { const n = D.ApproveFix(k, pinned(s, c), c); return n && { ...n, fixes: s.fixes }; } },
  },
  {
    name: "AfterFix supersedes on a later park",
    action: "AfterFix",
    impl: { ...D, AfterFix: (k, s, c) => D.AfterFix(k, s.after[c] === "supersede" ? pinned(s, c) : s, c) },
  },
  {
    name: "Merge counts towards the breaker as a park",
    action: "Merge",
    impl: { ...D, Merge: (k, s, t) => { const n = D.Merge(k, s, t), p = D.Park(k, s, t, true); return n && p && { ...n, streak: p.streak, door: p.door }; } },
  },
  {
    name: "Reopen keeps the streak",
    action: "Reopen",
    impl: { ...D, Reopen: (k, s) => { const n = D.Reopen(k, s); return n && { ...n, streak: s.streak }; } },
  },
  {
    name: "ApproveFix counts the pass of a disabled checker",
    action: "ApproveFix",
    impl: { ...D, ApproveFix: (k, s, c) => { const n = D.ApproveFix(k, { ...s, off: [] }, c); return n && { ...n, off: s.off }; } },
    in: "Door.disable.conf",
  },
  {
    name: "CheckPass by a disabled checker",
    action: "CheckPass",
    impl: { ...D, CheckPass: (k, s, c, w) => { const n = D.CheckPass(k, { ...s, off: [] }, c, w); return n && { ...n, off: s.off }; } },
    in: "Door.disable.conf",
  },
  {
    name: "Propose up to the number the door started with",
    action: "Propose",
    impl: { ...D, Propose: (k, s, p, c, a, q) => { const n = D.Propose(k, { ...s, cap: k.cap }, p, c, a, q); return n && { ...n, cap: s.cap }; } },
    in: "Door.setcap.conf",
  },
];

// One walk of each graph checks the real code and that graph's mutants.
const runs = new Map<Name, Promise<Report>>();
function report(name: Name): Promise<Report> {
  const c = constants(name);
  const run = runs.get(name) ?? conform({
    graph: graphOf(name), decode, actions: table(D, c), init: [D.Init(c.K)], ignore: GHOSTS,
    mutants: MUTANTS.filter((x) => (x.in ?? "Door.conf") === name)
      .flatMap((x) => table(x.impl, c).filter((a) => a.name === x.action).map((action) => ({ name: x.name, action }))),
  });
  runs.set(name, run);
  return run;
}

for (const name of NAMES) {
  test(`the graph of ${name} exists`, () => {
    expect(graphExists(graphOf(name)), `missing ${graphOf(name)}: run scripts/tlc-graph.sh Door core/test/${name}.cfg`).toBe(true);
  });

  test(`core/door.ts makes exactly the transitions of TLC's graph of ${name}`, async () => {
    const r = await report(name);
    const mb = Math.round(process.resourceUsage().maxRSS / 1024);
    console.log(`${name}: ${r.states} states, ${r.distinct} without the ghosts, ${r.edges} edges, ${r.ms} ms, peak RSS ${mb} MB, labels ${JSON.stringify(r.labels)}`);
    expect(r.failures.map(explain)).toEqual([]);
    expect(r.states).toBeGreaterThan(0);
    expect(Object.keys(r.labels).sort()).toEqual(table(D, constants(name)).map((a) => a.name).sort()); // every action fires
    expect(r.bounded).toEqual({});
  });
}

for (const x of MUTANTS)
  test(`the check reports a mutant: ${x.name}`, async () => {
    const failures = (await report(x.in ?? "Door.conf")).mutants[x.name] ?? [];
    expect(failures.length).toBeGreaterThan(0);
    console.log(`${x.name}:\n${explain(failures[0]!)}`);
  });
