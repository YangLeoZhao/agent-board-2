// npm run sim -- --seeds N [--from S] [--jobs J]   seeds S to S+N-1 (S is 1), on J threads (one per CPU)
// npm run sim -- --seed S                          one seed, with its last steps if it fails
// --first stops at the first failure found.
//
// A failure prints its seed, the step and the virtual time it failed at; running
// that seed again reproduces it. With --seeds, every Ticket action must fire.
import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { TICKET_ACTIONS, simulate, type Outcome } from "./world.ts";

type Result = Omit<Outcome, "actions"> & { readonly actions: [string, number][] };

async function runSeeds(seeds: readonly number[], each: (r: Result) => void): Promise<void> {
  for (const seed of seeds) {
    const o = await simulate(seed);
    each({ ...o, actions: [...o.actions] });
  }
}

function arg(name: string): number | null {
  const i = process.argv.indexOf(name);
  if (i < 0) return null;
  const v = Number(process.argv[i + 1]);
  if (!Number.isInteger(v) || v < 1) throw new Error(`${name} takes a positive integer`);
  return v;
}

function report(o: Result, trail: boolean): void {
  const f = o.failure!;
  console.log(`seed ${o.seed} failed at step ${f.step} (${Math.round(f.at / 1000)}s virtual):`);
  for (const m of f.messages) console.log(`  ${m}`);
  if (trail) for (const t of f.trail) console.log(`    ${t}`);
  console.log(`  rerun: npm run sim -- --seed ${o.seed}`);
}

async function main(): Promise<number> {
  const one = arg("--seed");
  const from = one ?? arg("--from") ?? 1;
  const n = one === null ? (arg("--seeds") ?? 100) : 1;
  const jobs = Math.min(n, arg("--jobs") ?? availableParallelism());
  const first = process.argv.includes("--first");
  const results: Result[] = [];
  const seeds = Array.from({ length: n }, (_, i) => from + i);
  if (jobs === 1) {
    for (const seed of seeds) {
      await runSeeds([seed], (r) => results.push(r));
      if (first && results.at(-1)!.failure !== null) break;
    }
  } else {
    const workers: Worker[] = [];
    let stopped = false;
    await Promise.all(Array.from({ length: jobs }, (_, k) => new Promise<void>((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), { workerData: seeds.filter((_, i) => i % jobs === k) });
      workers.push(w);
      w.on("message", (r: Result) => {
        if (stopped) return;
        results.push(r);
        if (first && r.failure !== null) {
          stopped = true;
          for (const x of workers) void x.terminate();
        }
      });
      w.on("error", reject);
      w.on("exit", (code) => (code === 0 || stopped ? resolve() : reject(new Error(`a simulation thread exited with ${code}`))));
    })));
  }
  results.sort((a, b) => a.seed - b.seed);
  const counts = new Map<string, number>(TICKET_ACTIONS.map((a) => [a, 0]));
  const restarts = { all: 0, pending: 0, running: 0 };
  let steps = 0;
  for (const r of results) {
    steps += r.steps;
    for (const [a, c] of r.actions) counts.set(a, counts.get(a)! + c);
    for (const k of ["all", "pending", "running"] as const) restarts[k] += r.restarts[k];
    if (r.failure !== null) report(r, one !== null);
  }
  const failed = results.filter((r) => r.failure !== null).length;
  console.log(`${results.length} seeds from ${from}: ${results.length - failed} passed, ${failed} failed, ${steps} steps`);
  console.log(`restarts: ${restarts.all}, with an effect pending ${restarts.pending}, with one running ${restarts.running}`);
  console.log(`Ticket actions (${TICKET_ACTIONS.length}), times fired:`);
  for (const [a, c] of [...counts].sort((x, y) => x[1] - y[1])) console.log(`  ${a.padEnd(14)} ${c}`);
  const zero = [...counts].filter(([, c]) => c === 0).map(([a]) => a);
  const whole = one === null && !first;
  if (whole && zero.length > 0) console.log(`never fired: ${zero.join(", ")}`);
  return failed > 0 || (whole && zero.length > 0) ? 1 : 0;
}

if (isMainThread) process.exit(await main());
else await runSeeds(workerData as number[], (r) => parentPort!.postMessage(r));
