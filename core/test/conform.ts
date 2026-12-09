// The conformance check: for every state in TLC's graph and every action, the
// set of next states the code computes equals the set of edges with that label.
//
// Three streaming passes, so memory grows with the number of states and edges,
// never with the size of the file. Pass 1 numbers the states, hashes each one's
// decoded form and packs the edges into typed arrays. Pass 2 runs the code on
// every state and compares hashes. Pass 3 runs only on failure, to print the
// states a failure names.
import { createHash } from "node:crypto";
import { readGraph } from "./graph.ts";
import type { TlaState, TlaValue } from "./tla.ts";

export interface Action<S> {
  readonly name: string;
  // The values each parameter ranges over; the check runs every combination.
  readonly params: readonly (readonly unknown[])[];
  readonly fn: (s: S, ...args: never[]) => S | null;
  // For an action a model-only counter guards: its guard over the raw TLC
  // state (all variables, before `ignore`). Where it is false the code is not
  // run, and TLC must have no edge with this label from that state.
  readonly bound?: (vars: TlaState) => boolean;
}

export interface MutantSpec<S> {
  readonly name: string;
  readonly action: Action<S>;
}

export interface ConformSpec<S> {
  readonly graph: string;
  readonly decode: (vars: TlaState) => S;
  readonly actions: readonly Action<S>[];
  readonly init?: readonly S[]; // the code's initial states, compared with TLC's
  readonly ignore?: readonly string[]; // model-only variables, dropped before decode
  readonly stutter?: readonly string[]; // labels such as Done: each edge must be a self-loop, and is not checked further
  readonly only?: string; // check this action alone: the others' edges are dropped, their labels still known
  readonly mutants?: readonly MutantSpec<S>[]; // single-action mutants checked in the same graph pass
  readonly maxFailures?: number;
}

export interface Failure {
  readonly action: string;
  readonly state: string; // TLC's id of the state, or "init"
  readonly at: string; // the decoded state, as canonical JSON
  readonly extra: readonly string[]; // next states the code computes and TLC lacks
  readonly missing: readonly string[]; // next states TLC has and the code lacks
}

export interface Report {
  readonly states: number;
  readonly distinct: number; // distinct decoded states; less than states if the decoder loses information
  readonly edges: number;
  readonly labels: Readonly<Record<string, number>>;
  readonly bounded: Readonly<Record<string, number>>; // per action: states where its bound was false
  readonly failures: readonly Failure[];
  readonly mutants: Readonly<Record<string, readonly Failure[]>>;
  readonly ms: number;
}

// JSON with object keys sorted. Arrays keep their order: a decoder and the code
// must agree on how a set is ordered.
export function canon(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canon).join(",")}]`;
  if (x !== null && typeof x === "object") {
    const keys = Object.keys(x).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon((x as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  if (x === undefined) throw new Error("canon: undefined in a state");
  return JSON.stringify(x);
}

function hash(s: string): string {
  return createHash("sha256").update(s).digest("base64").slice(0, 22); // 132 bits
}

function* combos(params: readonly (readonly unknown[])[]): Generator<unknown[]> {
  if (params.length === 0) {
    yield [];
    return;
  }
  const [first, ...rest] = params;
  for (const v of first!) for (const tail of combos(rest)) yield [v, ...tail];
}

class Growable {
  a = new Int32Array(1 << 16);
  n = 0;
  push(v: number): void {
    if (this.n === this.a.length) {
      const b = new Int32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
}

export async function conform<S>(spec: ConformSpec<S>): Promise<Report> {
  const t0 = Date.now();
  const ignore = new Set(spec.ignore ?? []);
  const stutter = new Set(spec.stutter ?? []);
  const actionIx = new Map(spec.actions.map((a, i) => [a.name, i]));
  if (spec.only !== undefined && !actionIx.has(spec.only)) throw new Error(`only: ${spec.only} names no action`);
  const checked = spec.actions.filter((a) => spec.only === undefined || a.name === spec.only);
  const checkedIx = new Map(checked.map((a, i) => [a.name, i]));
  const maxFailures = spec.maxFailures ?? 20;
  const failures: Failure[] = [];
  const decode = (vars: TlaState): S => {
    const kept = new Map<string, TlaValue>();
    for (const [k, v] of vars) if (!ignore.has(k)) kept.set(k, v);
    return spec.decode(kept);
  };

  // Pass 1: number every state on first sight, hash it, and pack the edges.
  // Keyed by BigInt: a regex capture is a slice of its line, and as a key it
  // would keep every line of the file alive.
  const ids = new Map<bigint, number>();
  const idOf: bigint[] = [];
  const hashes: (string | undefined)[] = [];
  const num = (text: string): number => {
    const id = BigInt(text);
    let i = ids.get(id);
    if (i === undefined) {
      i = idOf.length;
      ids.set(id, i);
      idOf.push(id);
      hashes.push(undefined);
    }
    return i;
  };
  const src = new Growable(), dst = new Growable(), act = new Growable();
  const labels: Record<string, number> = {};
  const inits: string[] = [];
  for await (const item of readGraph(spec.graph)) {
    if (item.kind === "state") {
      const i = num(item.id);
      if (hashes[i] !== undefined) throw new Error(`state ${item.id} appears twice in ${spec.graph}`);
      hashes[i] = hash(canon(decode(item.vars)));
      if (item.initial) inits.push(hashes[i]!);
    } else {
      labels[item.action] = (labels[item.action] ?? 0) + 1;
      if (stutter.has(item.action) && item.from !== item.to)
        throw new Error(`${spec.graph}: a ${item.action} edge that is not a self-loop: ${item.from} -> ${item.to}`);
      if (stutter.has(item.action)) continue;
      const a = checkedIx.get(item.action);
      if (a === undefined) continue; // no such action (reported below, once per label), or one `only` leaves out
      src.push(num(item.from));
      dst.push(num(item.to));
      act.push(a);
    }
  }
  for (let i = 0; i < idOf.length; i++)
    if (hashes[i] === undefined) throw new Error(`an edge names state ${idOf[i]}, which ${spec.graph} never defines`);
  for (const [label, n] of Object.entries(labels))
    if (!stutter.has(label) && !actionIx.has(label))
      failures.push({ action: label, state: "graph", at: "", extra: [], missing: [`${n} edges labelled ${label}, which names no action`] });

  // Group the edges by source state (a counting sort).
  const start = new Int32Array(idOf.length + 1);
  for (let e = 0; e < src.n; e++) start[src.a[e]! + 1]!++;
  for (let i = 0; i < idOf.length; i++) start[i + 1]! += start[i]!;
  const fill = start.slice(0, idOf.length);
  const outDst = new Int32Array(src.n), outAct = new Int32Array(src.n);
  for (let e = 0; e < src.n; e++) {
    const k = fill[src.a[e]!]!++;
    outDst[k] = dst.a[e]!;
    outAct[k] = act.a[e]!;
  }

  const mutants = (spec.mutants ?? []).map((m) => {
    const ai = checkedIx.get(m.action.name);
    if (ai === undefined) throw new Error(`mutant ${m.name}: ${m.action.name} is not a checked action`);
    return {
      name: m.name,
      action: m.action,
      ai,
      failures: [] as Failure[],
      pending: [] as { f: Failure; extra: string[]; missing: string[] }[],
    };
  });

  // The initial states.
  const need = new Map<string, string>(); // hash -> canonical JSON, filled by pass 3
  const pending: { f: Failure; extra: string[]; missing: string[] }[] = [];
  const recordInto = (
    destFailures: Failure[],
    destPending: { f: Failure; extra: string[]; missing: string[] }[],
    resolveMissing: boolean,
    action: string,
    state: string,
    at: () => string,
    code: Map<string, string>,
    tlc: Set<string>,
  ): void => {
    const extra = [...code].filter(([h]) => !tlc.has(h)).map(([, json]) => json);
    const missing = [...tlc].filter((h) => !code.has(h));
    if (extra.length === 0 && missing.length === 0) return;
    if (destFailures.length + destPending.length >= maxFailures) return;
    if (resolveMissing) for (const h of missing) need.set(h, "");
    destPending.push({ f: { action, state, at: at(), extra, missing: [] }, extra, missing });
  };
  if (spec.init !== undefined) {
    const code = new Map(spec.init.map((s) => [hash(canon(s)), canon(s)] as const));
    recordInto(failures, pending, true, "Init", "init", () => "", code, new Set(inits));
  }

  // Pass 2: evaluate real actions and co-located mutants through the exact same loop
  // so any defect in the evaluation path is tested by the mutants too.
  interface EvalEntry {
    readonly action: Action<S>;
    readonly ai: number;
    readonly countBound: boolean;
    readonly resolveMissing: boolean;
    readonly failures: Failure[];
    readonly pending: { f: Failure; extra: string[]; missing: string[] }[];
  }
  const entries: EvalEntry[] = [
    ...checked.map((action, ai) => ({
      action,
      ai,
      countBound: true,
      resolveMissing: true,
      failures,
      pending,
    })),
    ...mutants.map((m) => ({
      action: m.action,
      ai: m.ai,
      countBound: false,
      resolveMissing: false,
      failures: m.failures,
      pending: m.pending,
    })),
  ];

  let states = 0;
  const bounded: Record<string, number> = Object.fromEntries(checked.filter((a) => a.bound).map((a) => [a.name, 0]));
  for await (const item of readGraph(spec.graph)) {
    if (item.kind !== "state") continue;
    states++;
    const i = ids.get(BigInt(item.id))!;
    const s = decode(item.vars);
    const tlc = checked.map(() => new Set<string>());
    for (let k = start[i]!; k < start[i + 1]!; k++) tlc[outAct[k]!]!.add(hashes[outDst[k]!]!);
    entries.forEach((e) => {
      if (!e.countBound && e.failures.length + e.pending.length >= maxFailures) return;
      const a = e.action;
      const code = new Map<string, string>();
      if (a.bound !== undefined && !a.bound(item.vars)) {
        if (e.countBound) bounded[a.name]!++;
      } else {
        for (const args of combos(a.params)) {
          const next = a.fn(s, ...(args as never[]));
          if (next !== null) {
            const json = canon(next);
            code.set(hash(json), json);
          }
        }
      }
      recordInto(e.failures, e.pending, e.resolveMissing, a.name, item.id, () => canon(s), code, tlc[e.ai]!);
    });
  }

  // Pass 3, only on real-action failure: find the states TLC has and the code lacks.
  if (need.size > 0)
    for await (const item of readGraph(spec.graph)) {
      if (item.kind !== "state") continue;
      const h = hashes[ids.get(BigInt(item.id))!]!;
      if (need.get(h) === "") need.set(h, `${canon(decode(item.vars))} (TLC state ${item.id})`);
    }
  for (const p of pending) failures.push({ ...p.f, missing: p.missing.map((h) => need.get(h) ?? h) });
  const mutantReports: Record<string, readonly Failure[]> = {};
  for (const m of mutants) {
    for (const p of m.pending) m.failures.push({ ...p.f, missing: p.missing.map((h) => need.get(h) ?? h) });
    mutantReports[m.name] = m.failures;
  }

  const distinct = new Set(hashes).size;
  return { states, distinct, edges: src.n, labels, bounded, failures, mutants: mutantReports, ms: Date.now() - t0 };
}

export function explain(f: Failure): string {
  return [
    `${f.action} differs at state ${f.state}${f.at ? `: ${f.at}` : ""}`,
    ...f.extra.map((x) => `  the code also reaches ${x}`),
    ...f.missing.map((x) => `  TLC also reaches ${x}`),
  ].join("\n");
}
