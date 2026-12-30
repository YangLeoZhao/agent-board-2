import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { hold, STUCK_MS, waits } from "../core/test/load.ts";
import type { Config } from "../core/types.ts";
import { DevinApi, type DevinJobDeps, Quota, runDevinJob } from "./devin.ts";
import { LEAK_NOTE } from "./account.ts";
import { LeaseLost } from "./job.ts";
import { FakeDevin, KEY, ORG, type Step } from "./test/fake-devin.ts";
import { BRANCH } from "./test/helpers.ts";
import { world } from "./test/world.ts";

const TIMES = { startMs: 60_000, endMs: 10_000, teardownMs: 5_000 };
const NOTE = "Added src/b.ts.";
const WORKING: Step[] = [{ detail: "working" }];
const FINISHED: Step[] = [{ detail: "finished", push: { "src/b.ts": "new\n" }, output: { outcome: "pushed", note: NOTE } }];
const KEYED = (): Step[] => [{ detail: "finished", push: { "src/b.ts": `const k = "${KEY}";\n` }, output: { outcome: "pushed", note: NOTE } }];

const never = () => new Promise<never>(() => {});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function stand(plan: Step[], wall_s: number, over: Partial<DevinJobDeps> = {}) {
  const w = await world();
  const fake = new FakeDevin(w);
  await fake.serve();
  fake.plan = plan;
  const devin = new DevinApi(fake.url, ORG, KEY);
  const unended: true[] = [];
  const grant = w.grant("build", {}, { wall_s });
  const config = JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")) as Config;
  const d: DevinJobDeps = {
    grant, config, devin, apiKey: KEY, maxAcu: 7, mode: "fusion", modeHard: "ultra", name: "devin",
    workDir: join(w.work, "job"), gitUrl: `${w.gitHttp.url}/${grant.inputs.repo}.git`,
    githubToken: () => w.githubToken, githubTokens: () => [w.githubToken],
    pulls: { findOrOpen: () => Promise.resolve(57) }, quota: new Quota(), signal: new AbortController().signal,
    log: (line) => void w.log.push(line), unended: () => void unended.push(true), pollMs: 20, ...TIMES, ...over,
  };
  return { w, fake, devin, d, unended };
}

// A proxy in front of the git server: while `slow` is set, each request waits that long first.
async function slowGit(target: string) {
  const at = { slow: 0 };
  const server = createServer((req, res) => {
    const pass = () => req.pipe(request(`${target}${req.url ?? ""}`, { method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    }));
    if (at.slow > 0) setTimeout(pass, at.slow);
    else pass();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return { at, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function timedJob(d: DevinJobDeps) {
  const t0 = performance.now();
  const r = await runDevinJob(d);
  return { r, ms: performance.now() - t0 };
}

describe("the Devin job's own limit", () => {
  test("a session read that never answers reports a model failure in time", async () => {
    const { devin, d } = await stand(WORKING, 1);
    devin.get = never;
    const asked = waits();
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(asked).toContain(16_000); // wall_s + endMs + teardownMs
    expect(r).toMatchObject({ failed_step: "model", note: "model: step error (JOB_TIME_OVER)" });
  });

  test("a session read that answers after the job's limit still lets the session end", async () => {
    const { fake, devin, d } = await stand(WORKING, 1, { teardownMs: 20_000 });
    const get = devin.get.bind(devin);
    devin.get = async (id) => {
      await wait(11_500);
      return get(id);
    };
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(r).toMatchObject({ failed_step: "model", note: "model: step error (JOB_TIME_OVER)" });
    expect(fake.deleted).toEqual(["devin-1"]);
  });

  test("a pull request call that never answers reports a push failure with Devin's note", async () => {
    const { w, d } = await stand(FINISHED, 1, { pulls: { findOrOpen: never } });
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(w.head(BRANCH)).not.toBeNull();
    expect(r).toMatchObject({ pushed: null, failed_step: "push", note: `push: step error (JOB_TIME_OVER)\n\n${NOTE}` });
  });

  test("a session's end that never answers: nothing handed in, the account's failure, in time", async () => {
    const { w, devin, d } = await stand(FINISHED, 1);
    devin.end = never;
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(w.head(BRANCH)).toBeNull();
    expect(r).toMatchObject({ pushed: null, failed_step: "account", note: `account: step error (JOB_TIME_OVER)\n\n${NOTE}` });
  });

  test("a session ended only after the job's limit: nothing handed in, the environment's failure", async () => {
    const { w, fake, devin, d } = await stand(FINISHED, 1, { teardownMs: 20_000 });
    const limit = d.grant.inputs.limits.wall_s * 1000 + d.endMs!;
    const end = devin.end.bind(devin);
    let t0 = 0;
    devin.end = async (id) => {
      await wait(t0 + limit + 300 - performance.now());
      return end(id);
    };
    t0 = performance.now();
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(w.head(BRANCH)).toBeNull();
    expect(r).toMatchObject({ pushed: null, failed_step: "clone", note: `clone: step error (JOB_TIME_OVER)\n\n${NOTE}` });
    expect(fake.deleted).toEqual(["devin-1"]);
  });

  test("a pull request answered after the limit, inside the teardown, is reported", async () => {
    const { w, d } = await stand(FINISHED, 1, { teardownMs: 20_000, pulls: { findOrOpen: () => wait(11_500).then(() => 57) } });
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(r).toMatchObject({ pushed: w.head(BRANCH), pr_number: 57, failed_step: null });
  });

  test("a lease lost during the pull request call gives no result", async () => {
    const lost = new AbortController();
    const findOrOpen = () => {
      lost.abort();
      return Promise.resolve(57);
    };
    const { fake, d } = await stand(FINISHED, 1, { signal: lost.signal, pulls: { findOrOpen } });
    await expect(runDevinJob(d)).rejects.toBeInstanceOf(LeaseLost);
    expect(fake.deleted).toEqual(["devin-1"]);
  });

  test("a lease lost during the session's end gives no result and hands nothing in", async () => {
    const lost = new AbortController();
    const { w, fake, devin, d } = await stand(FINISHED, 1, { signal: lost.signal });
    const end = devin.end.bind(devin);
    devin.end = (id) => {
      lost.abort();
      return end(id);
    };
    await expect(runDevinJob(d)).rejects.toBeInstanceOf(LeaseLost);
    expect(w.head(BRANCH)).toBeNull();
    expect(fake.deleted).toEqual(["devin-1"]);
  });

  // The clock is put forward by hand: 20 s in the setup, 1 s at each read of the session. Of a wall_s of 60, 40 s are
  // left for the session: at most 41 reads, where the whole wall_s would give 60.
  test("what a slow setup takes beyond startMs comes off the session", async () => {
    const { fake, devin, d } = await stand(WORKING, 60, { startMs: 0 });
    let ahead = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + ahead);
    onTestFinished(() => void vi.restoreAllMocks());
    const list = devin.list.bind(devin);
    let lists = 0;
    devin.list = (...args) => {
      if (lists++ === 0) ahead += 20_000;
      return list(...args);
    };
    const get = devin.get.bind(devin);
    let reads = 0;
    devin.get = (id) => {
      reads++;
      ahead += 1_000;
      return get(id);
    };
    const r = await runDevinJob(d);
    expect(r).toMatchObject({ failed_step: "model", note: `model: timed out\n\n${fake.lastMessage}` });
    expect(reads).toBeLessThanOrEqual(41);
    expect(fake.deleted).toEqual(["devin-1"]);
  });

  test("a setup that leaves less than half of wall_s fails in clone without making a session", async () => {
    const { fake, devin, d } = await stand(WORKING, 2, { startMs: 0 });
    const list = devin.list.bind(devin);
    devin.list = async (...args) => {
      await wait(1_500);
      return list(...args);
    };
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(r).toMatchObject({ failed_step: "clone", note: "clone: step error (JOB_TIME_OVER)" });
    expect(fake.creates).toBe(0);
  });

  test("a lease lost on the first session read gives no result and ends the session", async () => {
    const lost = new AbortController();
    const { fake, devin, d } = await stand(WORKING, 3_600, { signal: lost.signal });
    const get = devin.get.bind(devin);
    devin.get = (id) => {
      lost.abort();
      return get(id);
    };
    const t0 = performance.now();
    await expect(runDevinJob(d)).rejects.toBeInstanceOf(LeaseLost);
    expect(performance.now() - t0).toBeLessThan(STUCK_MS);
    expect(fake.deleted).toEqual(["devin-1"]);
  });

  test("the key in what he pushed, the session ended never: a leak, in time, the adapter limited", async () => {
    const { w, devin, d, unended } = await stand(KEYED(), 1);
    devin.end = never;
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(w.head(BRANCH)).toBeNull();
    expect(r).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
    expect(unended).toEqual([true]);
  });

  test("the key in what he pushed, the session ended only after the job's limit: a leak, in time, not limited", async () => {
    const { w, fake, devin, d, unended } = await stand(KEYED(), 1, { teardownMs: 20_000 });
    const limit = d.grant.inputs.limits.wall_s * 1000 + d.endMs!;
    const end = devin.end.bind(devin);
    let t0 = 0;
    devin.end = async (id) => {
      await wait(t0 + limit + 300 - performance.now());
      return end(id);
    };
    t0 = performance.now();
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(w.head(BRANCH)).toBeNull();
    expect(r).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
    expect(fake.deleted).toEqual(["devin-1"]);
    expect(unended).toEqual([]);
  });

  test("the key in what he pushed, the session ended just before the teardown is over, the search still running: a leak, in time, not limited", async () => {
    const { w, fake, devin, d, unended } = await stand(KEYED(), 1, { teardownMs: 6_000 });
    const git = await slowGit(w.gitHttp.url);
    d.gitUrl = d.gitUrl.replace(w.gitHttp.url, git.url);
    const limit = d.grant.inputs.limits.wall_s * 1000 + d.endMs!;
    const end = devin.end.bind(devin);
    let t0 = 0;
    devin.end = async (id) => {
      await wait(t0 + limit + 1_000 - performance.now());
      await end(id);
      git.at.slow = 5_500; // the search's fetch outlasts the teardown
    };
    t0 = performance.now();
    const { r, ms } = await timedJob(d);
    expect(ms).toBeLessThan(STUCK_MS);
    expect(ms).toBeGreaterThan(limit + d.teardownMs!);
    expect(w.head(BRANCH)).toBeNull();
    expect(r).toMatchObject({ pushed: null, failed_step: "model", note: LEAK_NOTE, leak: true });
    expect(fake.deleted).toEqual(["devin-1"]);
    expect(unended).toEqual([]);
  });

  test("a stop in the first pause between a build's DELETEs: the end is asked once more, and the job is over long before that pause would have been", async () => {
    const stop = new AbortController();
    const { w, fake, devin, d } = await stand(FINISHED, 60, { signal: stop.signal });
    delete d.pollMs;
    fake.deleteFails = Array.from({ length: 9 }, () => 500);
    const end = devin.end.bind(devin);
    devin.end = (id) => end(id).finally(() => void setTimeout(() => stop.abort(), 100));
    hold(5_000); // the first pause ends only with the stop
    const t0 = performance.now();
    await expect(runDevinJob(d)).rejects.toBeInstanceOf(LeaseLost);
    expect(performance.now() - t0).toBeLessThan(STUCK_MS);
    expect(fake.deleteFails).toHaveLength(7); // two DELETEs
    expect(w.head(BRANCH)).toBeNull();
  });

  test("the session's end is asked eight times, with pauses of 5, 10, 20, 40, 60, 60 and 60 s", async () => {
    const { w, fake, d } = await stand(FINISHED, 60);
    delete d.pollMs;
    fake.deleteFails = Array.from({ length: 9 }, () => 500);
    const PAUSES = new Set([5_000, 10_000, 20_000, 40_000, 60_000]);
    const pauses: number[] = [];
    const real = globalThis.setTimeout;
    // The pauses fire at once: no test waits for minutes.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== undefined && PAUSES.has(ms) && fake.deleteFails.length > 1) {
        pauses.push(ms);
        return real(fn, 0);
      }
      return real(fn, ms);
    }) as typeof setTimeout);
    onTestFinished(() => void vi.restoreAllMocks());
    const r = await runDevinJob(d);
    expect(r).toMatchObject({ pushed: null, failed_step: "account", note: `account: Devin DELETE sessions/{id}: 500\n\n${NOTE}` });
    expect(fake.deleteFails).toHaveLength(1); // eight DELETEs
    expect(pauses).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    expect(w.head(BRANCH)).toBeNull();
  });
});
