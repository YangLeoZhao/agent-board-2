// The Worker of wrangler.toml's `main` in workerd itself, through miniflare: a
// request goes to the Worker, then to the Durable Object, then through a door.
// Here the Access token is checked by workerd's own Web Crypto, and a runner takes a
// lease, heartbeats and reports over HTTP.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, test } from "vitest";
import { RUNNER_PROTOCOL } from "../core/types.ts";
import { parseHeartbeatReply, parseLeaseGrant, parseReportReply } from "../runner/replies.ts";
import { CLAIMS, NOW, OWNER_TOKEN, ownerAuth, keyPair, sign } from "./test/access.ts";
import { ENV } from "./test/world.ts";
import { CLASS, MAIN, ROOT, WORKERD_CONFIG_HASH, startWorker } from "./test/workerd.ts";

const RUNNER_CREDENTIAL = "runner-1-test-credential";
const SERVER_COMMIT = "a".repeat(40);
const OLD_RUNNER_COMMIT = "b".repeat(40);
let mf: Miniflare;
let jwt: string;

async function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await mf.dispatchFetch(`http://factory${path}`, { method, ...(body === undefined ? { headers } : { headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }) });
  return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as any) };
}
const owner = (method: string, path: string, body?: unknown, key = `k-${method}-${path}`) =>
  send(method, path, { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": key }, body);
const runner = (path: string, body: unknown) => send("POST", `/runner/${path}`, { authorization: `Bearer ${RUNNER_CREDENTIAL}` }, body);

// Miniflare's own directory goes in one of ours, which afterAll removes (server/workerd.test.ts).
const tmp = mkdtempSync(join(tmpdir(), "worker-test-"));

beforeAll(async () => {
  const { privateKey, jwk } = await keyPair("k1");
  jwt = await sign(privateKey, { alg: "RS256", kid: "k1" }, CLAIMS);
  const auth = await ownerAuth(async () => [jwk]);
  mf = startWorker({ now: NOW, auth, keys: [jwk], tmp, commit: SERVER_COMMIT });
});

afterAll(async () => {
  await mf.dispose();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

test("the deployed module exports the class wrangler.toml binds", () => {
  expect(readFileSync(join(ROOT, MAIN), "utf8")).toMatch(new RegExp(`^export const ${CLASS} = `, "m"));
});

test("the owner signs in with Access or the bearer token, and a stranger does not", async () => {
  expect((await send("GET", "/factory", { "cf-access-jwt-assertion": jwt })).status).toBe(200);
  expect((await send("GET", "/factory", { "cf-access-jwt-assertion": `${jwt.slice(0, -4)}AAAA` })).status).toBe(401);
  expect((await send("GET", "/factory", { authorization: `Bearer ${OWNER_TOKEN}` })).status).toBe(200);
  expect((await send("GET", "/factory", {})).status).toBe(401);
});

test("every JSON answer, refusals too, is never stored and read as JSON only", async () => {
  const calls = [
    ["GET", "/healthz", {}, 200],
    ["GET", "/factory", {}, 401],
    ["POST", "/runner/lease", { "content-type": "application/json" }, 401],
    ["GET", "/doctor/parked", {}, 401],
    ["GET", "/github/webhook", {}, 405],
  ] as const;
  for (const [method, path, headers, status] of calls) {
    const res = await mf.dispatchFetch(`http://factory${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
    await res.json();
    expect([path, res.status, res.headers.get("content-type"), res.headers.get("cache-control"), res.headers.get("x-content-type-options")])
      .toEqual([path, status, "application/json", "no-store", "nosniff"]);
  }
});

test("the page's fonts are the published files, public and cached for a year; another font path is the owner's", async () => {
  const fonts = [
    ["/fonts/plex-sans.woff2", "e2291e842cf5af167122a22881a740c7f2dda7716f1e8cd76680264f4a859470"],
    ["/fonts/plex-mono-400.woff2", "7ced53420784c93cecccb7c27237594f0e41e5a7990581565f0aef8eda9e9d2f"],
    ["/fonts/plex-mono-600.woff2", "cecb8f0bc58b996a828bc0a23e2814e4acec33f0f531adf565c0248e242061e1"],
  ];
  for (const [path, sha256] of fonts) {
    const res = await mf.dispatchFetch(`http://factory${path}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect([path, res.status, res.headers.get("content-type"), res.headers.get("cache-control")])
      .toEqual([path, 200, "font/woff2", "public, max-age=31536000, immutable"]);
    expect([res.headers.get("x-content-type-options"), res.headers.get("referrer-policy")]).toEqual(["nosniff", "no-referrer"]);
    expect([path, createHash("sha256").update(bytes).digest("hex")]).toEqual([path, sha256]);
  }
  const other = await mf.dispatchFetch("http://factory/fonts/other.woff2");
  await other.arrayBuffer();
  expect(other.status).toBe(401);
});

test("a ticket goes from the owner to a runner and back, over HTTP", async () => {
  const hash = createHash("sha256").update(RUNNER_CREDENTIAL).digest("hex");
  expect((await owner("POST", "/runners", { name: "mac-1", token_hash: hash })).body).toMatchObject({ runner: 1 });
  expect((await owner("POST", "/tickets", { title: "Add a thing", body: "Make it so." })).body).toMatchObject({ ticket: 1 });
  const { spec_hash } = (await owner("GET", "/tickets/1")).body.ticket;
  expect((await owner("POST", "/tickets/1/approve", { spec_hash })).status).toBe(200);
  await mf.dispatchFetch("http://factory/test/submit", {
    method: "POST", body: JSON.stringify({ actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload: { main_sha: "a".repeat(40), ci: "pass" } }),
  });

  const lease = await runner("lease", { limited: false, config_hash: WORKERD_CONFIG_HASH, protocol: RUNNER_PROTOCOL });
  expect(lease.status).toBe(200);
  const g = parseLeaseGrant(lease.body, ENV.config);
  expect([g.kind, g.inputs.ticket.id, g.github.token]).toEqual(["build", 1, "gh-build"]);
  expect(parseHeartbeatReply((await runner("heartbeat", { job: g.job, token: g.token })).body)).toEqual({ live: true, github: null });
  const result = { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false };
  expect(parseReportReply((await runner("report", { job: g.job, token: g.token, result })).body)).toEqual({ accepted: true });
  expect(parseReportReply((await runner("report", { job: g.job, token: g.token, result })).body)).toEqual({ accepted: true });

  const events = (await owner("GET", "/tickets/1")).body.events.map((e: { kind: string; rejected: string | null }) => [e.kind, e.rejected]);
  expect(events.filter(([k]: [string]) => k === "JobReported")).toEqual([["JobReported", null]]);
  expect((await send("GET", "/tickets/1", { authorization: `Bearer ${RUNNER_CREDENTIAL}` })).status).toBe(401);
  expect((await send("POST", "/runner/lease", { authorization: `Bearer ${OWNER_TOKEN}` }, { limited: false })).status).toBe(401);
});

test("halted paired Worker + runner upgrade: no leases while halted, old report without leak is refused, paired runner reports after resume (#177)", async () => {
  expect((await owner("POST", "/factory/halt", { note: "paired upgrade" }, "k-halt-upgrade")).status).toBe(200);
  const pendingLease = runner("lease", { limited: false, config_hash: WORKERD_CONFIG_HASH, protocol: RUNNER_PROTOCOL });
  expect((await owner("GET", "/factory")).body.factory.halted).toBe(true);

  expect((await owner("POST", "/factory/resume", {}, "k-resume-upgrade")).status).toBe(200);
  const lease = await pendingLease;
  expect(lease.status).toBe(200);
  const g = parseLeaseGrant(lease.body, ENV.config);

  const oldPayload = { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null };
  expect((await runner("report", { job: g.job, token: g.token, result: oldPayload })).status).toBe(400);
  // A refused-shape report leaves the job leased (unsettled) until a valid report or lease expiry (#203).
  expect((await owner("GET", `/jobs/${g.job}`)).body.job).toMatchObject({ id: g.job, state: "leased", token: g.token, outcome: null, settled_seq: null });
  expect((await runner("report", { job: g.job, token: g.token, result: { ...oldPayload, leak: true } })).status).toBe(400);
  expect((await owner("GET", `/jobs/${g.job}`)).body.job).toMatchObject({ id: g.job, state: "leased", token: g.token, outcome: null, settled_seq: null });
  expect(parseReportReply((await runner("report", { job: g.job, token: g.token, result: { ...oldPayload, leak: false } })).body)).toEqual({ accepted: true });
  expect((await owner("GET", `/jobs/${g.job}`)).body.job).toMatchObject({ id: g.job, state: "queued" });
});

test("paired-rollout handoff rehearsal: halt, drain, verify Worker commit, refuse old runner, verify upgraded runner, resume (#203)", async () => {
  // 1. Halt new work and confirm no job is leased (drained).
  expect((await owner("POST", "/factory/halt", { note: "paired rollout" }, "k-halt-rehearsal")).status).toBe(200);
  const drained = (await owner("POST", "/factory/sql", { sql: "SELECT id, state FROM jobs WHERE state = 'leased'" }, "k-sql-drain")).body;
  expect(drained.rows).toEqual([]);

  // 2. Confirm /factory reports the newly deployed Worker commit while halted.
  const before = (await owner("GET", "/factory")).body;
  expect(before.factory.halted).toBe(true);
  expect(before.commit).toBe(SERVER_COMMIT);

  // 3. An un-upgraded runner polling before reinstall is refused with 409 + config-mismatch fault, and no lease is granted.
  const oldPoll = await runner("lease", { limited: false, config_hash: WORKERD_CONFIG_HASH, version: OLD_RUNNER_COMMIT });
  expect(oldPoll.status).toBe(409);
  expect(oldPoll.body).toMatchObject({ error: "runner protocol mismatch", runner_version: OLD_RUNNER_COMMIT, server_commit: SERVER_COMMIT });
  const faultsOpen = (await owner("GET", "/faults")).body.faults.filter((f: { resolved_seq: number | null }) => f.resolved_seq === null);
  expect(faultsOpen).toEqual([expect.objectContaining({ class: "config-mismatch", subject: "R1" })]);

  // 4. Upgraded runner reinstalled from SERVER_COMMIT polls while still halted: clears the fault, updates version, gets no lease yet.
  const pendingLease = runner("lease", { limited: false, config_hash: WORKERD_CONFIG_HASH, version: SERVER_COMMIT, protocol: RUNNER_PROTOCOL });
  // Poll /factory until the runner's version is recorded and the fault is resolved, while still halted.
  let verified = (await owner("GET", "/factory")).body;
  for (let i = 0; i < 20 && verified.runners[0]?.version !== SERVER_COMMIT; i++) {
    await new Promise((r) => setTimeout(r, 10));
    verified = (await owner("GET", "/factory")).body;
  }
  expect(verified.commit).toBe(SERVER_COMMIT);
  expect(verified.runners).toEqual([expect.objectContaining({ id: 1, version: SERVER_COMMIT })]);
  expect((await owner("GET", "/faults")).body.faults.filter((f: { resolved_seq: number | null }) => f.resolved_seq === null)).toEqual([]);

  // 5. Resume: the verified upgraded runner receives the lease and reports cleanly.
  expect((await owner("POST", "/factory/resume", {}, "k-resume-rehearsal")).status).toBe(200);
  const lease = await pendingLease;
  expect(lease.status).toBe(200);
  const g = parseLeaseGrant(lease.body, ENV.config);
  const okReport = { pushed: null, pr_number: null, failed_step: "clone", note: null, usage: null, leak: false };
  expect(parseReportReply((await runner("report", { job: g.job, token: g.token, result: okReport })).body)).toEqual({ accepted: true });
});

test("the owner's page at / is public, and its policy names the hashes of the style and script it served", async () => {
  const res = await mf.dispatchFetch("http://factory/");
  const html = await res.text();
  expect(html).toContain('<main id="board">');
  expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([200, "text/html; charset=utf-8", "no-store"]);
  expect([res.headers.get("x-content-type-options"), res.headers.get("referrer-policy")]).toEqual(["nosniff", "no-referrer"]);
  const hash = (text: string) => createHash("sha256").update(text).digest("base64");
  const style = /<style>([^<]*)<\/style>/.exec(html)![1]!;
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
  expect(res.headers.get("content-security-policy")).toBe([
    "default-src 'none'", `script-src 'sha256-${hash(script)}'`, "connect-src 'self'", "font-src 'self'", "img-src data:",
    `style-src 'sha256-${hash(style)}'`, "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'",
  ].join("; "));
});

// T304: the settings page is the same document under the same policy; it alone, not a path under it.
test("the settings page at /settings is the document of /, under the same policy; /settings/ is no page", async () => {
  const [home, settings] = [await mf.dispatchFetch("http://factory/"), await mf.dispatchFetch("http://factory/settings")];
  const headers = (r: Response) => ["content-type", "cache-control", "x-content-type-options", "referrer-policy", "content-security-policy"].map((h) => r.headers.get(h));
  expect(settings.status).toBe(200);
  expect(headers(settings)).toEqual(headers(home));
  expect(await settings.text()).toBe(await home.text());
  // Not the page's: the owner's door's, which asks for a sign-in.
  const slash = await mf.dispatchFetch("http://factory/settings/");
  expect(slash.status).toBe(401);
  expect(await slash.text()).not.toContain('<main id="board">');
});

test("the old page is at /work, and /board is no page but the owner's door's (T174)", async () => {
  const work = await mf.dispatchFetch("http://factory/work");
  const html = await work.text();
  expect([work.status, work.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
  expect(html).toContain('<script src="/page.js" defer></script>');
  expect(html).not.toContain('id="board"');
  expect((await mf.dispatchFetch("http://factory/page.js")).status).toBe(200);
  expect((await mf.dispatchFetch("http://factory/board")).status).toBe(401);
});

test("the doctor's and the checkers' keys reach their own door through the Worker, and no other (#406)", async () => {
  const key = { doctor: "doctor-test-credential", outside: "outside-test-credential" };
  for (const [name, can] of [["doctor", "propose"], ["outside", "check"]] as const) {
    const token_hash = createHash("sha256").update(key[name]).digest("hex");
    expect((await owner("POST", "/runners", { name, token_hash, can: [can] }, `k-register-${name}`)).status).toBe(200);
  }
  const as = (token: string) => ({ authorization: `Bearer ${token}`, "idempotency-key": "k-door" });
  const calls = [["GET", "/doctor/parked"], ["POST", "/doctor/proposals", { parent: 1, park: 1, title: "t", body: "b", then: "retry" }],
    ["GET", "/checker/proposals"], ["POST", "/checker/proposals/1/answer", { addresses_failure: true, within_ask: true, weakens_nothing: true, small_enough: true, note: "" }]] as const;
  const statuses = async (token: string) => Promise.all(calls.map(async ([method, path, body]) => (await send(method, path, as(token), body)).status));
  expect(await statuses(key.doctor)).toEqual([200, 409, 403, 403]); // it ships shut
  expect(await statuses(key.outside)).toEqual([403, 403, 200, 404]);
  expect(await statuses(RUNNER_CREDENTIAL)).toEqual([403, 403, 200, 404]);
  expect(await statuses(OWNER_TOKEN)).toEqual([401, 401, 401, 401]);
  expect((await send("GET", "/doctor/parked", as(key.doctor))).body.door).toEqual({ open: false, why: "door-closed", proposals_a_day: 3, proposals_left: 3, checking: 0, building: 0 });
  expect((await send("GET", "/proposals", as(key.doctor))).status).toBe(401);
  expect((await send("POST", "/factory/door", as(key.doctor), { open: true })).status).toBe(401);
  expect((await send("POST", "/runner/lease", as(key.outside), { limited: false })).status).toBe(403);
});

test("the owner turns the seat outside on: a ticket is reviewed by both and merged; turned off with its answer waiting, a ticket goes on (T209)", async () => {
  const INSTINCT_CREDENTIAL = "instinct-test-credential";
  const REVIEWER_CREDENTIAL = "reviewer-test-credential"; // the factory's own reviewer: runner 1 builds
  const submit = async (kind: string, payload: unknown, actor: string) =>
    (await (await mf.dispatchFetch("http://factory/test/submit", { method: "POST", body: JSON.stringify({ actor, ticket_id: null, dedup: null, kind, payload }) })).json()) as { rejected: string | null };
  const reviewer = { authorization: `Bearer ${REVIEWER_CREDENTIAL}` };
  const lease = async (as?: Record<string, string>) => {
    const body = { limited: false, config_hash: WORKERD_CONFIG_HASH, protocol: RUNNER_PROTOCOL };
    const r = as === undefined ? await runner("lease", body) : await send("POST", "/runner/lease", as, body);
    expect(r.status).toBe(200);
    return parseLeaseGrant(r.body, ENV.config);
  };
  const ticket = async (id: number) => (await owner("GET", `/tickets/${id}`)).body.ticket;
  // GitHub's part, which the fakes here do not play: the build's PR, its CI, and the merge's answer.
  const reading = async (id: number, ci: "pending" | "pass") => {
    const t = await ticket(id);
    const main = (await owner("GET", "/factory")).body.factory.main_sha;
    return {
      pr_number: 700 + id, state: "open", merged: false, merge_sha: null, base_ref: ENV.config.repo.main, head_ref: t.branch, head_sha: `${id}`.padStart(40, "e"),
      main_sha: main, behind_by: 0, diff_fp: "f".repeat(64), files: [], owner_lane: false, owner_review: null, ci: { sha: `${id}`.padStart(40, "e"), state: ci, runs: ci === "pass" ? [id] : [] },
    };
  };
  // A new ticket, approved, built and through CI: its reviews are queued.
  const reviewing = async (key: string, title: string): Promise<{ id: number; head: string }> => {
    const { ticket: id } = (await owner("POST", "/tickets", { title, body: "Make it so." }, `k-create-${key}`)).body;
    expect((await owner("POST", `/tickets/${id}/approve`, { spec_hash: (await ticket(id)).spec_hash }, `k-approve-${key}`)).status).toBe(200);
    const g = await lease();
    expect([g.kind, g.inputs.ticket.id]).toEqual(["build", id]);
    const o = await reading(id, "pending");
    const result = { pushed: o.head_sha, pr_number: o.pr_number, failed_step: null, note: null, usage: null, leak: false };
    expect((await submit("JobReported", { job: g.job, token: g.token, runner: 1, result, observation: o, diff: null }, "runner:1")).rejected).toBeNull();
    expect((await submit("PrObserved", await reading(id, "pass"), "github")).rejected).toBeNull();
    expect((await ticket(id)).phase).toBe("review");
    return { id, head: o.head_sha };
  };
  // The factory's own reviewer leases the seat claude's job and approves, through the runner's door.
  const claude = async (x: { id: number; head: string }) => {
    const g = await lease(reviewer);
    expect([g.kind, g.inputs.ticket.id]).toEqual(["review", x.id]);
    const result = { sha: x.head, verdict: "approve", findings: [], failed_step: null, note: null, usage: null, leak: false };
    expect(parseReportReply((await send("POST", "/runner/report", reviewer, { job: g.job, token: g.token, result })).body)).toEqual({ accepted: true });
  };
  const outside = { authorization: `Bearer ${INSTINCT_CREDENTIAL}` };
  const listed = async () => (await send("GET", "/checker/reviews", outside)).body.reviews as { job: number; ticket: { id: number }; head: string }[];
  // The merge slot's reading, then GitHub's answer to the merge call.
  const merged = async (id: number) => {
    expect((await ticket(id)).phase).toBe("merge");
    expect((await submit("PrObserved", await reading(id, "pass"), "github")).rejected).toBeNull();
    expect((await ticket(id)).phase).toBe("merging");
    expect((await submit("MergeAnswered", { ticket: id, outcome: "merged", merge_sha: `${id}`.padStart(40, "d"), observation: null }, "github")).rejected).toBeNull();
    expect((await ticket(id)).phase).toBe("merged");
  };

  expect((await owner("POST", "/factory/seats", { seats: ["instinct", "claude"] }, "k-seats-early")).body).toEqual({ why: "no-key" });
  const reviewer_hash = createHash("sha256").update(REVIEWER_CREDENTIAL).digest("hex");
  expect((await owner("POST", "/runners", { name: "reviewer", token_hash: reviewer_hash, can: ["review"] }, "k-register-reviewer")).status).toBe(200);
  const token_hash = createHash("sha256").update(INSTINCT_CREDENTIAL).digest("hex");
  expect((await owner("POST", "/runners", { name: "instinct", token_hash, can: ["review:instinct"] }, "k-register-instinct")).status).toBe(200);
  expect((await owner("POST", "/factory/seats", { seats: ["instinct", "claude"] }, "k-seats-on")).status).toBe(200);
  expect((await owner("GET", "/factory")).body.factory.seats).toEqual(["claude", "instinct"]);

  const a = await reviewing("a", "Reviewed by both");
  await claude(a);
  expect((await ticket(a.id)).phase).toBe("review"); // the seat outside has not answered
  const [job] = (await listed()).filter((r) => r.ticket.id === a.id);
  expect(job!.head).toBe(a.head);
  const answer = { head: a.head, verdict: "approve", findings: [] };
  expect((await send("POST", `/checker/reviews/${job!.job}/answer`, { ...outside, "idempotency-key": "k-instinct-a" }, answer)).body).toEqual({ recorded: true, counted: true });
  await merged(a.id);

  const b = await reviewing("b", "Goes on without the seat outside");
  await claude(b);
  expect((await listed()).map((r) => r.ticket.id)).toContain(b.id);
  expect((await ticket(b.id)).phase).toBe("review");
  expect((await owner("POST", "/factory/seats", { seats: ["claude"] }, "k-seats-off")).status).toBe(200);
  expect((await owner("GET", "/factory")).body.factory.seats).toEqual(["claude"]);
  expect((await listed()).map((r) => r.ticket.id)).not.toContain(b.id); // its job is called off
  await merged(b.id);
});
