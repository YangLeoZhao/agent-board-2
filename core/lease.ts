// spec/Lease.tla, action for action. Each action is a pure function from a
// state and its arguments to the next state, or null when its guard is false.
// Guards and effects come in the spec's order. The state is the spec's
// variables: the server side, the runners, the network, GitHub's main and the
// ghosts `stale` and `old`. The code is the spec with FetchMain = TRUE.
import { at, except, type Fn } from "./fn.ts";

export type Job = string; // a member of Jobs
export type Runner = string; // a member of Runners
export type JobSt = "queued" | "leased" | "succeeded" | "parked";
export type Out = "ok" | "fail" | "leak";
export const OUTS: readonly Out[] = ["ok", "fail", "leak"];

export interface Msg {
  readonly job: Job;
  readonly tok: number;
  readonly out: Out;
}

export interface LeaseConst {
  readonly jobs: readonly Job[];
  readonly runners: readonly Runner[];
  readonly maxGen: number; // MaxGen: leases per job before it parks
  readonly fenced: boolean; // Fenced: the server checks the report's token
  readonly picky: readonly Job[]; // Picky: the jobs only some runners may take (#337)
  readonly picker: readonly Runner[]; // Picker: the runners that may take them
  readonly maxMain: number; // MaxMain: versions of main, a bound on the environment
}

// Can == {<<r, j>> \in Runners \X Jobs: j \in Picky => r \in Picker}
export function Can(k: LeaseConst, r: Runner, j: Job): boolean {
  return !k.picky.includes(j) || k.picker.includes(r);
}

export interface LeaseState {
  readonly st: Fn<Job, JobSt>;
  readonly gen: Fn<Job, number>; // leases issued for the job
  readonly tok: Fn<Job, number>; // the live lease's token, 0 when not leased
  readonly holder: Fn<Job, Runner | null>; // null is NoRunner
  readonly next: number; // the next token
  readonly rjob: Fn<Runner, Job | null>; // null is NoJob
  readonly rtok: Fn<Runner, number>;
  readonly paused: Fn<Runner, boolean>; // runner leaked the token or tripped the tripwire, and awaits Ack
  readonly net: readonly Msg[]; // a set, kept sorted by msgOrder
  readonly stale: boolean; // ghost: a report from a dead lease was accepted
  readonly main: number; // the version of main on GitHub
  readonly low: Fn<Runner, number>; // main when the runner's lease was granted; 0 once it has its base, or is idle
  readonly old: boolean; // ghost: a job started from a main older than the one at its grant
}

export function msgOrder(a: Msg, b: Msg): number {
  return a.job < b.job ? -1 : a.job > b.job ? 1 : a.tok - b.tok || (a.out < b.out ? -1 : a.out > b.out ? 1 : 0);
}

function sameMsg(a: Msg, b: Msg): boolean {
  return msgOrder(a, b) === 0;
}

// Msgs == [job: Jobs, tok: 1..MaxTok, out: Outs]
export function msgs(k: LeaseConst): Msg[] {
  const out: Msg[] = [];
  const maxTok = k.jobs.length * k.maxGen;
  for (const job of k.jobs) for (let tok = 1; tok <= maxTok; tok++) for (const o of OUTS) out.push({ job, tok, out: o });
  return out;
}

const all = <V>(keys: readonly string[], v: V): Fn<string, V> => Object.fromEntries(keys.map((x) => [x, v]));

export function Init(k: LeaseConst): LeaseState {
  return {
    st: all(k.jobs, "queued"),
    gen: all(k.jobs, 0),
    tok: all(k.jobs, 0),
    holder: all(k.jobs, null),
    next: 1,
    rjob: all(k.runners, null),
    rtok: all(k.runners, 0),
    paused: all(k.runners, false),
    net: [],
    stale: false,
    main: 1,
    low: all(k.runners, 0),
    old: false,
  };
}

export function Lease(k: LeaseConst, s: LeaseState, r: Runner, j: Job): LeaseState | null {
  if (!(Can(k, r, j) && at(s.rjob, r) === null && !at(s.paused, r) && at(s.st, j) === "queued")) return null;
  return {
    ...s, // UNCHANGED <<paused, net, stale, main, old>>
    st: except(s.st, j, "leased"),
    gen: except(s.gen, j, at(s.gen, j) + 1),
    tok: except(s.tok, j, s.next),
    holder: except(s.holder, j, r),
    rjob: except(s.rjob, r, j),
    rtok: except(s.rtok, r, s.next),
    next: s.next + 1,
    low: except(s.low, r, s.main),
  };
}

function Forget(s: LeaseState, r: Runner): Pick<LeaseState, "rjob" | "rtok" | "low"> {
  return { rjob: except(s.rjob, r, null), rtok: except(s.rtok, r, 0), low: except(s.low, r, 0) };
}

// Anyone merges into main, the factory included.
export function MainMoves(k: LeaseConst, s: LeaseState): LeaseState | null {
  if (!(s.main < k.maxMain)) return null;
  return { ...s, main: s.main + 1 };
}

// The runner takes the main its job starts from: the one GitHub has now.
export function Fetch(_k: LeaseConst, s: LeaseState, r: Runner): LeaseState | null {
  if (!(at(s.low, r) !== 0)) return null;
  return { ...s, old: s.old || s.main < at(s.low, r), low: except(s.low, r, 0) };
}

// The runner reports its outcome and goes idle. Without a base it can only fail.
export function Finish(_k: LeaseConst, s: LeaseState, r: Runner, o: Out): LeaseState | null {
  const j = at(s.rjob, r);
  if (!(j !== null && (at(s.low, r) === 0 || o === "fail"))) return null;
  const m: Msg = { job: j, tok: at(s.rtok, r), out: o };
  return {
    ...s, // UNCHANGED <<st, gen, tok, holder, next, stale, main, old>>
    net: s.net.some((x) => sameMsg(x, m)) ? s.net : [...s.net, m].sort(msgOrder),
    ...Forget(s, r),
  };
}

// The runner dies without a report.
export function Crash(_k: LeaseConst, s: LeaseState, r: Runner): LeaseState | null {
  if (!(at(s.rjob, r) !== null)) return null;
  return { ...s, ...Forget(s, r) }; // UNCHANGED <<st, gen, tok, holder, next, net, stale, main, old>>
}

// A heartbeat answer tells the runner its lease is gone, and it stops.
export function LeaseLost(_k: LeaseConst, s: LeaseState, r: Runner): LeaseState | null {
  const j = at(s.rjob, r);
  if (!(j !== null && at(s.tok, j) !== at(s.rtok, r))) return null;
  return { ...s, ...Forget(s, r) }; // UNCHANGED <<st, gen, tok, holder, next, net, stale, main, old>>
}

function Retry(k: LeaseConst, s: LeaseState, j: Job): Pick<LeaseState, "st"> {
  return { st: except(s.st, j, at(s.gen, j) < k.maxGen ? "queued" : "parked") };
}

function Release(s: LeaseState, j: Job): Pick<LeaseState, "tok" | "holder"> {
  return { tok: except(s.tok, j, 0), holder: except(s.holder, j, null) };
}

// The server times a lease out, at any moment.
export function Expire(k: LeaseConst, s: LeaseState, j: Job): LeaseState | null {
  if (!(at(s.st, j) === "leased")) return null;
  return { ...s, ...Retry(k, s, j), ...Release(s, j) }; // UNCHANGED <<gen, next, rjob, rtok, net, stale, mains>>
}

// The ticket no longer wants this job.
export function Cancel(_k: LeaseConst, s: LeaseState, j: Job): LeaseState | null {
  const st = at(s.st, j);
  if (!(st === "queued" || st === "leased")) return null;
  return { ...s, st: except(s.st, j, "parked"), ...Release(s, j) }; // UNCHANGED <<gen, next, rjob, rtok, net, stale, mains>>
}

export function Accepts(k: LeaseConst, s: LeaseState, m: Msg): boolean {
  return at(s.st, m.job) === "leased" && (!k.fenced || at(s.tok, m.job) === m.tok);
}

export function Deliver(k: LeaseConst, s: LeaseState, m: Msg): LeaseState | null {
  if (!(s.net.some((x) => sameMsg(x, m)) && Accepts(k, s, m))) return null;
  const holder = at(s.holder, m.job);
  return {
    ...s, // UNCHANGED <<gen, next, rjob, rtok, net, mains>>
    stale: s.stale || at(s.tok, m.job) !== m.tok,
    ...(m.out === "fail" ? Retry(k, s, m.job) : { st: except(s.st, m.job, "succeeded") }),
    paused: m.out === "leak" && holder !== null ? except(s.paused, holder, true) : s.paused,
    ...Release(s, m.job),
  };
}

// The tripwire (#259): two tickets in a row ran out of build attempts, so the server pauses the runner.
export function Trip(_k: LeaseConst, s: LeaseState, r: Runner): LeaseState | null {
  if (at(s.paused, r)) return null;
  return { ...s, paused: except(s.paused, r, true) }; // UNCHANGED <<st, gen, tok, holder, next, rjob, rtok, net, stale, mains>>
}

// The owner acknowledged the runner's fault (for a leak, after rotating its token).
export function Ack(_k: LeaseConst, s: LeaseState, r: Runner): LeaseState | null {
  if (!at(s.paused, r)) return null;
  return { ...s, paused: except(s.paused, r, false) }; // UNCHANGED <<st, gen, tok, holder, next, rjob, rtok, net, stale, mains>>
}
