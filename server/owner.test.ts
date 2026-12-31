// The owner's door: each command and its refusals, idempotency, and
// who may knock. Requests go to `owner` on a factory with fake ports.
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { CAP } from "../core/door.ts";
import { specHash } from "../core/step.ts";
import { sha } from "../core/test/fixture.ts";
import type { JsonWebKey } from "./auth.ts";
import { OUTSIDE_WAIT_MS } from "./faults.ts";
import { WORKFLOWS_REFUSED } from "./owner-only.ts";
import { limitsOf, owner, type OwnerAuth } from "./owner.ts";
import { MAX_BODY } from "./http.ts";
import { shown } from "./log.ts";
import { CLAIMS, EMAIL, NOW, OWNER_TOKEN, keyPair, ownerAuth, sign } from "./test/access.ts";
import { WINDOW_MS } from "./metrics.ts";
import type { Sql, SqlValue } from "./sql.ts";
import { memory } from "./test/harness.ts";
import { ENV, World, credential } from "./test/world.ts";

let auth: OwnerAuth;
let jwt: string;
beforeAll(async () => {
  const { privateKey, jwk } = await keyPair("k1");
  const keys: JsonWebKey[] = [jwk];
  auth = await ownerAuth(async () => keys);
  jwt = await sign(privateKey, { alg: "RS256", kid: "k1" }, CLAIMS);
});

let keyNo = 0;
interface Call {
  body?: unknown;
  raw?: string;
  key?: string | null;
  headers?: Record<string, string>;
}
const BEARER = { authorization: `Bearer ${OWNER_TOKEN}` };

async function call(w: World, method: string, path: string, c: Call = {}): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { ...(c.headers ?? BEARER) };
  const key = c.key === undefined ? `key-${++keyNo}` : c.key;
  if (key !== null) headers["idempotency-key"] = key;
  const hasBody = method !== "GET" && method !== "DELETE";
  const body = hasBody ? (c.raw ?? JSON.stringify(c.body ?? {})) : null;
  const res = await owner(w.factory, auth, new Request(`http://factory${path}`, { method, headers, body }));
  return { status: res.status, body: await res.json() };
}

async function world(): Promise<World> {
  const w = await new World().start(1);
  w.clock.t = NOW;
  return w;
}

const lastEvent = (w: World) => w.events().at(-1)!;
const KEY_USED = { status: 409, body: { error: "this Idempotency-Key was used for another request: nothing was done; send this one with a new key" } };

describe("who may send a command or read", () => {
  let w: World;
  beforeEach(async () => {
    w = await world();
    await w.create();
  });

  const ROUTES: [string, string][] = [
    ["GET", "/tickets"], ["GET", "/tickets/1"], ["GET", "/jobs/1"], ["GET", "/factory"], ["GET", "/faults"], ["GET", "/events"], ["GET", "/metrics"], ["GET", "/day"], ["GET", "/proposals"], ["POST", "/factory/door"],
    ["POST", "/tickets"], ["PUT", "/tickets/1"], ["POST", "/tickets/1/approve"], ["POST", "/tickets/1/stop"],
    ["POST", "/tickets/1/archive"], ["POST", "/factory/halt"], ["POST", "/factory/resume"], ["POST", "/faults/1/ack"],
    ["POST", "/runners"], ["DELETE", "/runners/1"], ["PUT", "/runners/1"], ["POST", "/factory/seats"], ["GET", "/nowhere"], ["POST", "/nowhere"],
  ];
  const strangers: [string, Record<string, string>][] = [
    ["no credential", {}],
    ["a wrong bearer token", { authorization: "Bearer not-the-owner-token" }],
    ["the owner's token without Bearer", { authorization: OWNER_TOKEN }],
    ["a runner's credential", { authorization: `Bearer ${credential(1)}` }],
    ["the owner token's hash itself", { authorization: `Bearer ${"0".repeat(0)}${"x"}` }],
    ["a bad Access token beside a good bearer token", { "cf-access-jwt-assertion": "a.b.c", ...BEARER }],
  ];

  test.each(strangers)("%s is refused everywhere, and nothing is recorded", async (_, headers) => {
    const before = w.events().length;
    for (const [method, path] of ROUTES) expect([method, path, (await call(w, method, path, { headers })).status]).toEqual([method, path, 401]);
    expect(w.events()).toHaveLength(before);
  });

  test("the owner token's SHA-256, sent as the token, is refused", async () => {
    expect((await call(w, "GET", "/factory", { headers: { authorization: `Bearer ${auth.token_hash}` } })).status).toBe(401);
  });

  test("a credential in the URL is never read", async () => {
    for (const q of [`?token=${OWNER_TOKEN}`, `?authorization=Bearer%20${OWNER_TOKEN}`, `?access_token=${OWNER_TOKEN}`]) {
      expect((await call(w, "GET", `/factory${q}`, { headers: {} })).status).toBe(401);
    }
  });

  test("the owner's bearer token and the owner's Access token are both taken, and name the actor", async () => {
    expect((await call(w, "POST", "/tickets/1/stop")).status).toBe(409);
    expect(lastEvent(w).actor).toBe("owner:cli");
    expect((await call(w, "POST", "/tickets/1/stop", { headers: { "cf-access-jwt-assertion": jwt } })).status).toBe(409);
    expect(lastEvent(w).actor).toBe(`owner:${EMAIL}`);
  });

  test("an expired Access token is refused", async () => {
    w.clock.t = CLAIMS.exp * 1000;
    expect((await call(w, "GET", "/factory", { headers: { "cf-access-jwt-assertion": jwt } })).status).toBe(401);
  });

  test("with no Access application, an Access token is refused even beside the owner's bearer token", async () => {
    const get = (headers: Record<string, string>) => owner(w.factory, { ...auth, access: null }, new Request("http://factory/factory", { headers }));
    expect((await get({ "cf-access-jwt-assertion": jwt, ...BEARER })).status).toBe(401);
    expect((await get(BEARER)).status).toBe(200);
  });

  test("a refusal says nothing about the credential it refused", async () => {
    const r = await call(w, "GET", "/factory", { headers: { authorization: "Bearer guessed-secret-value" } });
    expect(JSON.stringify(r.body)).not.toContain("guessed-secret-value");
  });

  test("nothing is logged, whatever is sent", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    for (const [, headers] of strangers) for (const [method, path] of ROUTES) await call(w, method, path, { headers });
    for (const [method, path] of ROUTES) await call(w, method, path);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  test("the health check needs no credential, and says only when the alarm last ran", async () => {
    const r = await call(w, "GET", "/healthz", { headers: {} });
    expect(r).toEqual({ status: 200, body: { tick_at: w.state.factory.tick_at } });
  });
});

describe("each refusal of the owner's commands is answered and recorded", () => {
  // The refused command is the last event, rejected, filed under its ticket.
  async function refused(w: World, method: string, path: string, body: object, rejected: string, why: string | null, ticket: number | null) {
    const before = w.state;
    const r = await call(w, method, path, { body });
    expect(r).toEqual({ status: 409, body: { seq: lastEvent(w).seq, rejected, why } });
    expect(lastEvent(w)).toMatchObject({ rejected, ticket_id: ticket, actions: [] });
    expect({ ...w.state, runners: {} }).toEqual({ ...before, runners: {} });
  }

  test("PUT /tickets/:id: 409 version if the ticket changed since it was read, unchanged if its text is the same", async () => {
    const w = await world();
    const t = await w.create();
    await refused(w, "PUT", `/tickets/${t}`, { version: 2, title: "x", body: "y" }, "not-enabled", "version", t);
    await refused(w, "PUT", `/tickets/${t}`, { version: 0, title: "x", body: "y" }, "not-enabled", "version", t);
    const { title, body } = w.ticket(t);
    await refused(w, "PUT", `/tickets/${t}`, { version: 1, title, body }, "not-enabled", "unchanged", t);
  });

  test("PUT /tickets/:id and POST stop: 409 merging while a merge call is out", async () => {
    const w = await world();
    const t = await w.create();
    await w.toMerging(t);
    expect(w.ticket(t).phase).toBe("merging");
    await refused(w, "PUT", `/tickets/${t}`, { version: w.ticket(t).version, title: "x", body: "y" }, "not-enabled", "merging", t);
    await refused(w, "POST", `/tickets/${t}/stop`, {}, "not-enabled", "merging", t);
  });

  test("PUT /tickets/:id: 409 phase once merged", async () => {
    const w = await world();
    const t = await w.create();
    await w.toMerging(t);
    await w.alarm(); // the merge call
    expect(w.ticket(t).phase).toBe("merged");
    await refused(w, "PUT", `/tickets/${t}`, { version: w.ticket(t).version, title: "x", body: "y" }, "not-enabled", "phase", t);
    await refused(w, "POST", `/tickets/${t}/stop`, {}, "not-enabled", "phase", t);
  });

  test("POST approve: 409 hash if the text changed since it was read, 409 phase unless idle, hold or parked", async () => {
    const w = await world();
    const t = await w.create();
    const seen = w.ticket(t).spec_hash;
    expect((await call(w, "PUT", `/tickets/${t}`, { body: { version: 1, title: "new", body: "text" } })).status).toBe(200);
    await refused(w, "POST", `/tickets/${t}/approve`, { spec_hash: seen }, "not-enabled", "hash", t);
    await refused(w, "POST", `/tickets/${t}/approve`, { spec_hash: ` ${specHash("new", "text")}` }, "not-enabled", "hash", t);
    expect((await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: specHash("new", "text") } })).status).toBe(200);
    expect(w.ticket(t).phase).toBe("build");
    await refused(w, "POST", `/tickets/${t}/approve`, { spec_hash: w.ticket(t).spec_hash }, "not-enabled", "phase", t);
  });

  test("POST stop: 409 phase if not approved", async () => {
    const w = await world();
    const t = await w.create();
    await refused(w, "POST", `/tickets/${t}/stop`, {}, "not-enabled", "phase", t);
  });

  test("POST archive: 409 phase unless at rest, and once archived", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    await refused(w, "POST", `/tickets/${t}/archive`, {}, "not-enabled", "phase", t);
    expect((await call(w, "POST", `/tickets/${t}/stop`)).status).toBe(200);
    expect((await call(w, "POST", `/tickets/${t}/archive`)).status).toBe(200);
    await refused(w, "POST", `/tickets/${t}/archive`, {}, "not-enabled", "phase", t);
  });

  test("POST /factory/halt again: taken, nothing changed, and said so (Leo, #211). POST /factory/resume: 409 if not halted", async () => {
    const w = await world();
    await refused(w, "POST", "/factory/resume", {}, "not-enabled", null, null);
    expect((await call(w, "POST", "/factory/halt", { body: { note: "lunch" } })).status).toBe(200);
    expect(lastEvent(w).payload).toEqual({ reason: "owner", note: "lunch" });
    const halted = lastEvent(w).seq;
    const again = await call(w, "POST", "/factory/halt", { key: "halt-again", body: { note: "still" } });
    expect([again.status, again.body]).toEqual([200, { seq: halted + 1, already: "the factory was already halted: it stays halted until you resume it" }]);
    // Read back from its event: the same key after a resume gets the same answer.
    expect((await call(w, "POST", "/factory/resume")).status).toBe(200);
    const retried = await call(w, "POST", "/factory/halt", { key: "halt-again", body: { note: "still" } });
    expect([retried.status, retried.body]).toEqual([again.status, again.body]);
    expect((await call(w, "POST", "/factory/halt")).status).toBe(200);
    expect(lastEvent(w).payload).toEqual({ reason: "owner", note: null });
  });

  test("a command on a ticket, fault or runner that does not exist is refused as invalid", async () => {
    const w = await world();
    await refused(w, "POST", "/tickets/9/approve", { spec_hash: "x" }, "invalid", null, 9);
    await refused(w, "PUT", "/tickets/9", { version: 1, title: "x", body: "y" }, "invalid", null, 9);
    await refused(w, "POST", "/faults/9/ack", {}, "invalid", null, null);
    const r = await call(w, "DELETE", "/runners/9");
    expect(r.body).toMatchObject({ rejected: "invalid" });
  });

  test("POST /faults/:id/ack: 409 once acknowledged", async () => {
    const w = await world();
    await w.send("FaultRaised", { class: "stuck", subject: "factory", detail: {} }, "timer");
    expect((await call(w, "POST", "/faults/1/ack")).status).toBe(200);
    await refused(w, "POST", "/faults/1/ack", {}, "not-enabled", null, null);
  });
});

describe("commands that are taken", () => {
  test("POST /tickets answers the new ticket; PUT changes its text", async () => {
    const w = await world();
    const r = await call(w, "POST", "/tickets", { body: { title: "Add a thing", body: "Make it so." } });
    expect(r).toEqual({ status: 200, body: { seq: lastEvent(w).seq, ticket: 1 } });
    expect(w.ticket(1)).toMatchObject({ title: "Add a thing", body: "Make it so.", spec_hash: specHash("Add a thing", "Make it so.") });
    expect((await call(w, "PUT", "/tickets/1", { body: { version: 1, title: "Add it", body: "Now." } })).body).toEqual({ seq: lastEvent(w).seq });
    expect(w.ticket(1)).toMatchObject({ title: "Add it", version: 2 });
  });

  test("approve records the owner and starts a build", async () => {
    const w = await world();
    const t = await w.create();
    expect((await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: w.ticket(t).spec_hash } })).status).toBe(200);
    expect(w.ticket(t)).toMatchObject({ phase: "build", approved_by: "owner:cli" });
  });

  test("approving a ticket that changes a workflow is refused 400 with why, no event and no job; once edited, it is taken (T411)", async () => {
    const w = await world();
    const title = "Speed up CI";
    const body = "Why: it is slow.\n\nChange only `.github/workflows/ci.yml` and `scripts/ci.sh`. Nothing else.";
    expect((await call(w, "POST", "/tickets", { body: { title, body } })).status).toBe(200);
    const t = 1;
    const events = w.events().length;
    for (const key of ["k", "k", "k2"]) {
      expect(await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: specHash(title, body) }, key })).toEqual({ status: 400, body: { error: WORKFLOWS_REFUSED } });
    }
    expect(w.events()).toHaveLength(events);
    expect(Object.keys(w.state.jobs)).toEqual([]);
    expect(w.ticket(t)).toMatchObject({ phase: "idle", approved: false, body });
    const edited = "Why: it is slow.\n\nChange only `scripts/ci.sh`. Change nothing in `.github/workflows/`.";
    expect((await call(w, "PUT", `/tickets/${t}`, { body: { version: 1, title, body: edited } })).status).toBe(200);
    expect((await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: specHash(title, edited) } })).status).toBe(200);
    expect(w.ticket(t)).toMatchObject({ phase: "build", approved: true });
  });

  test("POST /runners registers a runner by its credential's hash, and DELETE disables it", async () => {
    const w = await world();
    const hash = "a".repeat(64);
    const r = await call(w, "POST", "/runners", { body: { name: "mac-2", token_hash: hash } });
    expect(r).toEqual({ status: 200, body: { seq: lastEvent(w).seq, runner: 2 } });
    expect(w.state.runners[2]).toMatchObject({ name: "mac-2", token_hash: hash, enabled: true });
    expect((await call(w, "DELETE", "/runners/2")).status).toBe(200);
    expect(w.state.runners[2]!.enabled).toBe(false);
  });

  test("a lane exists once a runner may build it: refused before with why lane, then created and edited; GET /factory shows can (#337)", async () => {
    const w = await world();
    expect(await call(w, "POST", "/tickets", { body: { title: "A", body: "b", lane: "devin" } })).toEqual({
      status: 409, body: { seq: lastEvent(w).seq, rejected: "not-enabled", why: "lane" },
    });
    expect((await call(w, "POST", "/tickets", { body: { title: "A", body: "b", lane: "Devin!" } })).status).toBe(400);
    expect((await call(w, "POST", "/tickets", { body: { title: "A", body: "b", lane: null } })).status).toBe(400);
    for (const can of [[], ["review", "review"]]) expect((await call(w, "POST", "/runners", { body: { name: "devin", token_hash: "a".repeat(64), can } })).status).toBe(400);
    expect((await call(w, "POST", "/runners", { body: { name: "devin", token_hash: "a".repeat(64), can: ["build:devin"] } })).status).toBe(200);
    const r = await call(w, "POST", "/tickets", { body: { title: "A", body: "b", lane: "devin" } });
    expect(r.status).toBe(200);
    expect(w.ticket(r.body.ticket)).toMatchObject({ lane: "devin", spec_hash: specHash("A", "b", "devin") });
    expect((await call(w, "PUT", `/tickets/${r.body.ticket}`, { body: { version: 1, title: "A", body: "b", lane: "factory" } })).status).toBe(200);
    expect(w.ticket(r.body.ticket)).toMatchObject({ lane: "factory", spec_hash: specHash("A", "b") });
    expect((await call(w, "GET", "/factory")).body.runners.map((x: { can: string[] }) => x.can)).toEqual([["build:factory", "review"], ["build:devin"]]);
  });

  test("a key may hold propose or check, each alone: a mix is refused 400 with why, and nothing is recorded (#406)", async () => {
    const w = await world();
    const events = w.events().length;
    const register = (name: string, digit: string, can: string[]) => call(w, "POST", "/runners", { body: { name, token_hash: digit.repeat(64), can } });
    for (const can of [
      ["propose", "check"], ["propose", "review"], ["propose", "build:devin"], ["check", "review"], ["build:factory", "check"], ["review", "build:factory", "propose"],
      ["review:instinct", "review"], ["review:instinct", "check"],
    ]) {
      expect(await register("doctor", "a", can)).toEqual({ status: 400, body: { error: "can: propose, check and review:instinct each stand alone in a key: register one key for each" } });
    }
    expect(w.events()).toHaveLength(events);
    expect((await register("doctor", "a", ["propose"])).status).toBe(200);
    expect((await register("instinct", "b", ["check"])).status).toBe(200);
    expect((await call(w, "GET", "/factory")).body.runners.map((x: { can: string[] }) => x.can)).toEqual([["build:factory", "review"], ["propose"], ["check"]]);
  });

  test("a ticket may be marked hard on create and edit, only with true or false; GET /tickets shows it (#368)", async () => {
    const w = await world();
    for (const hard of ["yes", 1, null]) expect((await call(w, "POST", "/tickets", { body: { title: "A", body: "b", hard } })).status).toBe(400);
    const r = await call(w, "POST", "/tickets", { body: { title: "A", body: "b", hard: true } });
    expect(r.status).toBe(200);
    expect(w.ticket(r.body.ticket)).toMatchObject({ hard: true, spec_hash: specHash("A", "b", "factory", true) });
    expect((await call(w, "GET", "/tickets")).body.tickets.find((x: { id: number }) => x.id === r.body.ticket)).toMatchObject({ hard: true });
    expect((await call(w, "PUT", `/tickets/${r.body.ticket}`, { body: { version: 1, title: "A", body: "b", hard: "no" } })).status).toBe(400);
    expect((await call(w, "PUT", `/tickets/${r.body.ticket}`, { body: { version: 1, title: "A", body: "b", hard: false } })).status).toBe(200);
    expect(w.ticket(r.body.ticket)).toMatchObject({ hard: false, spec_hash: specHash("A", "b") });
  });

  test("a list that is not of whole numbers above zero, longer than 8 or naming a ticket twice is a 400, on create and edit", async () => {
    const w = await world();
    await w.create();
    const events = w.events().length;
    const both = async (after: unknown) => [
      await call(w, "POST", "/tickets", { body: { title: "A", body: "b", after } }),
      await call(w, "PUT", "/tickets/1", { body: { version: 1, title: "A", body: "b", after } }),
    ];
    for (const after of [null, 1, "1", ["1"], [0], [-1], [1.5], [null], [2 ** 53]]) {
      for (const r of await both(after)) expect([after, r]).toEqual([after, { status: 400, body: { error: "body does not have this command's fields" } }]);
    }
    for (const after of [[1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 1], [2, 1, 2]]) {
      for (const r of await both(after)) expect([after, r]).toEqual([after, { status: 400, body: { error: "after: at most 8 tickets, each once" } }]);
    }
    expect(w.events()).toHaveLength(events);
  });

  test("a list that names a ticket that is not an earlier one is a 409 with why after, on create and edit", async () => {
    const w = await world();
    await w.create();
    await w.create();
    const refusal = () => ({ status: 409, body: { seq: lastEvent(w).seq, rejected: "not-enabled", why: "after" } });
    for (const after of [[3], [1, 9]]) expect(await call(w, "POST", "/tickets", { body: { title: "A", body: "b", after } })).toEqual(refusal());
    for (const after of [[2], [3], [1, 9]]) expect(await call(w, "PUT", "/tickets/2", { body: { version: 1, title: "A", body: "b", after } })).toEqual(refusal());
    expect(Object.keys(w.state.tickets)).toEqual(["1", "2"]);
    expect(w.ticket(2)).toMatchObject({ version: 1, after: [] });
  });

  test("a list of 8 is taken in any order and kept sorted; an edit without it keeps it, with it replaces it, with [] clears it; the hash covers it", async () => {
    const w = await world();
    for (let i = 0; i < 8; i++) await w.create();
    const all = [1, 2, 3, 4, 5, 6, 7, 8];
    const create = (after: number[]) => call(w, "POST", "/tickets", { body: { title: "A", body: "b", after }, key: "create" });
    const made = await create([8, 2, 7, 1, 6, 3, 5, 4]);
    expect(made).toEqual({ status: 200, body: { seq: lastEvent(w).seq, ticket: 9 } });
    expect(w.ticket(9)).toMatchObject({ after: all, spec_hash: specHash("A", "b", "factory", false, all) });
    expect(await create(all)).toEqual(made);
    expect(await create([1, 2])).toEqual(KEY_USED);

    const edit = (body: object, key?: string) => call(w, "PUT", "/tickets/9", { body: { title: "A", body: "b", ...body }, ...(key === undefined ? {} : { key }) });
    expect((await edit({ version: 1, title: "B" })).status).toBe(200);
    expect(w.ticket(9)).toMatchObject({ version: 2, after: all, spec_hash: specHash("B", "b", "factory", false, all) });
    expect(await edit({ version: 2, title: "B", after: [...all].reverse() })).toMatchObject({ status: 409, body: { why: "unchanged" } });
    const replaced = await edit({ version: 2, after: [10, 3] }, "edit");
    expect(replaced).toMatchObject({ status: 409, body: { why: "after" } });
    const taken = await edit({ version: 2, after: [5, 3] }, "edit-2");
    expect(taken.status).toBe(200);
    expect(await edit({ version: 2, after: [3, 5] }, "edit-2")).toEqual(taken);
    expect(w.ticket(9)).toMatchObject({ version: 3, after: [3, 5], spec_hash: specHash("A", "b", "factory", false, [3, 5]) });
    expect((await edit({ version: 3, after: [] })).status).toBe(200);
    expect(w.ticket(9)).toMatchObject({ version: 4, after: [], spec_hash: specHash("A", "b") });
  });

  test("the second of two approved first is blocked and not leased; once the first merges and main is read, after a restart it is leased", async () => {
    const w = await world();
    const t1 = (await call(w, "POST", "/tickets", { body: { title: "first", body: "b" } })).body.ticket;
    const t2 = (await call(w, "POST", "/tickets", { body: { title: "second", body: "b", after: [t1] } })).body.ticket;
    const approve = (t: number) => call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: w.ticket(t).spec_hash } });
    const waiting = async () => (await call(w, "GET", `/tickets/${t2}`)).body.ticket.waiting;
    const job = () => w.state.jobs[w.ticket(t2).job_id!]!;
    expect((await approve(t2)).status).toBe(200);
    expect(await waiting()).toEqual({ on: "ticket:blocked", detail: `T${t1} not approved` });
    await w.lease(t2);
    expect(lastEvent(w)).toMatchObject({ kind: "LeaseGranted", rejected: "not-enabled" });
    expect(job().state).toBe("queued");
    await w.toMerging(t1);
    await w.alarm();
    expect(w.ticket(t1).phase).toBe("merged");
    w.github.main = { main_sha: sha("m1"), ci: "pass" };
    w.clock.advance(60_000);
    await w.alarm();
    expect(w.state.factory.main_sha).toBe(sha("m1"));
    w.restart();
    await w.factory.start();
    await w.lease(t2);
    expect(lastEvent(w)).toMatchObject({ kind: "LeaseGranted", rejected: null });
    expect(job().state).toBe("leased");
  });

  test("a runner is refused for a name or a credential already registered, or a hash that is not SHA-256 hex", async () => {
    const w = await world();
    for (const body of [
      { name: "r1", token_hash: "b".repeat(64) },
      { name: "mac-2", token_hash: w.state.runners[1]!.token_hash },
      { name: "mac-2", token_hash: "B".repeat(64) },
      { name: "mac-2", token_hash: "b".repeat(63) },
      { name: "mac-2", token_hash: "plain-credential" },
    ]) {
      expect((await call(w, "POST", "/runners", { body })).body).toMatchObject({ rejected: "invalid", why: null });
    }
    expect(Object.keys(w.state.runners)).toEqual(["1"]);
  });
});

// T354: what main must hold before a ticket is built. Its words stand in rows, alarms and the page and stay in the log,
// so what server/log.ts would scrub or not show is refused at the door, and no refusal repeats the value.
describe("what a ticket expects of main", () => {
  const FIELDS = { status: 400, body: { error: "body does not have this command's fields" } };
  const LIST = { status: 400, body: { error: "expects: at most 8 files, each by its path in the repository, up to 200 letters, with a text of one line, up to 200 letters, or none" } };
  const credentialIn = (field: string) => ({ status: 400, body: { error: `expects: ${field} looks like a credential or an address: name something else` } });
  const unseenIn = (field: string) => ({ status: 400, body: { error: `expects: ${field} has a character that is not seen, a tab or a line break` } });
  const files = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `server/f${i}.ts`, text: `const F${i}` }));

  // The same body, on create and on an edit of ticket 1: both answers.
  const both = async (w: World, expects: unknown, extra: object = {}) => [
    await call(w, "POST", "/tickets", { body: { title: "A", body: "b", expects, ...extra } }),
    await call(w, "PUT", "/tickets/1", { body: { version: 1, title: "A", body: "b", expects, ...extra } }),
  ];

  test("entries of another shape are a 400, as any wrong field, on create and edit", async () => {
    const w = await world();
    await w.create();
    const events = w.events().length;
    for (const expects of [null, "server/a.ts", {}, [null], ["server/a.ts"], [["server/a.ts"]], [{}], [{ text: "const A" }], [{ path: 1 }],
      [{ path: null }], [{ path: "server/a.ts", text: 1 }], [{ path: "server/a.ts", text: false }], [{ path: "server/a.ts", line: 1 }]]) {
      for (const r of await both(w, expects)) expect([expects, r]).toEqual([expects, FIELDS]);
    }
    expect(w.events()).toHaveLength(events);
  });

  test("a list expectsOk refuses is a 400 of its own, on create and edit", async () => {
    const w = await world();
    await w.create();
    const events = w.events().length;
    for (const expects of [files(9), [{ path: "" }], [{ path: "/server/a.ts" }], [{ path: "server//a.ts" }], [{ path: "server/../a.ts" }], [{ path: "./a.ts" }],
      [{ path: "a/" }], [{ path: "a".repeat(201) }], [{ path: "a.ts", text: "" }], [{ path: "a.ts", text: "   " }], [{ path: "a.ts", text: "a".repeat(201) }],
      [{ path: "a.ts", text: "one\ntwo" }], [{ path: "a.ts", text: "one\rtwo" }], [...files(2), { path: "a.ts", text: "" }]]) {
      for (const r of await both(w, expects)) expect([expects, r]).toEqual([expects, LIST]);
    }
    expect(w.events()).toHaveLength(events);
  });

  // In a path and in a text, the third entry each time: the whole answer is compared, so nothing of the value is in it.
  const CREDENTIALS = [
    `ghp_${"A1b2C3d4E5".repeat(4)}`,
    `ghp_${"A1b2C3d4E5".repeat(2)}\u200b${"A1b2C3d4E5".repeat(2)}`,
    "Bearer abcdefghijklmnop0123456789",
    "owner@example.com",
  ];
  const UNSEEN = ["a\u0000b", "a\tb", "a\u200bb", "a\u200fb", "a\u2028b", "\u001b[31mred\u001b[0m", "half \ud83d emoji"];

  test("a path or a text that scrubText would change is refused, naming the entry from 1, on create and edit; nothing is logged", async () => {
    const w = await world();
    await w.create();
    const events = w.events().length;
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    for (const value of CREDENTIALS) {
      for (const r of await both(w, [...files(2), { path: value }])) expect([value, r]).toEqual([value, credentialIn("the path of entry 3")]);
      for (const r of await both(w, [...files(2), { path: "server/a.ts", text: value }])) expect([value, r]).toEqual([value, credentialIn("the text of entry 3")]);
      // A credential is told before what is not seen, wherever either stands.
      for (const r of await both(w, [{ path: "a\tb" }, { path: "a.ts", text: value }])) expect([value, r]).toEqual([value, credentialIn("the text of entry 2")]);
    }
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(w.events()).toHaveLength(events);
  });

  test("a path or a text with a line break, a tab or a character that is not seen is refused, on create and edit; nothing is logged", async () => {
    const w = await world();
    await w.create();
    const events = w.events().length;
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    for (const value of ["a\nb", "a\r\nb", ...UNSEEN]) {
      for (const r of await both(w, [{ path: value }])) expect([value, r]).toEqual([value, unseenIn("the path of entry 1")]);
    }
    for (const value of UNSEEN) {
      for (const r of await both(w, [...files(2), { path: "server/a.ts", text: value }])) expect([value, r]).toEqual([value, unseenIn("the text of entry 3")]);
    }
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(w.events()).toHaveLength(events);
  });

  // The door's rule is server/log.ts's own: today, and once its list there is longer. Every code point of the
  // Basic Multilingual Plane and of U+E0000 to U+E0FFF (tags, variation selectors); past it, planes 15 and 16 are private use.
  test("every code point that shown would change is refused in a path", async () => {
    const w = await world();
    const changed: string[] = [];
    const points = [...Array.from({ length: 0x10000 }, (_, i) => i), ...Array.from({ length: 0x1000 }, (_, i) => 0xe0000 + i)];
    for (const p of points) {
      const path = `a${String.fromCodePoint(p)}b`;
      if (shown(path, Infinity, " ").text !== path) changed.push(path);
    }
    expect(changed.length).toBeGreaterThan(2048); // the lone surrogates alone are that many
    for (const c of ["\u0000", "\n", "\t", "\u007f", "\u00ad", "\u200b", "\u2028", "\ufeff", "\udc00", "\u{e0001}", "\u{e0100}"]) expect(changed).toContain(`a${c}b`);
    // A refusal takes no lock (server/owner.ts command): the requests go together.
    const answers = await Promise.all(changed.map((path) => call(w, "POST", "/tickets", { body: { title: "A", body: "b", expects: [{ path }] } })));
    const wrong = answers.flatMap((r, i) => (r.status === 400 && r.body.error === unseenIn("the path of entry 1").body.error ? [] : [[changed[i]!.codePointAt(1), r]]));
    expect(wrong).toEqual([]);
    expect(w.events().filter((e) => e.kind === "TicketCreated")).toHaveLength(0);
  });

  test("letters of other scripts, an emoji, quotes, a written \\n and signs of code are taken", async () => {
    const w = await world();
    const expects = [
      { path: "docs/日本語/Ελληνικά.md", text: "Привет, мир — עברית" },
      { path: "assets/🚀.svg", text: "launch 🚀" },
      { path: "server/a.ts", text: `const A = "a" + 'b' + \`c\`;` },
      { path: "server/b.ts", text: String.raw`split("\n")` },
      { path: "server/c-1_2.ts", text: "<script>if (a && b || c[0] !== {}) $x = @y % 2;</script>" },
    ];
    const r = await call(w, "POST", "/tickets", { body: { title: "A", body: "b", expects } });
    expect(r.status).toBe(200);
    expect(w.ticket(r.body.ticket).expects).toEqual(expects);
  });

  const EIGHT = [
    { path: "server/a.ts", text: "const A" }, { path: "server/b.ts" }, { path: "core/c.ts", text: "export function c" }, { path: "d.json" },
    { path: "server/page/e.js", text: "function e(" }, { path: "spec/f.tla", text: "F ==" }, { path: "g/h/i.md", text: "# I" }, { path: "j.txt", text: "j" },
  ];
  const NINE = [...EIGHT, { path: "k.ts" }];
  const held = (sent: { path: string; text?: string }[]) => sent.map((x) => ({ path: x.path, text: x.text ?? null }));

  test("eight are taken and nine are not, on create and edit; seven are taken by an edit", async () => {
    const w = await world();
    await w.create();
    expect(await both(w, NINE)).toEqual([LIST, LIST]);
    const [create, edit] = await both(w, EIGHT);
    expect([create!.status, edit!.status]).toEqual([200, 200]);
    expect(w.ticket(create!.body.ticket).expects).toEqual(held(EIGHT));
    expect(w.ticket(1)).toMatchObject({ version: 2, expects: held(EIGHT) });
    expect((await call(w, "PUT", "/tickets/1", { body: { version: 2, title: "A", body: "b", expects: EIGHT.slice(1) } })).status).toBe(200);
    expect(w.ticket(1)).toMatchObject({ version: 3, expects: held(EIGHT.slice(1)) });
  });

  test("nine with an after that step refuses get the list's message; eight or fewer get the 409 after", async () => {
    const w = await world();
    await w.create();
    const events = w.events().length;
    expect(await both(w, NINE, { after: [9] })).toEqual([LIST, LIST]);
    expect(w.events()).toHaveLength(events);
    const after = { status: 409, body: { rejected: "not-enabled", why: "after" } };
    for (const expects of [[], EIGHT.slice(0, 1), EIGHT]) {
      for (const r of await both(w, expects, { after: [9] })) expect([expects, r]).toMatchObject([expects, after]);
    }
    expect(w.events().map((e) => e.rejected).slice(events)).toEqual(Array(6).fill("not-enabled"));
  });

  test("a text left out is the file alone; an edit without the list keeps it, with the same one is unchanged, with [] clears it; the hash covers it", async () => {
    const w = await world();
    const sent = [{ path: "server/a.ts", text: "const A" }, { path: "server/b.ts" }];
    const stored = [{ path: "server/a.ts", text: "const A" }, { path: "server/b.ts", text: null }];
    const made = await call(w, "POST", "/tickets", { body: { title: "A", body: "b", expects: sent } });
    expect(made.status).toBe(200);
    const id = made.body.ticket;
    expect(lastEvent(w)).toMatchObject({ kind: "TicketCreated", payload: { expects: stored } });
    expect(w.ticket(id)).toMatchObject({ expects: stored, spec_hash: specHash("A", "b", "factory", false, [], stored) });
    expect((await call(w, "GET", `/tickets/${id}`)).body.ticket.expects).toEqual(stored);
    const edit = (body: object) => call(w, "PUT", `/tickets/${id}`, { body: { title: "A", body: "b", ...body } });
    expect((await edit({ version: 1, title: "B" })).status).toBe(200);
    expect(lastEvent(w).payload).not.toHaveProperty("expects");
    expect(w.ticket(id)).toMatchObject({ version: 2, expects: stored, spec_hash: specHash("B", "b", "factory", false, [], stored) });
    expect(await edit({ version: 2, title: "B", expects: sent })).toMatchObject({ status: 409, body: { why: "unchanged" } });
    expect(await edit({ version: 2, title: "B", expects: stored })).toMatchObject({ status: 409, body: { why: "unchanged" } });
    expect((await edit({ version: 2, title: "B", expects: [] })).status).toBe(200);
    expect(w.ticket(id)).toMatchObject({ version: 3, expects: [], spec_hash: specHash("B", "b") });
  });
});

describe("PUT /runners/:id-or-name", () => {
  const put = (w: World, target: string, c: Call) => call(w, "PUT", `/runners/${target}`, c);
  const register = (w: World, name: string, digit: string, can?: string[]) =>
    call(w, "POST", "/runners", { body: { name, token_hash: digit.repeat(64), can } });

  test.each(["1", "r1"])("pauses and unpauses %s, and both reads show since when", async (target) => {
    const w = await world();
    for (const paused of [true, false]) {
      w.clock.advance(1_000);
      const result = await put(w, target, { body: { paused } });
      const e = lastEvent(w);
      const consequences = [
        "The factory stands still. No reviewer is left: no change that still needs a review can merge until r1 is unpaused.",
        "Nothing is built in the lane factory. No runner is left for it until r1 is unpaused.",
      ];
      expect(result).toEqual({ status: 200, body: paused ? { seq: e.seq, consequences } : { seq: e.seq } });
      expect(e).toMatchObject({ kind: "PauseSet", actor: "owner:cli", payload: { runner: 1, paused } });
      for (const path of ["/factory", "/day"]) {
        const read = await call(w, "GET", path);
        expect(read.status).toBe(200);
        expect(read.body.runners).toMatchObject([{ id: 1, paused_since: paused ? e.ts : null }]);
      }
    }
  });

  test("decodes names with spaces and slashes, but an id wins over the same name", async () => {
    const w = await world();
    expect(await register(w, "the mac/2", "a")).toMatchObject({ status: 200, body: { runner: 2 } });
    expect(await register(w, "1", "b")).toMatchObject({ status: 200, body: { runner: 3 } });
    const body = { paused: true };
    expect((await put(w, "the%20mac%2F2", { body })).status).toBe(200);
    expect(lastEvent(w).payload).toEqual({ runner: 2, paused: true });
    expect((await put(w, "1", { body })).status).toBe(200);
    expect(lastEvent(w).payload).toEqual({ runner: 1, paused: true });
    expect(w.state.runners[3]!.paused_since).toBeNull();
    expect((await call(w, "DELETE", "/runners/the%20mac%2F2")).status).toBe(404);
    expect(w.state.runners[2]!.enabled).toBe(true);
  });

  test("refuses a runner already in the requested state or whose key takes no job", async () => {
    const w = await world();
    expect((await put(w, "1", { body: { paused: true } })).status).toBe(200);
    const since = w.state.runners[1]!.paused_since;
    w.clock.advance(1_000);
    expect(await put(w, "1", { body: { paused: true } })).toEqual({
      status: 409, body: { seq: lastEvent(w).seq, rejected: "not-enabled", why: "already" },
    });
    expect(w.state.runners[1]!.paused_since).toBe(since);
    for (const [can, digit] of [["propose", "a"], ["check", "b"], ["review:instinct", "c"]] as const) {
      expect((await register(w, can, digit, [can])).status).toBe(200);
      expect(await put(w, can, { body: { paused: true } })).toEqual({
        status: 409, body: { seq: lastEvent(w).seq, rejected: "invalid", why: "no-jobs" },
      });
    }
  });

  test("rejects missing runners, malformed bodies and missing keys without recording an event", async () => {
    const w = await world();
    const before = w.state.runners;
    const events = w.events().length;
    for (const target of ["9", "nobody", "%zz", "0"]) {
      expect((await put(w, target, { body: { paused: true } })).status).toBe(404);
    }
    for (const body of [{}, "yes", null, { paused: "yes" }, { paused: null }, { paused: true, extra: true }]) {
      expect((await put(w, "1", { raw: JSON.stringify(body) })).status).toBe(400);
    }
    expect((await put(w, "1", { body: { paused: true }, key: null })).status).toBe(400);
    expect(w.events()).toHaveLength(events);
    expect(w.state.runners).toEqual(before);
  });

  test("a used key replays the first answer by id or name, not for another runner or pause value", async () => {
    const w = await world();
    expect((await register(w, "mac-2", "a")).status).toBe(200);
    const c = { key: "pause", body: { paused: true } };
    const first = await put(w, "1", c);
    expect(first).toEqual({ status: 200, body: {
      seq: lastEvent(w).seq,
      consequences: ["Every change mac-2 builds will wait. mac-2 is now the only reviewer and cannot review its own builds."],
    } });
    const events = w.events().length;
    expect(await put(w, "1", c)).toEqual(first);
    expect(await put(w, "r1", c)).toEqual(first);
    expect(await put(w, "mac-2", c)).toEqual(KEY_USED);
    expect(await put(w, "1", { ...c, body: { paused: false } })).toEqual(KEY_USED);
    expect(w.events()).toHaveLength(events);
    expect(w.state.runners[1]!.paused_since).toBe(lastEvent(w).ts);
    expect(w.state.runners[2]!.paused_since).toBeNull();
  });

  test("a pause and an unpause say what the pauses leave with no runner, and GET /day says it while it holds (T301)", async () => {
    const w = await world();
    expect((await register(w, "jessie", "a")).status).toBe(200);
    expect((await register(w, "devin", "b", ["build:devin"])).status).toBe(200);
    expect((await call(w, "POST", "/factory/door", { body: { open: true } })).status).toBe(200);
    const t = await call(w, "POST", "/tickets", { body: { title: "A", body: "b", lane: "devin" } });
    await w.approve(t.body.ticket);
    const day = async () => {
      const b = (await call(w, "GET", "/day")).body;
      return { pauses: b.pauses, waiting: b.runners.map((r: { tickets_waiting?: number }) => r.tickets_waiting) };
    };
    expect(await day()).toEqual({ pauses: null, waiting: [undefined, undefined, undefined] });

    const last = { what: "Every change r1 builds will wait.", why: "r1 is now the only reviewer and cannot review its own builds." };
    const doctor = { what: "The doctor's fixes will be dropped.", why: "Each needs 2 runners to check it within 2 hours, and only 1 is left." };
    const lane = { what: "Nothing is built in the lane devin.", why: "No runner is left for it until devin is unpaused." };
    const said = (c: { what: string; why: string }) => `${c.what} ${c.why}`;
    const jessie = { id: 2, name: "jessie" };
    const devin = { id: 3, name: "devin" };

    const seq = () => lastEvent(w).seq;
    expect(await put(w, "jessie", { body: { paused: true } })).toEqual({ status: 200, body: { seq: seq(), consequences: [said(last), said(doctor)] } });
    expect(await day()).toEqual({ pauses: { consequences: [last, doctor], runners: [jessie], waiting: null }, waiting: [undefined, 0, undefined] });

    expect(await put(w, "devin", { body: { paused: true } })).toEqual({
      status: 200, body: { seq: seq(), consequences: [said(last), said(lane), said(doctor), "1 ticket waits on devin."] },
    });
    expect(await day()).toEqual({
      pauses: { consequences: [last, lane, doctor], runners: [jessie, devin], waiting: "1 ticket waits on devin." }, waiting: [undefined, 0, 1],
    });

    expect(await put(w, "jessie", { body: { paused: false } })).toEqual({ status: 200, body: { seq: seq(), consequences: [said(lane)] } });
    expect(await day()).toEqual({ pauses: { consequences: [lane], runners: [devin], waiting: "1 ticket waits on devin." }, waiting: [undefined, undefined, 1] });

    expect(await put(w, "devin", { body: { paused: false } })).toEqual({ status: 200, body: { seq: seq() } });
    expect(await day()).toEqual({ pauses: null, waiting: [undefined, undefined, undefined] });
  });
});

describe("the required review seats (T209)", () => {
  const seats = (w: World, body: unknown, key?: string) => call(w, "POST", "/factory/seats", { body, ...(key === undefined ? {} : { key }) });
  const keyed = async (w: World) => {
    expect((await call(w, "POST", "/runners", { body: { name: "instinct", token_hash: "b".repeat(64), can: ["review:instinct"] } })).status).toBe(200);
  };
  // Refused 409 with why, and nothing written: no event, no row changed.
  async function refused(w: World, body: unknown, key: string, why: string) {
    const before = w.state;
    const events = w.events().length;
    expect(await seats(w, body, key)).toEqual({ status: 409, body: { why } });
    expect(w.events()).toHaveLength(events);
    expect(w.state).toEqual(before);
  }

  test("taken in either order: the event has the seats in the order of SEATS, and GET /factory shows the setting", async () => {
    const w = await world();
    expect((await call(w, "GET", "/factory")).body.factory.seats).toEqual(["claude"]);
    await keyed(w);
    for (const [body, now] of [[["instinct", "claude"], ["claude", "instinct"]], [["claude"], ["claude"]], [["claude", "instinct"], ["claude", "instinct"]], [["instinct"], ["instinct"]]]) {
      const r = await seats(w, { seats: body });
      expect(r).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
      expect(lastEvent(w)).toMatchObject({ kind: "SeatsSet", actor: "owner:cli", ticket_id: null, dedup: expect.stringMatching(/^owner:/), payload: { seats: now }, rejected: null });
      expect(w.state.factory.seats).toEqual(now);
      expect((await call(w, "GET", "/factory")).body.factory.seats).toEqual(now);
    }
  });

  test("400 for a list that is empty, has a name twice or a seat that is not one, or a body that is not the command's; nothing is written", async () => {
    const w = await world();
    await keyed(w);
    const events = w.events().length;
    for (const body of [{ seats: [] }, { seats: ["claude", "claude"] }, { seats: ["instinct", "claude", "instinct"] }, { seats: ["claude", "devin"] }, { seats: ["Claude"] },
      { seats: "claude" }, { seats: [1] }, { seats: null }, {}, { seats: ["claude"], more: 1 }]) {
      expect([body, (await seats(w, body)).status]).toEqual([body, 400]);
    }
    expect((await call(w, "POST", "/factory/seats", { body: { seats: ["claude", "instinct"] }, key: null })).status).toBe(400);
    expect(w.events()).toHaveLength(events);
    expect(w.state.factory.seats).toEqual(["claude"]);
  });

  test("409 already: the setting it is now; written nothing, and the same request is decided afresh once the setting moves", async () => {
    const w = await world();
    await keyed(w);
    await refused(w, { seats: ["claude"] }, "s-1", "already");
    expect((await seats(w, { seats: ["claude", "instinct"] })).status).toBe(200);
    expect(await seats(w, { seats: ["claude"] }, "s-1")).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
    expect(w.state.factory.seats).toEqual(["claude"]);
  });

  test("409 no-key: a seat outside with no enabled key to answer for it; taken once a key is registered", async () => {
    const w = await world();
    await refused(w, { seats: ["claude", "instinct"] }, "s-1", "no-key");
    await refused(w, { seats: ["instinct"] }, "s-2", "no-key");
    await keyed(w);
    expect(await seats(w, { seats: ["instinct", "claude"] }, "s-1")).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
    expect(w.state.factory.seats).toEqual(["claude", "instinct"]);
  });

  test("409 merging while a merge call is out; once merged, the same request is decided afresh and taken", async () => {
    const w = await world();
    const t = await w.create();
    await w.toMerging(t);
    expect(w.ticket(t).phase).toBe("merging");
    await refused(w, { seats: ["claude", "instinct"] }, "s-1", "merging");
    await w.alarm(); // the merge call
    expect(w.ticket(t).phase).toBe("merged");
    await refused(w, { seats: ["claude", "instinct"] }, "s-1", "no-key");
    await keyed(w);
    expect(await seats(w, { seats: ["claude", "instinct"] }, "s-1")).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
    expect(w.state.factory.seats).toEqual(["claude", "instinct"]);
  });

  test("409 systemic when an invariant refuses the setting: the seats are unchanged and the factory halts", async () => {
    const w = await world();
    await keyed(w);
    w.db.exec(`CREATE TRIGGER refuse_seats BEFORE UPDATE ON factory WHEN NEW.seats != OLD.seats
      BEGIN SELECT RAISE(ABORT, 'refused seats change'); END`);
    expect(await seats(w, { seats: ["claude", "instinct"] })).toEqual({ status: 409, body: { why: "systemic" } });
    expect(w.state.factory).toMatchObject({ seats: ["claude"], halted: true, halt_reason: "invariant" });
  });

  test("200 and the setting is taken while the factory is halted", async () => {
    const w = await world();
    await keyed(w);
    expect((await call(w, "POST", "/factory/halt")).status).toBe(200);
    expect(await seats(w, { seats: ["claude", "instinct"] })).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
    expect(w.state.factory).toMatchObject({ seats: ["claude", "instinct"], halted: true, halt_reason: "owner" });
  });

  test("the same request with the same key gets its first answer; the key with other seats, or used by another command, a 409 that does nothing", async () => {
    const w = await world();
    await keyed(w);
    const first = await seats(w, { seats: ["claude", "instinct"] }, "s-1");
    expect(first.status).toBe(200);
    const events = w.events().length;
    expect(await seats(w, { seats: ["instinct", "claude"] }, "s-1")).toEqual(first);
    expect(await seats(w, { seats: ["claude"] }, "s-1")).toEqual(KEY_USED);
    expect(await seats(w, { seats: ["instinct"] }, "s-1")).toEqual(KEY_USED);
    expect(w.events()).toHaveLength(events);
    expect(w.state.factory.seats).toEqual(["claude", "instinct"]);
    expect((await call(w, "POST", "/factory/halt", { key: "h-1" })).status).toBe(200);
    expect(await seats(w, { seats: ["claude"] }, "h-1")).toEqual(KEY_USED);
    expect(w.state.factory.seats).toEqual(["claude", "instinct"]);
  });
});

describe("the Idempotency-Key", () => {
  test("twice changes state once, and the second gets the first answer", async () => {
    const w = await world();
    const first = await call(w, "POST", "/tickets", { body: { title: "a", body: "b" }, key: "k" });
    const events = w.events().length;
    const again = await call(w, "POST", "/tickets", { body: { title: "a", body: "b" }, key: "k" });
    expect(again).toEqual(first);
    expect(w.events()).toHaveLength(events);
    expect(Object.keys(w.state.tickets)).toEqual(["1"]);
  });

  test("with another body, or on another route, is refused 409 and changes nothing; a new key is taken", async () => {
    const w = await world();
    await call(w, "POST", "/tickets", { body: { title: "a", body: "b" }, key: "k" });
    const before = w.state;
    const events = w.events().length;
    expect(await call(w, "POST", "/tickets", { body: { title: "other", body: "text" }, key: "k" })).toEqual(KEY_USED);
    expect(await call(w, "POST", "/factory/halt", { key: "k" })).toEqual(KEY_USED);
    expect(w.state).toEqual(before);
    expect(w.events()).toHaveLength(events);
    expect(w.state.factory.halted).toBe(false);
    expect((await call(w, "POST", "/factory/halt", { key: "k2" })).status).toBe(200);
    expect(w.state.factory.halted).toBe(true);
  });

  test("sent twice at once with the same body, both in flight, changes state once and answers both alike", async () => {
    const w = await world();
    const [a, b] = await Promise.all([
      call(w, "POST", "/tickets", { body: { title: "a", body: "b" }, key: "k" }),
      call(w, "POST", "/tickets", { body: { title: "a", body: "b" }, key: "k" }),
    ]);
    expect(a.status).toBe(200);
    expect(a).toEqual(b);
    expect(w.events("TicketCreated")).toHaveLength(1);
  });

  test("sent twice at once with two bodies, both in flight, takes the first and refuses the other 409", async () => {
    const w = await world();
    const answers = await Promise.all([
      call(w, "POST", "/tickets", { body: { title: "a", body: "b" }, key: "k" }),
      call(w, "POST", "/tickets", { body: { title: "c", body: "d" }, key: "k" }),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)).toEqual(KEY_USED);
    expect(w.events("TicketCreated")).toHaveLength(1);
  });

  test("of an approve, with the same body for another ticket, is refused 409", async () => {
    const w = await world();
    const [t1, t2] = [await w.create(), await w.create()];
    const body = { spec_hash: w.ticket(t1).spec_hash };
    expect((await call(w, "POST", `/tickets/${t1}/approve`, { body, key: "k" })).status).toBe(200);
    const events = w.events().length;
    expect(await call(w, "POST", `/tickets/${t2}/approve`, { body, key: "k" })).toEqual(KEY_USED);
    expect(w.events()).toHaveLength(events);
    expect(w.ticket(t2).approved).toBe(false);
  });

  test("of a stop, for another ticket, is refused 409", async () => {
    const w = await world();
    const [t1, t2] = [await w.create(), await w.create()];
    await call(w, "POST", `/tickets/${t1}/stop`, { key: "k" });
    const events = w.events().length;
    expect(await call(w, "POST", `/tickets/${t2}/stop`, { key: "k" })).toEqual(KEY_USED);
    expect(w.events()).toHaveLength(events);
  });

  test("of a stop, for an archive of the same ticket, is refused 409", async () => {
    const w = await world();
    const t = await w.create();
    await call(w, "POST", `/tickets/${t}/stop`, { key: "k" });
    const events = w.events().length;
    expect(await call(w, "POST", `/tickets/${t}/archive`, { key: "k" })).toEqual(KEY_USED);
    expect(w.events()).toHaveLength(events);
    expect(w.ticket(t).archived).toBe(false);
  });

  test("of a refused command, with another body, is refused 409; with its own, gets the first refusal", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const first = await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: w.ticket(t).spec_hash }, key: "k" });
    expect(first.body).toMatchObject({ rejected: "not-enabled", why: "phase" });
    const events = w.events().length;
    expect(await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: "other" }, key: "k" })).toEqual(KEY_USED);
    expect(await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: w.ticket(t).spec_hash }, key: "k" })).toEqual(first);
    expect(w.events()).toHaveLength(events);
  });

  test("of a refused command gets the same refusal, even once the command would be taken", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    const first = await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: w.ticket(t).spec_hash }, key: "k" });
    expect(first.body).toMatchObject({ rejected: "not-enabled", why: "phase" });
    await call(w, "POST", `/tickets/${t}/stop`);
    expect(w.ticket(t).phase).toBe("hold");
    const events = w.events().length;
    expect(await call(w, "POST", `/tickets/${t}/approve`, { body: { spec_hash: w.ticket(t).spec_hash }, key: "k" })).toEqual(first);
    expect(w.events()).toHaveLength(events);
    expect(w.ticket(t).phase).toBe("hold");
  });

  test("of a refusal names why as it was then, after the ticket has moved on", async () => {
    const w = await world();
    const t = await w.create();
    await w.toMerging(t);
    const first = await call(w, "POST", `/tickets/${t}/stop`, { key: "k" });
    expect(first.body).toMatchObject({ rejected: "not-enabled", why: "merging" });
    await w.alarm(); // the merge call
    expect(w.ticket(t).phase).toBe("merged");
    expect(await call(w, "POST", `/tickets/${t}/stop`, { key: "k" })).toEqual(first);
  });

  test("of a registration answers the runner registered first", async () => {
    const w = await world();
    const first = await call(w, "POST", "/runners", { body: { name: "mac-2", token_hash: "a".repeat(64) }, key: "k" });
    await call(w, "POST", "/runners", { body: { name: "mac-4", token_hash: "d".repeat(64) }, key: "k4" });
    expect(await call(w, "POST", "/runners", { body: { name: "mac-2", token_hash: "a".repeat(64) }, key: "k" })).toEqual(first);
    expect(first.body.runner).toBe(2);
  });

  test("is the event's dedup, kept apart from the runners' keys", async () => {
    const w = await world();
    await call(w, "POST", "/factory/halt", { key: "report:1:1:1" });
    expect(lastEvent(w).dedup).toBe("owner:report:1:1:1");
  });

  test.each([
    ["missing", null],
    ["empty", ""],
    ["too long", "k".repeat(201)],
    ["with a space", "a b"],
    ["not ASCII", "clé"],
  ])("%s is refused before any event", async (_, key) => {
    const w = await world();
    const before = w.events().length;
    expect((await call(w, "POST", "/tickets", { body: { title: "a", body: "b" }, key })).status).toBe(400);
    expect(w.events()).toHaveLength(before);
  });

  test("of 200 printable characters is taken", async () => {
    const w = await world();
    expect((await call(w, "POST", "/factory/halt", { key: "~".repeat(200) })).status).toBe(200);
  });
});

describe("the SQL, fresh-start and import POSTs need an Idempotency-Key and a JSON content type", () => {
  const KEY = { error: "Idempotency-Key: 1 to 200 printable characters" };
  const TYPE = { error: "content-type: application/json" };
  // `type` null: no content type at all (a string body would otherwise set text/plain).
  async function post(w: World, path: string, key: string | null, type: string | null, headers: Record<string, string> = BEARER) {
    const req = new Request(`http://factory${path}`, { method: "POST", headers, body: "{}" });
    if (key !== null) req.headers.set("idempotency-key", key);
    if (type === null) req.headers.delete("content-type");
    else req.headers.set("content-type", type);
    const res = await owner(w.factory, auth, req);
    return { status: res.status, body: await res.json() };
  }
  const PATHS = ["/factory/sql", "/factory/fresh-start", "/factory/import"];

  test.each(PATHS)("%s: a missing, empty or too long key is refused, then a content type that is not JSON", async (path) => {
    const w = await world();
    for (const key of [null, "", "k".repeat(201)]) expect(await post(w, path, key, "application/json")).toEqual({ status: 400, body: KEY });
    expect(await post(w, path, null, "text/plain")).toEqual({ status: 400, body: KEY });
    expect(await post(w, path, "k", "text/plain")).toEqual({ status: 400, body: TYPE });
    expect(await post(w, path, "k", null)).toEqual({ status: 400, body: TYPE });
    expect(await post(w, path, "k", "application/jsonx")).toEqual({ status: 400, body: TYPE });
  });

  test.each(PATHS)("%s: a good key and application/json, in any case and with parameters, get past both", async (path) => {
    const w = await world();
    for (const type of ["application/json", "application/json; charset=utf-8", "Application/JSON;charset=UTF-8"]) {
      expect(await post(w, path, "k", type)).not.toMatchObject({ body: KEY });
      expect(await post(w, path, "k", type)).not.toMatchObject({ body: TYPE });
    }
  });

  test.each(PATHS)("%s: not signed in and without either header is 401", async (path) => {
    const w = await world();
    expect((await post(w, path, null, null, {})).status).toBe(401);
  });

  test("the GETs need neither header", async () => {
    const w = await world();
    for (const path of ["/factory/fresh-start", "/factory/import?prefix="]) {
      const req = new Request(`http://factory${path}`, { headers: BEARER });
      expect((await owner(w.factory, auth, req)).status).not.toBe(400);
    }
  });
});

describe("a body that is not the command's is refused before any event", () => {
  test.each([
    ["not JSON", "POST", "/tickets", "{"],
    ["an array", "POST", "/tickets", "[]"],
    ["an array where no fields are due", "POST", "/factory/resume", "[]"],
    ["null", "POST", "/tickets", "null"],
    ["missing a field", "POST", "/tickets", JSON.stringify({ title: "a" })],
    ["with an extra field", "POST", "/tickets", JSON.stringify({ title: "a", body: "b", phase: "merged" })],
    ["with a field of another type", "POST", "/tickets", JSON.stringify({ title: "a", body: 1 })],
    ["with a key from Object's prototype", "POST", "/tickets", JSON.stringify({ title: "a", body: "b", toString: "x" })],
    ["with a __proto__ key", "POST", "/tickets", '{"title":"a","body":"b","__proto__":{"x":1}}'],
    ["a version that is not a count", "PUT", "/tickets/1", JSON.stringify({ version: 1.5, title: "a", body: "b" })],
    ["a negative version", "PUT", "/tickets/1", JSON.stringify({ version: -1, title: "a", body: "b" })],
    ["a spec_hash that is not text", "POST", "/tickets/1/approve", JSON.stringify({ spec_hash: null })],
    ["a stop with a body", "POST", "/tickets/1/stop", JSON.stringify({ force: true })],
    ["a note that is not text", "POST", "/factory/halt", JSON.stringify({ note: 5 })],
    ["a halt with another field", "POST", "/factory/halt", JSON.stringify({ reason: "invariant" })],
    ["empty", "POST", "/factory/resume", ""],
    ["a resume unless main is red that is false", "POST", "/factory/resume", JSON.stringify({ unless_red: false })],
    ["a resume unless main is red that is not a flag", "POST", "/factory/resume", JSON.stringify({ unless_red: "true" })],
    ["a resume with another field", "POST", "/factory/resume", JSON.stringify({ unless_red: true, main: "x" })],
    ["a resume of a halt without unless_red", "POST", "/factory/resume", JSON.stringify({ if_halt: 1 })],
    ["a resume of a halt that is no event", "POST", "/factory/resume", JSON.stringify({ unless_red: true, if_halt: 0 })],
    ["a resume of a halt whose number is text", "POST", "/factory/resume", JSON.stringify({ unless_red: true, if_halt: "3" })],
    ["a resume of a halt whose number is not whole", "POST", "/factory/resume", JSON.stringify({ unless_red: true, if_halt: 1.5 })],
    ["a resume of a halt whose number is past the safe integers", "POST", "/factory/resume", JSON.stringify({ unless_red: true, if_halt: 9007199254740992 })],
  ])("%s", async (_, method, path, raw) => {
    const w = await world();
    await w.create();
    const before = w.events().length;
    expect((await call(w, method, path, { raw })).status).toBe(400);
    expect(w.events()).toHaveLength(before);
  });

  test("a body over the limit is refused", async () => {
    const w = await world();
    expect((await call(w, "POST", "/tickets", { raw: JSON.stringify({ title: "a", body: "b".repeat(MAX_BODY) }) })).status).toBe(413);
    expect(w.events("TicketCreated")).toEqual([]);
  });

  test("a body at the limit is read", async () => {
    const w = await world();
    const raw = JSON.stringify({ title: "a", body: "" });
    expect((await call(w, "POST", "/tickets", { raw: raw.replace('""', `"${"b".repeat(MAX_BODY - raw.length)}"`) })).status).toBe(200);
  });

  test.each(["0", "01", "-1", "1e3", "1.0", "x", "9".repeat(16)])("the id %s is no id", async (id) => {
    const w = await world();
    expect((await call(w, "POST", `/tickets/${id}/stop`)).status).toBe(404);
    expect((await call(w, "GET", `/tickets/${id}`)).status).toBe(404);
  });

  test("a command on a path that is not one, or with another method, is refused", async () => {
    const w = await world();
    expect((await call(w, "POST", "/tickets/1")).status).toBe(404);
    expect((await call(w, "PATCH", "/tickets/1")).status).toBe(404);
    expect((await call(w, "POST", "/tickets/1/approve/now")).status).toBe(404);
    expect((await call(w, "DELETE", "/tickets/1")).status).toBe(404);
  });
});

describe("reads", () => {
  // #201: a ticket at the owner whose diff no reading could vouch for shows why, on its waiting line and its fault.
  test("an owner wait on an unverified diff shows its reason and what to do", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t, "a".repeat(40));
    await w.ciPass(t);
    await w.lease(t);
    await w.review(t);
    await w.send("PrObserved", w.sync(t, { owner_lane: true, diff_fp: null, owner_review: null }), "github");
    const waiting = async () => (await call(w, "GET", `/tickets/${t}`)).body.ticket.waiting;
    expect(await waiting()).toEqual({ on: "owner:github-review", detail: null });
    await w.send("FaultRaised", { class: "wait-owner", subject: `T${t}`, detail: { ticket: t, reason: "diff-unverified" } }, "timer");
    expect(await waiting()).toEqual({ on: "owner:github-review", detail: "diff-unverified" });
    const f = (await call(w, "GET", "/faults")).body.faults[0];
    expect(f.action).toMatch(/goes on by itself once GitHub catches up, or after a push/);
  });

  test("a ticket with what it waits on and its events, refused ones too", async () => {
    const w = await world();
    const t = await w.create();
    await call(w, "POST", `/tickets/${t}/stop`);
    await w.approve(t);
    await w.approve(await w.create()); // another ticket's events are not this one's
    const r = await call(w, "GET", `/tickets/${t}`);
    expect(r.status).toBe(200);
    expect(r.body.ticket).toMatchObject({ id: t, phase: "build", waiting: { on: "runner:none-online", detail: null } });
    expect(r.body.events.map((e: any) => [e.kind, e.rejected, e.actions])).toEqual([
      ["TicketCreated", null, []], ["Stopped", "not-enabled", []], ["Approved", null, ["Approve"]],
    ]);
    expect((await call(w, "GET", "/tickets")).body.tickets.map((x: any) => [x.id, x.waiting.on])).toEqual([[t, "runner:none-online"], [t + 1, "runner:none-online"]]);
    expect((await call(w, "GET", `/jobs/${w.ticket(t).job_id}`)).body.job).toMatchObject({ ticket_id: t, kind: "build", state: "queued" });
    expect((await call(w, "GET", "/jobs/9")).status).toBe(404);
    await call(w, "POST", `/tickets/${t + 1}/stop`);
    await call(w, "POST", `/tickets/${t + 1}/archive`);
    expect((await call(w, "GET", "/tickets")).body.tickets.map((x: any) => x.id)).toEqual([t]);
    expect((await call(w, "GET", `/tickets/${t + 1}`)).body.ticket).toMatchObject({ archived: true });
    expect((await call(w, "GET", "/tickets/9")).status).toBe(404);
  });

  // #217: merged tickets are not archived by themselves, so the list keeps the latest few; the page asks
  // for the five events it shows, and for the open faults only.
  test("the list shows live tickets and the latest merged ones; a ticket's events and the faults are read as the page shows them", async () => {
    const w = await world();
    for (let i = 1; i <= 15; i++) {
      w.db.exec(
        "INSERT INTO tickets (title, body, spec_hash, created_seq, phase, phase_seq, pr, pr_number, merge_rec) VALUES ('m', '', 'h', 1, 'merged', ?, 'closed', ?, ?)",
        [100 + i, 900 + i, JSON.stringify({ tested: true, reviewed: true, owner: true, approved: true })],
      );
    }
    const live = await w.create();
    for (let i = 0; i < 7; i++) await call(w, "POST", `/tickets/${live}/stop`);
    const listed = (await call(w, "GET", "/tickets")).body.tickets.map((x: any) => x.id);
    expect(listed).toEqual([...Array.from({ length: 10 }, (_, i) => 6 + i), live]);
    const r = (await call(w, "GET", `/tickets/${live}?events=5`)).body;
    expect([r.events.length, r.events.at(-1).seq, r.has_older_events]).toEqual([5, w.events().at(-1)!.seq, true]);
    for (const bad of ["0", "501", "x"]) expect((await call(w, "GET", `/tickets/${live}?events=${bad}`)).status).toBe(400);
    await w.send("FaultRaised", { class: "stuck", subject: "factory", detail: {} }, "timer");
    await w.send("FaultResolved", { fault: 1 }, "timer");
    await w.send("FaultRaised", { class: "stuck", subject: "factory", detail: {} }, "timer");
    expect((await call(w, "GET", "/faults")).body.faults.map((f: any) => f.id)).toEqual([1, 2]);
    expect((await call(w, "GET", "/faults?open=1")).body.faults.map((f: any) => f.id)).toEqual([2]);
  });

  test("a runner seen in the last two minutes is online", async () => {
    const w = await world();
    const t = await w.create();
    await w.approve(t);
    w.factory.seen(1);
    const on = async () => (await call(w, "GET", `/tickets/${t}`)).body.ticket.waiting.on;
    expect(await on()).toBe("runner:busy");
    w.clock.advance(119_999);
    expect(await on()).toBe("runner:busy");
    w.clock.advance(1);
    expect(await on()).toBe("runner:none-online");
    w.factory.seen(1);
    await w.send("RunnerDisabled", { runner: 1 });
    expect(await on()).toBe("runner:none-online");
  });

  test("a job that only paused runners may take waits on runner:paused, naming them, seen or not; halted, on owner:resume (T302)", async () => {
    const w = await new World().start(0);
    w.clock.t = NOW;
    for (const [name, digit] of [["mac", "a"], ["devin", "b"]] as const) {
      expect((await call(w, "POST", "/runners", { body: { name, token_hash: digit.repeat(64) } })).status).toBe(200);
    }
    const [mac, devin] = [1, 2];
    const t = await w.create();
    await w.approve(t);
    const pause = async (name: string, paused: boolean) => expect((await call(w, "PUT", `/runners/${name}`, { body: { paused } })).status).toBe(200);
    const waiting = async () => {
      const one = (await call(w, "GET", `/tickets/${t}`)).body.ticket.waiting;
      const listed = (await call(w, "GET", "/tickets")).body.tickets.find((x: any) => x.id === t).waiting;
      const day = (await call(w, "GET", "/day")).body.tickets.find((x: any) => x.id === t).waiting;
      expect([listed, day]).toEqual([one, one]);
      return one;
    };
    w.factory.seen(mac);
    w.factory.seen(devin);
    await pause("mac", true);
    expect(await waiting()).toEqual({ on: "runner:busy", detail: null });
    await pause("devin", true);
    expect(await waiting()).toEqual({ on: "runner:paused", detail: "mac, devin" });
    w.clock.advance(120_000);
    expect(await waiting()).toEqual({ on: "runner:paused", detail: "mac, devin" });

    expect((await call(w, "POST", "/factory/halt")).status).toBe(200);
    expect(await waiting()).toEqual({ on: "owner:resume", detail: w.state.factory.halt_reason });
    expect((await call(w, "POST", "/factory/resume")).status).toBe(200);

    await pause("mac", false);
    expect(await waiting()).toEqual({ on: "runner:none-online", detail: null });

    // mac builds, then is paused again: it may not review its own change, so the review waits on devin alone.
    await w.lease(t, mac);
    await w.push(t);
    await w.ciPass(t);
    expect(w.state.jobs[w.ticket(t).job_id!]).toMatchObject({ kind: "review", state: "queued" });
    w.factory.seen(mac);
    await pause("mac", true);
    expect(await waiting()).toEqual({ on: "runner:paused", detail: "devin" });
    await pause("devin", false);
    expect(await waiting()).toEqual({ on: "runner:busy", detail: null });
  });

  test.each(["token-leak", "builds-failing"] as const)("a runner held by %s: the row and /day's summary name the same runners, or the row says the alarm holds it (T325)", async (cls) => {
    const w = await new World().start(0);
    w.clock.t = NOW;
    for (const [name, digit] of [["mac", "a"], ["devin", "b"]] as const) {
      expect((await call(w, "POST", "/runners", { body: { name, token_hash: digit.repeat(64) } })).status).toBe(200);
    }
    const [mac, devin] = [1, 2];
    const t = await w.create();
    await w.approve(t);
    w.factory.seen(mac);
    w.factory.seen(devin);
    const pause = async (name: string, paused: boolean) => expect((await call(w, "PUT", `/runners/${name}`, { body: { paused } })).status).toBe(200);
    const read = async () => {
      const one = (await call(w, "GET", `/tickets/${t}`)).body.ticket.waiting;
      const listed = (await call(w, "GET", "/tickets")).body.tickets.find((x: any) => x.id === t).waiting;
      const day = (await call(w, "GET", "/day")).body;
      expect([listed, day.tickets.find((x: any) => x.id === t).waiting]).toEqual([one, one]);
      return {
        waiting: one, on: day.pauses?.waiting ?? null,
        tickets_waiting: Object.fromEntries(day.runners.map((r: { name: string; tickets_waiting?: number }) => [r.name, r.tickets_waiting])),
      };
    };

    // devin held by the alarm, mac free: the ticket waits for mac to come back by itself.
    expect((await w.send("FaultRaised", { class: cls, subject: `R${devin}`, detail: { runner: devin } }, "timer")).rejected).toBeNull();
    expect(await read()).toEqual({ waiting: { on: "runner:busy", detail: null }, on: null, tickets_waiting: { mac: undefined, devin: undefined } });

    // mac paused: its unpause frees the ticket, and both readings say so.
    await pause("mac", true);
    expect(await read()).toEqual({ waiting: { on: "runner:paused", detail: "mac" }, on: "1 ticket waits on mac.", tickets_waiting: { mac: 1, devin: undefined } });

    // devin paused too: its unpause frees nothing, while the alarm holds it.
    await pause("devin", true);
    expect(await read()).toEqual({ waiting: { on: "runner:paused", detail: "mac" }, on: "1 ticket waits on mac.", tickets_waiting: { mac: 1, devin: 0 } });

    // mac, now free, disabled: the alarm holds every runner that may take the ticket. No pause of the owner's is waited on.
    await pause("mac", false);
    expect((await w.send("RunnerDisabled", { runner: mac })).rejected).toBeNull();
    expect(await read()).toEqual({ waiting: { on: "runner:paused", detail: "devin, by an open alarm" }, on: null, tickets_waiting: { devin: 0 } });

    // The alarm acknowledged: devin's unpause frees the ticket.
    expect((await call(w, "POST", `/faults/${Object.values(w.state.faults).find((f) => f.class === cls)!.id}/ack`)).status).toBe(200);
    expect(await read()).toEqual({ waiting: { on: "runner:paused", detail: "devin" }, on: "1 ticket waits on devin.", tickets_waiting: { devin: 1 } });
  });

  test("a review waits for the reviewer outside alone; with Claude's job made after it, for that job (T206)", async () => {
    const w = await world();
    expect((await w.send("RunnerRegistered", { name: "instinct", token_hash: "e".repeat(64), can: ["review:instinct"] })).rejected).toBeNull();
    expect((await w.send("SeatsSet", { seats: ["instinct"] })).rejected).toBeNull();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t, 1);
    await w.push(t);
    await w.ciPass(t);
    const waiting = async () => {
      const one = (await call(w, "GET", `/tickets/${t}`)).body.ticket.waiting;
      const listed = (await call(w, "GET", "/tickets")).body.tickets.find((x: any) => x.id === t).waiting;
      expect(listed).toEqual(one);
      return one;
    };
    const outside = w.ticket(t).job_id!;
    expect(w.ticket(t)).toMatchObject({ phase: "review", rev_open: ["instinct"] });
    expect(w.state.jobs[outside]).toMatchObject({ seat: "instinct", state: "queued" });
    expect(await waiting()).toEqual({ on: "reviewer:outside", detail: "instinct" });

    // The seat claude turned on later: the outside job stays the ticket's oldest, and the wait is told of Claude's.
    expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
    expect(w.ticket(t)).toMatchObject({ phase: "review", rev_open: ["claude", "instinct"], job_id: outside });
    expect(await waiting()).toEqual({ on: "runner:none-online", detail: null });
    w.factory.seen(1);
    expect(await waiting()).toEqual({ on: "runner:busy", detail: null });
    const claude = Object.values(w.state.jobs).find((j) => j.ticket_id === t && j.seat === "claude")!;
    const runner = await w.reviewer(t);
    const lease = { job: claude.id, runner, token: w.state.factory.next_token, head_at_lease: w.ticket(t).head_sha, main_sha: w.state.factory.main_sha };
    expect((await w.send("LeaseGranted", lease, `runner:${runner}`)).rejected).toBeNull();
    expect(w.ticket(t).job_id).toBe(outside);
    expect(await waiting()).toEqual({ on: "job:running", detail: null });
  });

  test("two tickets, the outside jobs made first, one Claude job leased and one queued: each says its own (T206)", async () => {
    const w = await world();
    expect((await w.send("RunnerRegistered", { name: "instinct", token_hash: "e".repeat(64), can: ["review:instinct"] })).rejected).toBeNull();
    expect((await w.send("SeatsSet", { seats: ["instinct"] })).rejected).toBeNull();
    const ts = [await w.create(), await w.create()];
    for (const t of ts) {
      await w.approve(t);
      await w.lease(t, 1);
      await w.push(t);
      await w.ciPass(t);
      expect(w.ticket(t)).toMatchObject({ phase: "review", rev_open: ["instinct"] });
    }
    expect((await w.send("SeatsSet", { seats: ["claude", "instinct"] })).rejected).toBeNull();
    const claude = (t: number) => Object.values(w.state.jobs).find((j) => j.ticket_id === t && j.seat === "claude")!;
    const runner = await w.reviewer(ts[1]!);
    const lease = { job: claude(ts[1]!).id, runner, token: w.state.factory.next_token, head_at_lease: w.ticket(ts[1]!).head_sha, main_sha: w.state.factory.main_sha };
    expect((await w.send("LeaseGranted", lease, `runner:${runner}`)).rejected).toBeNull();
    expect(ts.map((t) => [w.state.jobs[w.ticket(t).job_id!]!.seat, claude(t).state])).toEqual([["instinct", "queued"], ["instinct", "leased"]]);
    w.factory.seen(1);
    const listed = (await call(w, "GET", "/tickets")).body.tickets;
    expect(ts.map((t) => listed.find((x: any) => x.id === t).waiting)).toEqual([{ on: "runner:busy", detail: null }, { on: "job:running", detail: null }]);
  });

  test("the factory, the faults, and the events after a seq, a page at a time", async () => {
    const w = await world();
    await w.send("FaultRaised", { class: "stuck", subject: "factory", detail: {} }, "timer");
    expect((await call(w, "GET", "/factory")).body.factory).toMatchObject({ id: 1, halted: false });
    expect((await call(w, "GET", "/faults")).body.faults).toMatchObject([{ id: 1, class: "stuck" }]);
    // One command, then 599 copies of its event straight into the log: this is a test of the read, and 600 commands
    // could take longer than the test's 5 s on a busy machine.
    await call(w, "POST", "/factory/resume");
    w.db.exec(`INSERT INTO events (ts, kind, actor, payload, actions, config_hash)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 599)
      SELECT ts, kind, actor, payload, actions, config_hash FROM n, (SELECT * FROM events ORDER BY seq DESC LIMIT 1)`);
    const page = (await call(w, "GET", "/events?after=1")).body.events;
    expect(page).toHaveLength(500);
    expect(page[0].seq).toBe(2);
    expect((await call(w, "GET", "/events")).body.events[0].seq).toBe(1);
    const last = (await call(w, "GET", `/events?after=${page.at(-1).seq}`)).body.events;
    expect(last.at(-1).seq).toBe(w.events().length);
    for (const after of ["-1", "x", "1.5", "01"]) expect((await call(w, "GET", `/events?after=${after}`)).status).toBe(400);
  });

  test("GET /day gives each open ticket its pull request's number, or null before it has one (T219)", async () => {
    const w = await world();
    const [built, plain] = [await w.create(), await w.create()];
    await w.approve(built);
    await w.lease(built);
    await w.push(built);
    expect(w.ticket(built).pr_number).toBe(50 + built);
    const tickets = (await call(w, "GET", "/day")).body.tickets.map((t: any) => [t.id, t.pr]);
    expect(tickets).toEqual([[built, 50 + built], [plain, null]]);
  });

  test("the factory's read names the repository, for the status page's links to pull requests", async () => {
    const w = await world();
    expect((await call(w, "GET", "/factory")).body.repo).toBe(ENV.config.repo.name);
    expect(ENV.config.repo.name).toMatch(/^[\w.-]+\/[\w.-]+$/);
  });

  test("a new factory's read has the doctor's door, shut by the owner's switch, with the whole day's proposals left", async () => {
    const w = await world();
    expect((await call(w, "GET", "/factory")).body.door).toEqual({ open: false, why: "door-closed", proposals_a_day: CAP, proposals_left: CAP, checking: 0, building: 0 });
  });

  // T304: what the settings page shows. Ten different numbers, so that no figure is read for another.
  test("the factory's read has the limits it runs with: the config's eight and the code's instinct wait; the proposals a day are the door's", async () => {
    const config = {
      ...ENV.config,
      limits: { build: { wall_s: 1001 }, review: { wall_s: 1002 }, diff: { max_files: 3, max_bytes: 4004 } },
      budgets: { max_work: 5, max_env: 6 },
      timers: { ...ENV.config.timers, stuck_s: 1007, no_runner_s: 1008 },
    };
    expect(OUTSIDE_WAIT_MS).toBe(1_200_000);
    expect(limitsOf(config)).toEqual({
      build_s: 1001, review_s: 1002, max_files: 3, max_bytes: 4004, max_work: 5, max_env: 6,
      stuck_s: 1007, no_runner_s: 1008, outside_s: 1200,
    });
    const w = await world();
    const { limits } = (await call(w, "GET", "/factory")).body;
    expect(limits).toEqual(limitsOf(ENV.config));
    const c = ENV.config;
    expect(limits).toEqual({
      build_s: c.limits.build.wall_s, review_s: c.limits.review.wall_s, max_files: c.limits.diff.max_files, max_bytes: c.limits.diff.max_bytes,
      max_work: c.budgets.max_work, max_env: c.budgets.max_env, stuck_s: c.timers.stuck_s, no_runner_s: c.timers.no_runner_s,
      outside_s: OUTSIDE_WAIT_MS / 1000,
    });
    expect(limits).not.toHaveProperty("proposals_a_day");
    // The owner's number is the door's, and moves with it.
    expect((await call(w, "POST", "/factory/door", { body: { proposals_a_day: 9 } })).status).toBe(200);
    const after = (await call(w, "GET", "/factory")).body;
    expect([after.door.proposals_a_day, after.limits]).toEqual([9, limits]);
  });

  test("GET /factory shows server commit and runner commits together in one read without credentials (#203)", async () => {
    const serverCommit = "a".repeat(40);
    const runnerCommit = "b".repeat(40);
    const w = await new World(undefined, serverCommit).start(1);
    w.factory.seen(1, runnerCommit);
    const body = (await call(w, "GET", "/factory")).body;
    expect(body.commit).toBe(serverCommit);
    expect(body.runners).toEqual([
      expect.objectContaining({ id: 1, name: "r1", enabled: true, version: runnerCommit }),
    ]);
    expect(body.runners[0]).not.toHaveProperty("token_hash");
  });

  test("a read changes nothing", async () => {
    const w = await world();
    await w.create();
    const before = w.state;
    const events = w.events().length;
    for (const path of ["/tickets", "/tickets/1", "/jobs/1", "/factory", "/faults", "/events", "/metrics", "/healthz"]) await call(w, "GET", path);
    expect(w.state).toEqual(before);
    expect(w.events()).toHaveLength(events);
  });

  test("GET /tickets/:id returns the newest EVENTS_PAGE events in ascending order and marks has_older_events (#100)", async () => {
    const w = await world();
    const t = await w.create();
    const initial = (await call(w, "GET", `/tickets/${t}`)).body;
    expect(initial.has_older_events).toBe(false);

    // Push the ticket past 500 events (525 total: 1 TicketCreated + 524 TicketEdited).
    for (let i = 1; i <= 524; i++) {
      await w.send("TicketEdited", { ticket: t, version: i, title: `T${i}`, body: "" });
    }
    const total = w.events().filter((e) => e.ticket_id === t);
    expect(total).toHaveLength(525);

    const res = (await call(w, "GET", `/tickets/${t}`)).body;
    expect(res.has_older_events).toBe(true);
    expect(res.events).toHaveLength(500);
    // Newest 500 events, in ascending seq order.
    expect(res.events[0].seq).toBe(total[25]!.seq);
    expect(res.events.at(-1).seq).toBe(total.at(-1)!.seq);
    for (let i = 1; i < res.events.length; i++) {
      expect(res.events[i].seq).toBeGreaterThan(res.events[i - 1].seq);
    }
  });

  test("GET /tickets orders recent merges by phase_seq and uses listed + recent_merged indexes with no table scan (#227)", async () => {
    const w = await world();
    // Create ticket 1 first, then tickets 2..13, and merge 2..13 BEFORE merging ticket 1 last.
    const lateOld = await w.create();
    const others: number[] = [];
    for (let i = 0; i < 12; i++) others.push(await w.create());
    const liveIdle = await w.create();
    const archivedMerged = await w.create();

    const mergeTicket = async (id: number) => {
      await w.toMerging(id);
      await w.alarm();
      expect(w.ticket(id).phase).toBe("merged");
    };
    for (const id of others) await mergeTicket(id);
    await mergeTicket(archivedMerged);
    expect((await call(w, "POST", `/tickets/${archivedMerged}/archive`)).status).toBe(200);
    // Ticket 1 (lowest id) merges LAST (highest phase_seq).
    await mergeTicket(lateOld);

    const res = await call(w, "GET", "/tickets");
    expect(res.status).toBe(200);
    const ids = (res.body.tickets as { id: number }[]).map((t) => t.id);
    // Live idle ticket + 10 most recently merged (lateOld + the last 9 of `others`), excluding archivedMerged and the earliest 3 of `others`.
    expect(ids).toContain(liveIdle);
    expect(ids).toContain(lateOld);
    expect(ids).not.toContain(archivedMerged);
    expect(ids).not.toContain(others[0]);
    expect(ids).not.toContain(others[1]);
    expect(ids).not.toContain(others[2]);
    expect(ids).toHaveLength(11);

    // Query plan check: both branches use their partial covering indexes, with no table scan of tickets;
    // dropping either index makes the check fail.
    const query = `SELECT * FROM tickets WHERE id IN (SELECT id FROM tickets WHERE archived = 0 AND phase != 'merged'
      UNION ALL SELECT id FROM (SELECT id FROM tickets WHERE archived = 0 AND phase = 'merged' ORDER BY phase_seq DESC LIMIT 10))`;
    const plan = () => w.db.exec(`EXPLAIN QUERY PLAN ${query}`).map((r) => r.detail as string);
    expect(plan().some((d) => /^SCAN tickets$/.test(d))).toBe(false);
    expect(plan().some((d) => /USING (?:COVERING )?INDEX listed\b/.test(d))).toBe(true);
    expect(plan().some((d) => /USING (?:COVERING )?INDEX recent_merged\b/.test(d))).toBe(true);

    w.db.exec("DROP INDEX listed");
    expect(plan().some((d) => /USING (?:COVERING )?INDEX listed\b/.test(d))).toBe(false);
    w.db.exec("DROP INDEX recent_merged");
    expect(plan().some((d) => /USING (?:COVERING )?INDEX recent_merged\b/.test(d))).toBe(false);
  });

  // T87: the last day from the event log, in two reads by index: the walk back by `seq` stops at the first
  // event older than the window, and the timelines are read through `ticket_events`. T92: the faults by key.
  test("GET /metrics answers the last day, walking events back only to the window, with no SCAN events or faults", async () => {
    const inner = memory();
    const seen: [string, readonly SqlValue[]][] = [];
    let log = false;
    const w = await new World({ ...inner, exec: (q, p = []) => (log && seen.push([q, p]), inner.exec(q, p)) } satisfies Sql).start(1);
    w.clock.t = NOW - WINDOW_MS - 3_600_000;
    const early = await w.create(); // began before the window
    await w.approve(early);
    // T92: a fault raised before the window, acknowledged in it, is left out of the alerts.
    const fault = (n: number) => w.send("FaultRaised", { class: "effect-failed", subject: `effect:${n}`, detail: {} }, "timer");
    await fault(1);
    const filler = (n: number, ts: number) => w.db.exec(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})
       INSERT INTO events (ts, kind, actor, payload, config_hash) SELECT ?, 'MainObserved', 'github', '{}', 'c' FROM n`, [ts]);
    filler(1_200, w.clock.now());
    w.clock.t = NOW;
    filler(600, NOW);
    const t = await w.create();
    // T90: the build reports usage, the review none; both are read in the timelines' read.
    const usage = { input: 1_000, output: 2_000, cache_read: 1_000_000, cache_write: 10_000, turns: 30 };
    const send = w.send.bind(w);
    w.send = ((kind: string, payload: any, actor?: string) =>
      send(kind as any, kind === "JobReported" && "pushed" in payload.result ? { ...payload, result: { ...payload.result, usage } } : payload, actor)) as typeof w.send;
    await w.toMerging(t);
    await w.alarm();
    expect(w.ticket(t).phase).toBe("merged");
    await call(w, "POST", `/tickets/${early}/stop`);
    // T92: in the window, a fault acknowledged about ten minutes after it was raised, one resolved without
    // acknowledgement, and one still open, beside the world's own open no-runner and stuck faults; the fault
    // raised before the window is acknowledged in it.
    const faultId = (n: number) => w.db.exec("SELECT id FROM faults WHERE subject = ?", [`effect:${n}`])[0]!.id as number;
    await fault(2);
    await fault(3);
    await fault(4);
    w.clock.t += 600_000;
    expect((await call(w, "POST", `/faults/${faultId(1)}/ack`)).status).toBe(200);
    expect((await call(w, "POST", `/faults/${faultId(2)}/ack`)).status).toBe(200);
    await w.send("FaultResolved", { fault: faultId(3) }, "timer");
    log = true;
    const r = await call(w, "GET", "/metrics");
    log = false;
    expect(r.status).toBe(200);
    expect(r.body.window).toEqual({ from: w.clock.now() - WINDOW_MS, to: w.clock.now() });
    expect(r.body.tickets.map((x: any) => [x.id, x.title, x.outcome])).toEqual([[early, `t${early}`, "in_flight"], [t, `t${t}`, "merged"]]);
    const merged = r.body.tickets[1];
    expect(Object.values(merged.time).reduce((a: number, b: any) => a + b, 0)).toBe(merged.cycle_ms);
    expect(merged.time.owner).toBe(0);
    expect(r.body.counts).toEqual({ merged: 1, parked: {}, in_flight: 1 });
    expect(r.body.totals.unattended_merges).toBe(1);
    // At the config's list price of its build model, in millionths of a dollar per million tokens.
    const price = ENV.config.prices[ENV.config.models.build]!;
    const usd = (usage.input * price.input + usage.output * price.output + usage.cache_read * price.cache_read + usage.cache_write * price.cache_write) / 1e12;
    const { input, output, cache_read, cache_write, turns } = usage;
    expect(merged).toMatchObject({ tokens: { input, output, cache_read, cache_write }, turns, jobs_without_usage: 1 });
    expect(merged.cost_usd).toBeCloseTo(usd, 12);
    expect(r.body.tickets[0]).toMatchObject({ cost_usd: 0, jobs_without_usage: 0 });
    expect(r.body.totals.cost_per_merge).toEqual({ median: merged.cost_usd, max: merged.cost_usd, n: 1 });
    expect(r.body.totals).toMatchObject({ cost_total_usd: merged.cost_usd, jobs_without_usage: 1 });
    const [ack] = w.db.exec("SELECT a.ts - r.ts AS ms FROM faults f JOIN events r ON r.seq = f.raised_seq JOIN events a ON a.seq = f.acked_seq WHERE f.id = ?", [faultId(2)]);
    expect(ack!.ms).toBeGreaterThanOrEqual(600_000);
    expect(r.body.alerts).toEqual({
      raised: { count: 5, by_class: { "effect-failed": 3, "no-runner": 1, stuck: 1 } },
      acknowledged: 1,
      time_to_ack: { median_ms: ack!.ms, max_ms: ack!.ms, n: 1 },
      resolved_without_ack: 1,
      open: 3,
    });
    // Two pages of the walk reach the first event older than the window; then one read of the timelines,
    // one page of faults back to the first raised before the window, and one read of their events' timestamps.
    const walks = seen.filter(([q]) => /FROM events WHERE seq < \?/.test(q));
    const timelines = seen.filter(([q]) => /FROM events WHERE ticket_id IN/.test(q));
    const faults = seen.filter(([q]) => /FROM faults WHERE id < \?/.test(q));
    const stamps = seen.filter(([q]) => /FROM events WHERE seq IN/.test(q));
    expect([walks.length, timelines.length, faults.length, stamps.length, seen.length]).toEqual([2, 1, 1, 1, 5]);
    const before = w.db.exec("SELECT raised_seq, acked_seq FROM faults WHERE id = ?", [faultId(1)])[0]!;
    const read = JSON.parse(stamps[0]![1][0] as string) as number[];
    expect([read.includes(before.raised_seq as number), read.includes(before.acked_seq as number)]).toEqual([false, false]);
    const plans = seen.flatMap(([q, p]) => w.db.exec(`EXPLAIN QUERY PLAN ${q}`, p).map((d) => d.detail as string));
    expect(plans.filter((d) => /^SCAN (events|faults)\b/.test(d))).toEqual([]);
    expect(plans.some((d) => /^SEARCH faults USING INTEGER PRIMARY KEY/.test(d))).toBe(true);
    expect(plans.some((d) => /^SEARCH events USING INTEGER PRIMARY KEY/.test(d))).toBe(true);
    expect(plans.some((d) => /^SEARCH events USING (?:COVERING )?INDEX ticket_events\b/.test(d))).toBe(true);
  });
});

// T305: when the owner last set each switch, for the settings page, found by the keys of his commands.
describe("GET /factory says when each switch was last set (T305)", () => {
  const switched = async (w: World) => (await call(w, "GET", "/factory")).body.switched;
  const at = async (w: World, t: number, method: string, path: string, body: unknown = {}) => {
    w.clock.t = t;
    return call(w, method, path, { body });
  };
  const keyed = async (w: World) => {
    expect((await call(w, "POST", "/runners", { body: { name: "instinct", token_hash: "b".repeat(64), can: ["review:instinct"] } })).status).toBe(200);
  };

  test("none set in a new factory; then each command taken gives its own time, and a halt its own until a resume", async () => {
    const w = await world();
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: null, halted: null });
    await keyed(w);
    expect((await at(w, NOW + 1000, "POST", "/factory/seats", { seats: ["claude", "instinct"] })).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: NOW + 1000, door: null, proposals: null, resumed: null, halted: null });
    expect((await at(w, NOW + 2000, "POST", "/factory/door", { open: true })).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: NOW + 1000, door: NOW + 2000, proposals: null, resumed: null, halted: null });
    expect((await at(w, NOW + 3000, "POST", "/factory/halt")).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: NOW + 1000, door: NOW + 2000, proposals: null, resumed: null, halted: NOW + 3000 });
    expect((await at(w, NOW + 4000, "POST", "/factory/resume")).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: NOW + 1000, door: NOW + 2000, proposals: null, resumed: NOW + 4000, halted: null });
    // The latest of each kind.
    expect((await at(w, NOW + 5000, "POST", "/factory/seats", { seats: ["claude"] })).status).toBe(200);
    expect((await at(w, NOW + 6000, "POST", "/factory/door", { open: false })).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: NOW + 5000, door: NOW + 6000, proposals: null, resumed: NOW + 4000, halted: null });
  });

  test("a refused command, and a halt of a halted factory, change nothing", async () => {
    const w = await world();
    // Each refused: the door is shut already, the factory is not halted, the seats are so already, and no key for instinct.
    expect((await at(w, NOW + 1000, "POST", "/factory/door", { open: false })).status).toBe(409);
    expect(w.events().at(-1)).toMatchObject({ kind: "DoorSet", rejected: expect.any(String) });
    expect((await at(w, NOW + 2000, "POST", "/factory/resume")).status).toBe(409);
    expect(w.events().at(-1)).toMatchObject({ kind: "Resumed", rejected: expect.any(String) });
    expect((await at(w, NOW + 3000, "POST", "/factory/seats", { seats: ["claude"] })).status).toBe(409);
    expect((await at(w, NOW + 4000, "POST", "/factory/seats", { seats: ["claude", "instinct"] })).status).toBe(409);
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: null, halted: null });
    expect((await at(w, NOW + 5000, "POST", "/factory/door", { open: true })).status).toBe(200);
    expect((await at(w, NOW + 6000, "POST", "/factory/door", { open: true })).status).toBe(409);
    expect((await at(w, NOW + 7000, "POST", "/factory/halt")).status).toBe(200);
    expect((await at(w, NOW + 8000, "POST", "/factory/halt")).body.already).toBeDefined();
    expect(await switched(w)).toEqual({ seats: null, door: NOW + 5000, proposals: null, resumed: null, halted: NOW + 7000 });
  });

  test("the number of proposals a day has its own time: the switch's is the switch's alone, and a refused one moves neither (T328)", async () => {
    const w = await world();
    expect((await at(w, NOW + 1000, "POST", "/factory/door", { proposals_a_day: 6 })).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: NOW + 1000, resumed: null, halted: null });
    expect((await at(w, NOW + 2000, "POST", "/factory/door", { open: true })).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: null, door: NOW + 2000, proposals: NOW + 1000, resumed: null, halted: null });
    expect((await at(w, NOW + 3000, "POST", "/factory/door", { proposals_a_day: 2 })).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: null, door: NOW + 2000, proposals: NOW + 3000, resumed: null, halted: null });
    expect((await at(w, NOW + 4000, "POST", "/factory/door", { proposals_a_day: 2 })).status).toBe(409);
    expect(w.events().at(-1)).toMatchObject({ kind: "DoorSet", rejected: expect.any(String) });
    expect((await at(w, NOW + 5000, "POST", "/factory/door", { open: true })).status).toBe(409);
    expect(await switched(w)).toEqual({ seats: null, door: NOW + 2000, proposals: NOW + 3000, resumed: null, halted: null });
  });

  test("the factory's own halt has its time, the owner's halt of it makes it his from then on, and a third halt changes nothing", async () => {
    const w = await world();
    w.clock.t = NOW;
    await w.send("Halted", { reason: "baseline", note: null }, "github");
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline" });
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: null, halted: NOW + 1000 });
    expect((await at(w, NOW + 5000, "POST", "/factory/halt")).status).toBe(200);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: lastEvent(w).seq });
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: null, halted: NOW + 5000 });
    const before = w.state.factory;
    expect((await at(w, NOW + 9000, "POST", "/factory/halt")).status).toBe(200);
    expect(w.state.factory).toEqual(before);
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: null, halted: NOW + 5000 });
  });

  test("POST /factory/resume {unless_red}: red, it ends nothing, says so and gives no time of a resume; not red, it resumes; only the owner's halt (T416)", async () => {
    const w = await world();
    const HALTED = "main is red: the factory stays halted, and resumes by itself once main is green";
    const unlessRed = (t: number, key?: string) => {
      w.clock.t = t;
      return call(w, "POST", "/factory/resume", { body: { unless_red: true }, ...(key === undefined ? {} : { key }) });
    };
    const refusedNow = async (t: number) => {
      const before = w.state.factory;
      expect((await unlessRed(t)).status).toBe(409);
      expect(lastEvent(w)).toMatchObject({ kind: "Resumed", payload: { unless_red: true }, rejected: "not-enabled", actions: [] });
      expect(w.state.factory).toEqual(before);
    };
    await refusedNow(NOW + 1000); // not halted
    await w.send("MainObserved", { main_sha: sha("m1"), ci: "fail" }, "github");
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", main_red: true });
    await refusedNow(NOW + 10_000); // a red main's halt
    // The owner's halt over a red main is handed to it, from this event.
    expect((await at(w, NOW + 20_000, "POST", "/factory/halt")).status).toBe(200);
    const r = await unlessRed(NOW + 30_000, "unless-red");
    const seq = lastEvent(w).seq;
    expect(r).toEqual({ status: 200, body: { seq, halted: HALTED } });
    expect(lastEvent(w)).toMatchObject({ kind: "Resumed", actor: "owner:cli", payload: { unless_red: true }, rejected: null, actions: [] });
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", halt_seq: seq });
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: null, halted: NOW + 30_000 });
    // Read back from its event: the same key gets the same answer, and nothing more is logged.
    expect(await unlessRed(NOW + 31_000, "unless-red")).toEqual(r);
    expect(lastEvent(w).seq).toBe(seq);
    // A new commit whose checks still run: main is still red.
    await w.send("MainObserved", { main_sha: sha("m2"), ci: "pending" }, "github");
    expect(w.state.factory).toMatchObject({ baseline: "unknown", main_red: true });
    expect((await at(w, NOW + 40_000, "POST", "/factory/halt")).status).toBe(200);
    expect((await unlessRed(NOW + 50_000)).body).toEqual({ seq: lastEvent(w).seq, halted: HALTED });
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline" });
    // Main green: the owner's halt ends, as with an empty body, and gives its time.
    await w.send("MainObserved", { main_sha: sha("m2"), ci: "pass" }, "github");
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", main_red: false }); // only a reading in the alarm's turn resumes
    expect((await at(w, NOW + 60_000, "POST", "/factory/halt")).status).toBe(200);
    expect(await unlessRed(NOW + 70_000)).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
    expect(lastEvent(w)).toMatchObject({ rejected: null, actions: ["Resume"] });
    expect(w.state.factory).toMatchObject({ halted: false, halt_reason: null, halt_seq: null });
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: NOW + 70_000, halted: null });
    // An empty body ends any halt, a red main's too.
    await w.send("MainObserved", { main_sha: sha("m3"), ci: "fail" }, "github");
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline" });
    expect(await at(w, NOW + 75_000, "POST", "/factory/resume")).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
    expect(lastEvent(w)).toMatchObject({ payload: {}, rejected: null, actions: ["Resume"] });
    expect(w.state.factory).toMatchObject({ halted: false, main_red: true });
    // An invariant's halt: refused.
    await w.send("InvariantViolated", { invariant: "OneJob", ticket: null, event: 1 }, "server");
    await refusedNow(NOW + 80_000);
  });

  test("POST /factory/resume {unless_red, if_halt}: a rollout's resume ends the halt its event made, and not once the owner has set one (T418)", async () => {
    const HALTED = "main is red: the factory stays halted, and resumes by itself once main is green";
    const halt = async (w: World) => {
      expect((await call(w, "POST", "/factory/halt")).status).toBe(200);
      return lastEvent(w).seq;
    };
    const ends = (w: World, seq: number, key?: string) =>
      call(w, "POST", "/factory/resume", { body: { unless_red: true, if_halt: seq }, ...(key === undefined ? {} : { key }) });
    // Refused before any event: nothing is logged, and the factory is as it was.
    const refused = async (w: World, seq: number) => {
      const before = [w.events().length, w.state.factory];
      expect(await ends(w, seq)).toEqual({ status: 409, body: { why: "halted-since" } });
      expect([w.events().length, w.state.factory]).toEqual(before);
    };

    // Alone, it resumes, and its event names the halt. A repeat gets its first answer, though nothing is halted now.
    let w = await world();
    let rollout = await halt(w);
    const r = await ends(w, rollout, "rollout-ends");
    expect(r).toEqual({ status: 200, body: { seq: lastEvent(w).seq } });
    expect(lastEvent(w)).toMatchObject({ kind: "Resumed", actor: "owner:cli", payload: { unless_red: true, if_halt: rollout }, rejected: null, actions: ["Resume"] });
    expect(w.state.factory).toMatchObject({ halted: false, halt_reason: null, halt_seq: null });
    const seq = lastEvent(w).seq;
    expect(await ends(w, rollout, "rollout-ends")).toEqual(r);
    expect(lastEvent(w).seq).toBe(seq);

    // The owner's Halt after it changes nothing in the factory, and the rollout's resume is refused; his own ends it.
    w = await world();
    rollout = await halt(w);
    await halt(w);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: rollout });
    await refused(w, rollout);
    expect((await call(w, "POST", "/factory/resume", { body: { unless_red: true } })).status).toBe(200);
    expect(w.state.factory.halted).toBe(false);

    // The owner's Halt before it: the halt in force is his, from his event.
    w = await world();
    const his = await halt(w);
    rollout = await halt(w);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: his });
    await refused(w, rollout);

    // Over a red main, alone: the rollout's halt took over the red main's, and its resume hands it back. A repeat gets
    // its first answer, though the owner has set a Halt since.
    w = await world();
    await w.send("MainObserved", { main_sha: sha("m1"), ci: "fail" }, "github");
    rollout = await halt(w);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: rollout });
    const red = await ends(w, rollout, "rollout-ends-red");
    expect(red).toEqual({ status: 200, body: { seq: lastEvent(w).seq, halted: HALTED } });
    expect(lastEvent(w)).toMatchObject({ payload: { unless_red: true, if_halt: rollout }, rejected: null, actions: [] });
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline", halt_seq: lastEvent(w).seq });
    await halt(w);
    expect(await ends(w, rollout, "rollout-ends-red")).toEqual(red);

    // Over a red main, with the owner's Halt since: refused.
    w = await world();
    rollout = await halt(w);
    await w.send("MainObserved", { main_sha: sha("m1"), ci: "fail" }, "github");
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: rollout, main_red: true });
    await halt(w);
    await refused(w, rollout);

    // Under an invariant's halt: refused, though `halt_seq` is still the rollout's.
    w = await world();
    rollout = await halt(w);
    await w.send("InvariantViolated", { invariant: "OneJob", ticket: null, event: 1 }, "server");
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "invariant", halt_seq: rollout });
    await refused(w, rollout);
  });

  test("POST /factory/resume {unless_red, if_halt}: the log is looked at in the step that would resume, so an owner's Halt that comes between the request and its step is seen (T418)", async () => {
    const w = await world();
    expect((await call(w, "POST", "/factory/halt")).status).toBe(200);
    const rollout = lastEvent(w).seq;
    // For one call: the owner's Halt is logged after the request was read, and before its step.
    const real = w.factory.submit.bind(w.factory) as (given: unknown) => Promise<unknown>;
    vi.spyOn(w.factory, "submit").mockImplementationOnce((async (given: unknown) => {
      await real({ ts: w.clock.now(), actor: "owner:cli", ticket_id: null, dedup: "owner:between", kind: "Halted", payload: { reason: "owner", note: null } });
      return real(given);
    }) as typeof w.factory.submit);
    expect(await call(w, "POST", "/factory/resume", { body: { unless_red: true, if_halt: rollout } })).toEqual({ status: 409, body: { why: "halted-since" } });
    const after = w.events().filter((e) => e.seq > rollout);
    expect(after.map((e) => [e.kind, e.payload])).toEqual([["Halted", { reason: "owner", note: null }]]);
    expect(w.events("Resumed")).toEqual([]);
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "owner", halt_seq: rollout });
  });

  test("the factory's own resume, from readings of main, gives its time; a later one of the owner's replaces it", async () => {
    const w = await world();
    const read = async (t: number, ci: "pass" | "fail") => {
      w.clock.t = t;
      w.github.main = { main_sha: sha("m1"), ci };
      w.factory.mainMoved(); // a push to main told of by a webhook: main is read at the next alarm
      await w.alarm();
    };
    await read(NOW + 60_000, "fail");
    expect(w.state.factory).toMatchObject({ halted: true, halt_reason: "baseline" });
    expect(w.events("MainObserved")).toHaveLength(1);
    await read(NOW + 120_000, "pass");
    expect(w.events("Resumed").map((e) => [e.actor, e.payload])).toEqual([["timer", { main: sha("m1") }]]);
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: NOW + 120_000, halted: null });
    expect((await at(w, NOW + 180_000, "POST", "/factory/halt")).status).toBe(200);
    expect((await at(w, NOW + 240_000, "POST", "/factory/resume")).status).toBe(200);
    expect(await switched(w)).toEqual({ seats: null, door: null, proposals: null, resumed: NOW + 240_000, halted: null });
  });

  test("his commands are found through the index of `dedup`: the query is a SEARCH, never a SCAN of events", async () => {
    const inner = memory();
    const seen: [string, readonly SqlValue[]][] = [];
    let log = false;
    const w = await new World({ ...inner, exec: (q, p = []) => (log && seen.push([q, p]), inner.exec(q, p)) } satisfies Sql).start(1);
    w.clock.t = NOW;
    expect((await call(w, "POST", "/factory/door", { body: { open: true } })).status).toBe(200);
    log = true;
    expect((await call(w, "GET", "/factory")).body.switched.door).toBe(NOW);
    log = false;
    const query = seen.filter(([q, p]) => /dedup >= \?/.test(q) && p.includes("owner:")); // the range's ends are bound
    expect(query).toHaveLength(1);
    const plan = w.db.exec(`EXPLAIN QUERY PLAN ${query[0]![0]}`, query[0]![1]).map((d) => d.detail as string);
    expect(plan.filter((d) => /^SCAN events\b/.test(d))).toEqual([]);
    expect(plan.some((d) => /^SEARCH events USING INDEX \S+ \(dedup>\? AND dedup<\?\)/.test(d))).toBe(true);
  });
});
