// T375: a lease request passes over the builds that wait for other tickets before it tries them, and reads the tickets
// once for the whole request: what it costs does not grow with the builds that wait. Through the runner's door, on a
// database that counts its statements and the rows they give.
import { expect, test, vi } from "vitest";
import { sha } from "../core/test/fixture.ts";
import { RUNNER_PROTOCOL, type TicketId } from "../core/types.ts";
import { parseLeaseGrant } from "../runner/replies.ts";
import { LEASE_WAIT_MS, RunnerApi } from "./runner-api.ts";
import type { Sql, SqlRow, SqlValue } from "./sql.ts";
import { memory } from "./test/harness.ts";
import { ENV, World, credential } from "./test/world.ts";

// A database that counts the statements it is given and the rows they give.
class Counter implements Sql {
  readonly db = memory();
  statements = 0;
  rows = 0;
  exec(query: string, params: readonly SqlValue[] = []): SqlRow[] {
    this.statements++;
    const out = this.db.exec(query, params);
    this.rows += out.length;
    return out;
  }
  *iterate(query: string, params: readonly SqlValue[] = []): Iterable<SqlRow> {
    this.statements++;
    for (const r of this.db.iterate(query, params)) {
      this.rows++;
      yield r;
    }
  }
  transaction<R>(fn: () => R): R {
    return this.db.transaction(fn);
  }
  reset(): void {
    this.statements = 0;
    this.rows = 0;
  }
}

interface Door {
  w: World;
  c: Counter;
  api: RunnerApi;
}

async function door(): Promise<Door> {
  const c = new Counter();
  const w = await new World(c).start(1);
  await w.send("MainObserved", w.github.main, "github");
  return { w, c, api: new RunnerApi(w.factory) };
}

const ask = (d: Door): Promise<Response> => d.api.handle(new Request("http://factory/runner/lease", {
  method: "POST",
  headers: { authorization: `Bearer ${credential(1)}` },
  body: JSON.stringify({ limited: false, config_hash: d.w.factory.config_hash, protocol: RUNNER_PROTOCOL }),
}));

async function filed(w: World, after: readonly TicketId[]): Promise<TicketId> {
  expect((await w.send("TicketCreated", { title: `t${w.state.next.ticket}`, body: "b", after })).rejected).toBeNull();
  return w.state.next.ticket - 1;
}

// T1, not approved, and `n` approved builds, each after T1 and the one before it: each waits.
async function waitingOn(n: number): Promise<Door & { t1: TicketId }> {
  const d = await door();
  const t1 = await d.w.create();
  let before = t1;
  for (let i = 0; i < n; i++) {
    before = await filed(d.w, before === t1 ? [t1] : [t1, before]);
    expect((await d.w.approve(before)).rejected).toBeNull();
  }
  expect(Object.values(d.w.state.jobs).filter((j) => j.state === "queued")).toHaveLength(n);
  return { ...d, t1 };
}

// A request that finds nothing: what it costs until it waits, then its 204 at the end of the wait.
async function findsNothing(d: Door): Promise<{ statements: number; rows: number }> {
  const alarms = d.w.alarms.length;
  const until = d.w.clock.now() + LEASE_WAIT_MS;
  d.c.reset();
  const reply = ask(d);
  await vi.waitFor(() => expect(d.w.alarms.length).toBeGreaterThan(alarms));
  const cost = { statements: d.c.statements, rows: d.c.rows };
  d.w.clock.t = until;
  await d.w.alarm();
  expect((await reply).status).toBe(204);
  return cost;
}

// A request that finds work at once: what it costs, and the ticket of the job it was given.
async function leases(d: Door): Promise<{ statements: number; ticket: TicketId }> {
  d.c.reset();
  const res = await ask(d);
  const statements = d.c.statements;
  expect(res.status).toBe(200);
  const g = parseLeaseGrant(await res.json(), ENV.config);
  return { statements, ticket: d.w.state.jobs[g!.job]!.ticket_id };
}

test("a request that finds nothing costs as many statements with 100 builds that wait as with 2, and reads few rows", async () => {
  const two = await findsNothing(await waitingOn(2));
  const hundred = await findsNothing(await waitingOn(100));
  expect(hundred.statements).toBe(two.statements);
  expect(hundred.statements).toBeLessThan(40);
  expect(hundred.rows).toBeLessThan(1_000);
});

test("a ready ticket approved after 100 that wait is leased, with as many statements as after 2", async () => {
  const cost = async (n: number) => {
    const d = await waitingOn(n);
    const ready = await d.w.create();
    await d.w.approve(ready);
    const got = await leases(d);
    expect(got.ticket).toBe(ready);
    return got.statements;
  };
  expect(await cost(100)).toBe(await cost(2));
});

test("a request that waits is given the second ticket as soon as main shows the merge of the first", async () => {
  const d = await door();
  const t1 = await d.w.create();
  const t2 = await filed(d.w, [t1]);
  await d.w.approve(t2);
  await d.w.toMerging(t1);
  await d.w.alarm();
  expect(d.w.ticket(t1).phase).toBe("merged");
  expect(d.w.state.factory.main_sha).toBe(d.w.ticket(t1).merged_over); // main not read since the merge: T2 still waits
  const alarms = d.w.alarms.length;
  const reply = ask(d);
  await vi.waitFor(() => expect(d.w.alarms.length).toBeGreaterThan(alarms));
  await d.w.send("MainObserved", { main_sha: sha("m1"), ci: "pass" }, "github");
  const res = await reply;
  expect(res.status).toBe(200);
  const g = parseLeaseGrant(await res.json(), ENV.config);
  expect(g!.job).toBe(d.w.ticket(t2).job_id);
  expect(d.w.state.jobs[g!.job]).toMatchObject({ kind: "build", ticket_id: t2, state: "leased" });
});
