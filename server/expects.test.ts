// T353: what a ticket expects of main is looked at as its first build of an approval is leased, through the runner's
// door (RunnerApi) of a factory with fake ports (World), main's files in FakeFiles. A ticket main does not fit goes back
// to the owner, with the row and the alarm that say what main lacks.
import { beforeAll, describe, expect, test, vi } from "vitest";
import { WINDOW_MS } from "../core/door.ts";
import { sha } from "../core/test/fixture.ts";
import { STUCK_MS } from "../core/test/load.ts";
import { RUNNER_PROTOCOL, type Expect, type FaultRow, type JobRow, type TicketId } from "../core/types.ts";
import { parseLeaseGrant } from "../runner/replies.ts";
import { EXPECTS_RETRY_MS, asks, missingAt } from "./expects.ts";
import { faultAction } from "./faults.ts";
import { formatFaultBody } from "./github/alerts.ts";
import { owner, type OwnerAuth } from "./owner.ts";
import { LEASE_WAIT_MS, RunnerApi } from "./runner-api.ts";
import { OWNER_TOKEN, ownerAuth } from "./test/access.ts";
import { YES, fixOf } from "./test/door.ts";
import { ENV, World, credential, gate } from "./test/world.ts";

let auth: OwnerAuth;
beforeAll(async () => {
  auth = await ownerAuth(async () => []);
});

const A: Expect = { path: "server/a.ts", text: "const A" };
const B: Expect = { path: "b.ts", text: null };
const M0 = sha("m0"); // main as FakeGitHub first shows it
const M1 = sha("m1");
const FITS = { "server/a.ts": "export const A = 1;\n", "b.ts": "" };
const LACKS = `main lacks "const A" in server/a.ts, the file b.ts`;

type Reply = { status: number; body: any };

// The answer, which must come without the clock or an alarm moving.
async function soon<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error("not answered")), STUCK_MS)));
  try {
    return await Promise.race([p, stuck]);
  } finally {
    clearTimeout(timer);
  }
}

class Line extends World {
  api!: RunnerApi;
  private asked = 0;
  atWait = 0; // the lease requests waiting in `Factory.changed` now
  waits = 0; // how often one has come to its wait

  static async open(runners = 2): Promise<Line> {
    const w = new Line();
    await w.start(runners);
    const changed = w.factory.changed.bind(w.factory);
    w.factory.changed = async (until) => {
      w.atWait += 1;
      w.waits += 1;
      try {
        await changed(until);
      } finally {
        w.atWait -= 1;
      }
    };
    w.api = new RunnerApi(w.factory);
    await w.send("MainObserved", w.github.main, "github");
    w.files.at.set(M0, { ...FITS });
    return w;
  }

  async expecting(expects: readonly Expect[] = [A, B], after: TicketId[] = []): Promise<TicketId> {
    await this.send("TicketCreated", { title: `t${this.state.next.ticket}`, body: "b", expects, ...(after.length > 0 ? { after } : {}) });
    const id = this.state.next.ticket - 1;
    await this.approve(id);
    return id;
  }

  async plain(): Promise<TicketId> {
    const id = await this.create();
    await this.approve(id);
    return id;
  }

  ask(runner: number): Promise<Reply> {
    this.asked = this.clock.now();
    const body = { limited: false, config_hash: this.factory.config_hash, protocol: RUNNER_PROTOCOL };
    return this.api.handle(new Request("http://factory/runner/lease", { method: "POST", headers: { authorization: `Bearer ${credential(runner)}` }, body: JSON.stringify(body) }))
      .then(async (res) => ({ status: res.status, body: res.status === 204 ? null : await res.json() }));
  }

  async leased(runner: number) {
    const r = await soon(this.ask(runner));
    expect(r.status).toBe(200);
    return parseLeaseGrant(r.body, ENV.config);
  }

  // Until a lease request is at its wait, and stays there for a round: the work that is out, and one turn.
  async still(): Promise<void> {
    for (;;) {
      const before = this.waits;
      await this.factory.settled();
      await new Promise((r) => setTimeout(r, 0));
      if (this.atWait > 0 && this.waits === before) return;
    }
  }

  // The request's wait runs out: it is answered 204.
  async refused(reply: Promise<Reply>): Promise<void> {
    await this.still();
    this.clock.t = Math.max(this.clock.t, this.asked + LEASE_WAIT_MS);
    await this.alarm();
    expect((await reply).status).toBe(204);
  }

  async main(at: string): Promise<void> {
    this.github.main = { main_sha: at, ci: "pass" };
    await this.send("MainObserved", this.github.main, "github");
  }

  job(id: TicketId): JobRow {
    return Object.values(this.state.jobs).filter((j) => j.ticket_id === id).at(-1)!;
  }

  stops() {
    return this.events("Stopped").filter((e) => e.actor === "server").map((e) => e.payload);
  }

  read(): string[] {
    return this.files.calls.map((c) => c.sha);
  }

  async waiting(id: TicketId): Promise<{ on: string; detail: string | null }> {
    const res = await owner(this.factory, auth, new Request(`http://factory/tickets/${id}`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } }));
    return ((await res.json()) as any).ticket.waiting;
  }

  // The open `after` alarm of the ticket.
  alarmOf(id: TicketId): FaultRow | undefined {
    return Object.values(this.state.faults).find((f) => f.class === "after" && f.subject === `T${id}` && f.resolved_seq === null);
  }

  async edit(id: TicketId, over: { body?: string; expects?: readonly Expect[] }): Promise<void> {
    const t = this.ticket(id);
    const a = await this.send("TicketEdited", { ticket: id, version: t.version, title: t.title, body: over.body ?? t.body, expects: over.expects ?? t.expects });
    expect(a.rejected).toBeNull();
  }
}

// A ticket stopped by the server: main lacks `server/a.ts` and `b.ts`.
async function stopped(): Promise<{ w: Line; t: TicketId }> {
  const w = await Line.open();
  w.files.at.set(M0, { "server/a.ts": "let B = 2;\n" });
  const t = await w.expecting();
  await w.refused(w.ask(1));
  expect(w.stops()).toEqual([{ ticket: t, missing: [A, B] }]);
  return { w, t };
}

describe("the files main must have", () => {
  test("each file is asked for once; a file alone is enough with no line, and a line must be in it", async () => {
    const calls: string[][] = [];
    const read = async (_: string, paths: readonly string[]) => (calls.push([...paths]), paths.map((p) => (p === "a" ? "x = 1" : p === "b" ? "" : null)));
    const two = { path: "a", text: "= 1" };
    expect(await missingAt(read, M0, [{ path: "a", text: "x" }, two, { path: "b", text: null }])).toEqual([]);
    expect(calls).toEqual([["a", "b"]]);
    expect(await missingAt(read, M0, [{ path: "a", text: "y" }, two, { path: "b", text: "z" }, { path: "c", text: null }]))
      .toEqual([{ path: "a", text: "y" }, { path: "b", text: "z" }, { path: "c", text: null }]);
    await expect(missingAt(async () => [], M0, [two])).rejects.toThrow();
  });

  test("only the first build of an approval is asked, as the doctor's door starts one too", () => {
    const t = { expects: [A] };
    expect(asks({ kind: "build", cause: "approve" }, t)).toEqual([A]);
    for (const cause of ["build-failed", "no-change", "review-changes", "ci-failed", "conflict"] as const) expect(asks({ kind: "build", cause }, t)).toEqual([]);
    expect(asks({ kind: "review", cause: "ci-passed" }, t)).toEqual([]);
  });
});

describe("as a build is leased", () => {
  test("all there: the build is leased on the very commit its files were read at", async () => {
    const w = await Line.open();
    const t = await w.expecting([A, { path: "server/a.ts", text: "= 1;" }, B]);
    const g = await w.leased(1);
    expect(g).toMatchObject({ job: w.ticket(t).job_id, main_sha: M0 });
    expect(w.files.calls).toEqual([{ sha: M0, paths: ["server/a.ts", "b.ts"] }]);
    expect(w.events("LeaseGranted").at(-1)!.payload.main_sha).toBe(M0);
    expect(w.stops()).toEqual([]);
  });

  test("something missing: no lease and no attempt; the server stops the ticket at once, with the row and the alarm", async () => {
    const w = await Line.open();
    w.files.at.set(M0, { "server/a.ts": "let B = 2;\n" });
    const t = await w.expecting();
    const j = w.ticket(t).job_id!;
    const r = w.ask(1);
    await w.still();
    // At once: before any alarm.
    expect(w.events("LeaseGranted")).toEqual([]);
    expect(w.ticket(t)).toMatchObject({ phase: "hold", approved: false, work_used: 0, env_used: 0, job_id: null });
    expect(w.state.jobs[j]).toMatchObject({ state: "parked", park_reason: "cancelled", token: null });
    expect(w.stops()).toEqual([{ ticket: t, missing: [A, B] }]);
    expect(await w.waiting(t)).toEqual({ on: "owner:approve", detail: LACKS });
    const f = w.alarmOf(t)!;
    expect(f.detail).toEqual({ kind: "missing", ticket: t, missing: [A, B] });
    expect(w.alerts.sent.map((s) => s.fault.id)).toEqual([f.id]);
    await w.refused(r);
    expect(w.files.calls).toHaveLength(1);
    expect(w.alarmOf(t)!.id).toBe(f.id); // the sweep keeps it
  });

  test("the words of the alarm", async () => {
    const { w, t } = await stopped();
    const f = w.alarmOf(t)!;
    expect(faultAction(f)).toBe(
      `T${t} was about to be built, and main lacks what it expects: "const A" in server/a.ts, the file b.ts. Nothing was built and no attempt was used. ` +
        `Change T${t} to fit main, or only what it expects if the rest still fits, and approve it.`,
    );
    expect(formatFaultBody(f, "")).toContain(faultAction(f)!);
  });

  test("a new approval ends the row and the alarm, and its build is asked again", async () => {
    const { w, t } = await stopped();
    w.files.at.set(M0, { ...FITS });
    await w.approve(t);
    expect((await w.waiting(t)).detail).not.toBe(LACKS);
    await w.alarm();
    expect(w.alarmOf(t)).toBeUndefined();
    const g = await w.leased(1);
    expect(g.job).toBe(w.ticket(t).job_id);
    expect(w.read()).toEqual([M0, M0]);
    await w.alarm();
    expect(w.alarmOf(t)).toBeUndefined();
  });

  test("an edit of other words keeps both; an edit of the list tells only of what is still expected, then of nothing", async () => {
    const { w, t } = await stopped();
    const first = w.alarmOf(t)!.id;
    await w.edit(t, { body: "other words" });
    await w.alarm();
    expect(await w.waiting(t)).toEqual({ on: "owner:approve", detail: LACKS });
    expect(w.alarmOf(t)!.id).toBe(first);
    await w.edit(t, { expects: [B, { path: "c.ts", text: null }] });
    expect(await w.waiting(t)).toEqual({ on: "owner:approve", detail: "main lacks the file b.ts" });
    await w.alarm();
    await w.alarm();
    const second = w.alarmOf(t)!;
    expect(second.id).not.toBe(first);
    expect(second.detail).toEqual({ kind: "missing", ticket: t, missing: [B] });
    expect(faultAction(second)).toContain("main lacks what it expects: the file b.ts. ");
    await w.edit(t, { expects: [] });
    expect(await w.waiting(t)).toEqual({ on: "owner:approve", detail: "stopped" });
    await w.alarm();
    await w.alarm();
    expect(w.alarmOf(t)).toBeUndefined();
  });

  test("an archived ticket's alarm ends", async () => {
    const { w, t } = await stopped();
    await w.send("TicketArchived", { ticket: t });
    await w.alarm();
    await w.alarm();
    expect(w.alarmOf(t)).toBeUndefined();
  });

  test("a list with a line break, unseen characters and a token is shown on one clean line", async () => {
    const w = await Line.open();
    w.files.at.set(M0, {});
    const token = `sk-ant-${"a1".repeat(12)}`;
    const odd = [{ path: "dir/a\nb.ts", text: "x\u200by\x1b[31m\tz" }, { path: "k\u2028.ts", text: `key ${token}` }];
    const t = await w.expecting(odd);
    await w.refused(w.ask(1));
    expect(w.stops()).toEqual([{ ticket: t, missing: odd }]);
    const clean = `"xy z" in dir/a b.ts, "key [redacted]" in k .ts`;
    expect(await w.waiting(t)).toEqual({ on: "owner:approve", detail: `main lacks ${clean}` });
    const f = w.alarmOf(t)!;
    expect(faultAction(f)).toContain(`main lacks what it expects: ${clean}. `);
    const body = formatFaultBody(f, "");
    expect(body).toContain(clean);
    expect(body).not.toContain(token);
    expect(body).not.toMatch(/[\u200b\u2028\x1b\t]/);
  });

  test("a rework is not asked: it builds on the ticket's own branch", async () => {
    const w = await Line.open();
    const t = await w.expecting();
    const g = await w.leased(1);
    const res = await w.api.handle(new Request("http://factory/runner/report", {
      method: "POST", headers: { authorization: `Bearer ${credential(1)}` },
      body: JSON.stringify({ job: g.job, token: g.token, result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null, leak: false } }),
    }));
    expect(res.status).toBe(200);
    expect(w.job(t)).toMatchObject({ kind: "build", cause: "build-failed", state: "queued" });
    w.files.at.set(M0, {});
    expect((await w.leased(1)).job).toBe(w.job(t).id);
    expect(w.files.calls).toHaveLength(1);
  });
});

describe("the reading runs beside the lease requests", () => {
  test("one that hangs: another ticket is leased, two runners make one reading, and the waiting one is woken at its end", async () => {
    const w = await Line.open();
    const g = gate();
    w.files.gate = g.promise;
    const x = await w.expecting();
    const y = await w.plain();
    expect((await w.leased(1)).job).toBe(w.ticket(y).job_id);
    expect(w.files.calls).toHaveLength(1);
    const alarms = w.alarms.length;
    const r2 = w.ask(2);
    await vi.waitFor(() => expect(w.alarms.length).toBeGreaterThan(alarms)); // it waits
    expect(w.files.calls).toHaveLength(1);
    g.open();
    const r = await soon(r2);
    expect(r).toMatchObject({ status: 200, body: { job: w.ticket(x).job_id, main_sha: M0 } });
    expect(w.files.calls).toHaveLength(1);
  });

  test("one that fails is no missing file: the job stays in line, other jobs go on, and it is read again after a minute", async () => {
    const w = await Line.open();
    w.files.failures = 1;
    const x = await w.expecting();
    const failed = w.clock.now();
    await w.refused(w.ask(1));
    expect(w.files.calls).toHaveLength(1);
    expect(w.stops()).toEqual([]);
    expect(w.ticket(x)).toMatchObject({ phase: "build", work_used: 0, env_used: 0 });
    expect(w.job(x).state).toBe("queued");
    const y = await w.plain();
    expect((await w.leased(1)).job).toBe(w.ticket(y).job_id);
    w.clock.t = failed + EXPECTS_RETRY_MS - 1;
    const r = w.ask(2);
    await w.still();
    expect(w.files.calls).toHaveLength(1);
    w.clock.t = failed + EXPECTS_RETRY_MS;
    await w.alarm();
    expect(await soon(r)).toMatchObject({ status: 200, body: { job: w.ticket(x).job_id } });
    expect(w.read()).toEqual([M0, M0]);
  });

  test("failures in a row wait 1, 2, 4, 8 and then always 8 minutes, none read a moment too early and none a stop", async () => {
    const w = await Line.open();
    w.files.failures = 6;
    const x = await w.expecting();
    let failed = w.clock.now();
    await w.refused(w.ask(1));
    expect(w.files.calls).toHaveLength(1);
    for (const [i, minutes] of [1, 2, 4, 8, 8, 8].entries()) {
      const at = failed + minutes * EXPECTS_RETRY_MS;
      w.clock.t = at - 1;
      const r = w.ask(1);
      await w.still();
      expect(w.files.calls).toHaveLength(i + 1);
      w.clock.t = at;
      await w.alarm();
      if (i === 5) {
        expect(await soon(r)).toMatchObject({ status: 200, body: { job: w.ticket(x).job_id } });
        break;
      }
      await vi.waitFor(() => expect(w.files.calls).toHaveLength(i + 2));
      await w.refused(r);
      expect(w.stops()).toEqual([]);
      expect(w.job(x).state).toBe("queued");
      failed = at;
    }
    expect(w.files.calls).toHaveLength(7);
    expect(w.stops()).toEqual([]);
  });

  test("one that fails for long: `stuck` tells of it as of any build", async () => {
    const w = await Line.open();
    w.files.failures = 1_000;
    const x = await w.expecting();
    await w.refused(w.ask(1));
    w.clock.advance(ENV.config.timers.stuck_s * 1000);
    await w.refused(w.ask(1));
    await w.alarm();
    expect(Object.values(w.state.faults).some((f) => f.class === "stuck" && f.subject === `T${x}` && f.resolved_seq === null)).toBe(true);
    expect(w.stops()).toEqual([]);
  });

  test("main moves while the files are read: no stop on the old main, and the files are read again on the new", async () => {
    const w = await Line.open();
    w.files.at.set(M0, {});
    w.files.at.set(M1, { ...FITS });
    const g1 = gate();
    w.files.gate = g1.promise;
    const x = await w.expecting();
    const r = w.ask(1);
    await vi.waitFor(() => expect(w.files.calls).toHaveLength(1));
    await w.main(M1);
    const g2 = gate();
    w.files.gate = g2.promise;
    g1.open();
    await vi.waitFor(() => expect(w.read()).toEqual([M0, M1])); // the old reading was judged before the new began
    expect(w.stops()).toEqual([]);
    expect(w.ticket(x).phase).toBe("build");
    g2.open();
    expect(await soon(r)).toMatchObject({ status: 200, body: { job: w.ticket(x).job_id, main_sha: M1 } });
    expect(w.events("LeaseGranted").at(-1)!.payload.main_sha).toBe(M1);
  });

  test("main moves after the files are read, while the token is made: main is compared again and read again", async () => {
    const w = await Line.open();
    w.files.at.set(M1, {});
    const mint = gate();
    w.github.gates.mintToken = mint.promise;
    const x = await w.expecting();
    const r = w.ask(1);
    await vi.waitFor(() => expect(w.github.count("mintToken")).toBe(1));
    await w.main(M1);
    delete w.github.gates.mintToken;
    mint.open();
    await w.refused(r);
    expect(w.events("LeaseGranted")).toEqual([]);
    expect(w.read()).toEqual([M0, M1]);
    expect(w.stops()).toEqual([{ ticket: x, missing: [A, B] }]);
  });

  test("the owner's stop and a new approval while the files are read: no stop of a job gone, and the new one is read", async () => {
    const w = await Line.open();
    w.files.at.set(M0, {});
    const g1 = gate();
    w.files.gate = g1.promise;
    const x = await w.expecting();
    const first = w.ticket(x).job_id!;
    const r = w.ask(1);
    await vi.waitFor(() => expect(w.files.calls).toHaveLength(1));
    const g2 = gate();
    w.files.gate = g2.promise;
    await w.send("Stopped", { ticket: x });
    await w.approve(x);
    const second = w.ticket(x).job_id!;
    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(w.files.calls).toHaveLength(2)); // the new job's own reading
    await vi.waitFor(() => expect(w.atWait).toBe(1));
    const waits = w.waits;
    g1.open();
    await vi.waitFor(() => expect(w.waits).toBeGreaterThan(waits)); // the end of the first reading sends the request to look again
    expect(w.stops()).toEqual([]);
    expect(w.ticket(x)).toMatchObject({ phase: "build", job_id: second });
    g2.open();
    await w.refused(r);
    expect(w.stops()).toEqual([{ ticket: x, missing: [A, B] }]);
    expect(w.state.jobs[second]).toMatchObject({ state: "parked", park_reason: "cancelled" });
  });

  test("a ticket that also waits for another is asked only once that one has merged and main shows it", async () => {
    const w = await Line.open();
    const d = await w.create();
    const x = await w.expecting([A, B], [d]);
    await w.refused(w.ask(1));
    expect(w.files.calls).toEqual([]);
    await w.toMerging(d);
    await w.alarm();
    expect(w.ticket(d).phase).toBe("merged");
    w.files.at.set(M1, { ...FITS });
    await w.main(M1);
    const g = await w.leased(1);
    expect(g).toMatchObject({ job: w.ticket(x).job_id, main_sha: M1 });
    expect(w.read()).toEqual([M1]);
  });

  test("a ticket the doctor's door starts again is asked", async () => {
    const w = await Line.open(3);
    await w.send("RunnerRegistered", { name: "doctor", token_hash: "d".repeat(64), can: ["propose"] });
    await w.send("DoorSet", { open: true });
    const x = await w.expecting();
    await w.exhaust(x);
    expect(w.ticket(x).phase).toBe("parked");
    expect((await w.send("FixProposed", { runner: 4, parent: x, park: w.ticket(x).phase_seq, ...fixOf(`Fix T${x}`) }, "runner:4")).rejected).toBeNull();
    const p = w.state.next.proposal - 1;
    for (const runner of [1, 2]) expect((await w.send("FixChecked", { proposal: p, runner, ...YES }, `runner:${runner}`)).rejected).toBeNull();
    w.clock.t = w.state.proposals[p]!.proposed_at + WINDOW_MS;
    await w.alarm();
    const fix = w.state.proposals[p]!.ticket!;
    await w.lease(fix);
    await w.push(fix);
    await w.ciPass(fix);
    await w.lease(fix);
    await w.review(fix);
    await w.send("PrObserved", w.sync(fix), "github");
    await w.alarm();
    expect(w.ticket(fix).phase).toBe("merged");
    expect(w.job(x)).toMatchObject({ kind: "build", cause: "approve", state: "queued" });
    w.files.at.set(M0, {});
    await w.refused(w.ask(1));
    expect(w.files.calls).toHaveLength(1);
    expect(w.stops()).toEqual([{ ticket: x, missing: [A, B] }]);
  });
});
