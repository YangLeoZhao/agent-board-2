// The drill (T319) against stand-ins: Wrangler is a function that deploys to the stand-in for the platform
// (server/test/platform.ts) behind a local address, which the drill reaches through the workers.dev address Wrangler
// names. Its Worker itself runs in workerd. The drill on the real platform is the owner's, once: never here.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LATEST_MIGRATION } from "../../server/migrations.ts";
import { RECOVERY, pointOf as proof } from "../../server/recovery.ts";
import { OWNER_TOKEN } from "../../server/test/access.ts";
import { MemoryBucket } from "../../server/test/bucket.ts";
import { Platform } from "../../server/test/platform.ts";
import { parseToml, type Toml } from "../../server/test/toml.ts";
import { ROOT, modules } from "../../server/test/workerd.ts";
import { NAME, drill, drillToml, npxWrangler, type Wrangler } from "./drill.ts";
import { RUNS_OUT_S, WAIT_S } from "./test/back.ts";
import { serve, type Served } from "./test/serve.ts";

const LIVE = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
const DRILL_HOST = `${NAME}.drill-test.workers.dev`;
const LIVE_HOST = "agent-board-2.drill-test.workers.dev";
const VERSION = "00000000-0000-0000-0000-000000000001";
const ENV = [
  "FACTORY_URL", "FACTORY_TOKEN_FILE", "FACTORY_RECOVERY_DIR", "TMPDIR", "DEPLOY_WAIT_S", "ROLLOUT_POLL_S", "ROLLOUT_RUNNER_WAIT_S",
  "ROLLBACK_DEAD_S", "ROLLBACK_LEASE_S", "ROLLBACK_DATABASE_S", "ROLLBACK_RUNNER_S",
  "PATH", "WRANGLER_CI_OVERRIDE_NAME", "CLOUDFLARE_ENV", "CLOUDFLARE_ACCOUNT_ID",
];
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// The stand-in for the platform and for Wrangler: each deploy is a build of the stand-in, under the token's hash.
class Stand {
  readonly platform = new Platform({ commit: "0".repeat(40) }, new MemoryBucket());
  served!: Served;
  readonly calls: { args: string[]; dir: string; toml: string }[] = [];
  readonly requests: string[] = []; // what reached the Worker, as "METHOD path"
  address = `https://${DRILL_HOST}`; // what `wrangler deploy` names
  ignoreCommit = false; // a deploy that never runs the commit it was given
  named: string | null | undefined; // what `versions view` names: undefined, the commit deployed
  private deployed: string | null = null;

  async start(): Promise<this> {
    this.served = await serve(this.platform, undefined, (req) => {
      this.platform.clock.advance(1);
      this.requests.push(`${req.method} ${new URL(req.url).pathname}`);
    });
    return this;
  }

  readonly wrangler: Wrangler = (args, dir) => {
    this.calls.push({ args: [...args], dir, toml: readFileSync(join(dir, "wrangler.toml"), "utf8") });
    if (args[0] === "deploy") {
      const given: Record<string, string> = Object.fromEntries(args.flatMap((a, i) => args[i - 1] === "--var" ? [[a.slice(0, a.indexOf(":")), a.slice(a.indexOf(":") + 1)]] : []));
      const vars = { DRILL_TOKEN_HASH: "", BUILD_COMMIT: "", DRILL_NEXT: "", DRILL_DEAD: "", ...given };
      this.platform.auth = { access: null, token_hash: vars.DRILL_TOKEN_HASH };
      this.platform.secret = vars.DRILL_TOKEN_HASH;
      this.platform.deploy({ commit: this.ignoreCommit ? "f".repeat(40) : vars.BUILD_COMMIT, newer: vars.DRILL_NEXT === "1" });
      this.served.dead = vars.DRILL_DEAD === "1";
      this.deployed = vars.BUILD_COMMIT;
      return { status: 0, out: `Uploaded ${NAME}\nDeployed ${NAME} triggers\n  ${this.address}\nCurrent Version ID: ${VERSION}\n` };
    }
    if (args.slice(0, 2).join(" ") === "deployments status") return { status: 0, out: JSON.stringify({ versions: [{ version_id: VERSION, percentage: 100 }] }) };
    if (args.slice(0, 3).join(" ") === `versions view ${VERSION}`) {
      const commit = this.named === undefined ? this.deployed : this.named;
      return { status: 0, out: JSON.stringify({ resources: { bindings: commit === null ? [] : [{ type: "plain_text", name: "BUILD_COMMIT", text: commit }] } }) };
    }
    if (args[0] === "delete") return { status: 0, out: `Successfully deleted ${NAME}` };
    return { status: 1, out: "" };
  };

  get deploys(): string[][] {
    return this.calls.filter((c) => c.args[0] === "deploy").map((c) => c.args.filter((a, i) => c.args[i - 1] === "--var"));
  }
}

let tmp: string;
let saved: Record<string, string | undefined>;
const closing: (() => unknown)[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  tmp = mkdtempSync(join(tmpdir(), "drill-test-"));
  Object.assign(process.env, {
    TMPDIR: tmp, DEPLOY_WAIT_S: WAIT_S, ROLLOUT_POLL_S: "0.02", ROLLOUT_RUNNER_WAIT_S: WAIT_S, ROLLBACK_DEAD_S: "0.1",
    ROLLBACK_LEASE_S: WAIT_S, ROLLBACK_DATABASE_S: WAIT_S, ROLLBACK_RUNNER_S: RUNS_OUT_S,
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const close of closing.splice(0).reverse()) await close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function stand(): Promise<Stand> {
  const s = await new Stand().start();
  closing.push(() => s.platform.close(), () => s.served.close());
  return s;
}

// Each host the drill may reach, to the local address that stands for it; any other is out of reach.
function route(hosts: Record<string, string>): void {
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const to = hosts[url.host];
    if (to === undefined) return Promise.reject(new TypeError(`fetch failed: ${url.host} is out of reach here`));
    return realFetch(`${to}${url.pathname}${url.search}`, init);
  });
}

async function run(s: Stand): Promise<{ ok: boolean; out: string; err: string }> {
  let out = "", err = "";
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void (out += `${a.join(" ")}\n`));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void (err += `${a.join(" ")}\n`));
  const ok = await drill(s.wrangler, LIVE);
  vi.restoreAllMocks();
  return { ok, out, err };
}

const left = (): string[] => readdirSync(tmp).filter((n) => n.startsWith("drill-"));

test("passes", async () => {
  const s = await stand();
  route({ [DRILL_HOST]: s.served.url });
  const r = await run(s);
  expect(r.ok, r.out + r.err).toBe(true);
  expect(r.out.match(/^drill: PASS \d\/8 /gm)).toHaveLength(12);
  for (let step = 1; step <= 8; step++) expect(r.out).toContain(`drill: PASS ${step}/8 `);
  expect(r.out.match(/^drill: [45678]\/8 .* took \d+\.\d s$/gm)).toHaveLength(5);
  expect(r.out).toContain(`drill: all 12 checks passed; ${NAME} is deleted`);
  expect(s.deploys).toHaveLength(8);
  expect(s.deploys.filter((vars) => vars.includes("DRILL_DEAD:1"))).toHaveLength(1);
  expect(s.calls.at(-1)!.args).toEqual(["delete", "--config", join(s.calls.at(-1)!.dir, "wrangler.toml")]);
  // Each Wrangler call in a directory of its own, with the drill's own file, gone after.
  expect(new Set(s.calls.map((c) => c.dir)).size).toBe(s.calls.length);
  for (const c of s.calls) {
    expect(c.toml).toBe(drillToml(LIVE));
    expect(c.args.slice(-2)).toEqual(["--config", join(c.dir, "wrangler.toml")]);
  }
  expect(left()).toEqual([]);
  // Four ways back put back the database; the last went past the fresh start, to the log of step 7.
  expect(s.requests.filter((q) => q === `POST ${RECOVERY}`)).toHaveLength(4);
  expect(s.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "drill: the first ticket" }]);
  const kinds = s.platform.rows("SELECT kind FROM events ORDER BY seq").map((e) => e.kind);
  expect(kinds).not.toContain("HistoryStarted");
  const resumed = kinds.lastIndexOf("Resumed");
  expect(resumed).toBeGreaterThan(-1);
  expect(kinds.indexOf("Halted", resumed)).toBeGreaterThan(resumed);
});

test("a platform that does not go back: it stops, and leaves its Worker", async () => {
  process.env.ROLLBACK_DATABASE_S = RUNS_OUT_S;
  const s = await stand();
  s.platform.forgetRestores = true;
  route({ [DRILL_HOST]: s.served.url });
  const r = await run(s);
  expect(r.ok).toBe(false);
  expect(r.out).toContain("drill: PASS 3/8 every other address answers 503");
  expect(r.err).toContain("drill: stopped at 4/8: timed out waiting for the database to go back");
  expect(r.err).toContain("do not use rollback on the live factory");
  expect(r.err).toContain(`${NAME} is left to be looked at at https://${DRILL_HOST}`);
  expect(s.calls.map((c) => c.args[0])).not.toContain("delete");
  expect(left()).toHaveLength(1);
  expect(existsSync(join(tmp, left()[0]!, "token"))).toBe(true);
});

test("an address that does not answer with the drill's own commit: no command is sent", async () => {
  process.env.DEPLOY_WAIT_S = RUNS_OUT_S;
  const s = await stand();
  s.ignoreCommit = true;
  route({ [DRILL_HOST]: s.served.url });
  const r = await run(s);
  expect(r.ok).toBe(false);
  expect(r.err).toContain(`drill: stopped at 1/8: https://${DRILL_HOST} does not answer with the drill's commit`);
  expect(r.err).toContain(`last: commit ${"f".repeat(40)}`);
  expect(s.requests.length).toBeGreaterThan(0);
  expect(s.requests.filter((q) => q !== `GET ${RECOVERY}`)).toEqual([]);
  expect(s.deploys).toHaveLength(1);
});

test("an address of another Worker: nothing is sent to it", async () => {
  const s = await stand();
  s.address = `https://${LIVE_HOST}`;
  const other = new Platform({ commit: "e".repeat(40) });
  const reached: string[] = [];
  const served = await serve(other, undefined, (req) => void reached.push(`${req.method} ${new URL(req.url).pathname}`));
  closing.push(() => other.close(), () => served.close());
  route({ [DRILL_HOST]: s.served.url, [LIVE_HOST]: served.url });
  const r = await run(s);
  expect(r.ok).toBe(false);
  expect(r.err).toContain(`drill: stopped at 1/8: wrangler named no address of ${NAME}`);
  expect(reached).toEqual([]);
  expect(s.requests).toEqual([]);
});

test("a database left by an earlier drill: it stops before any command", async () => {
  const s = await stand();
  const earlier = await s.platform.fetch(new Request("http://factory/tickets", {
    method: "POST", body: JSON.stringify({ title: "an earlier drill's", body: "b" }),
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json", "idempotency-key": "earlier" },
  }));
  expect(earlier.status).toBe(200);
  route({ [DRILL_HOST]: s.served.url });
  const r = await run(s);
  expect(r.ok).toBe(false);
  expect(r.err).toContain("drill: stopped at 1/8: a database left by an earlier drill");
  expect(r.err).toContain("scripts/deploy/deploy.sh drill --delete");
  expect(s.requests.filter((q) => !q.startsWith("GET "))).toEqual([]);
  expect(s.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "an earlier drill's" }]);
});

test.each([null, "e".repeat(40)])("Wrangler names %s as deployed: the dead Worker is not replaced", async (named) => {
  const s = await stand();
  s.named = named;
  route({ [DRILL_HOST]: s.served.url });
  const r = await run(s);
  expect(r.ok).toBe(false);
  expect(r.err).toContain(`drill: stopped at 6/8: Wrangler names ${named ?? "no commit"} as deployed, not the drill's`);
  expect(s.deploys).toHaveLength(5);
  expect(s.deploys.at(-1)).toContain("DRILL_DEAD:1");
});

test("its configuration is the live one cut down", () => {
  const live = parseToml(LIVE);
  const cut = parseToml(drillToml(LIVE));
  expect(Object.keys(cut).sort()).toEqual(["compatibility_date", "compatibility_flags", "durable_objects.bindings", "main", "migrations", "name", "rules"]);
  expect(cut.name).toBe(NAME);
  expect(cut.main).toBe(join(ROOT, "scripts/deploy/drill-worker.ts"));
  for (const key of ["compatibility_date", "compatibility_flags", "durable_objects.bindings", "migrations"]) expect([key, cut[key]]).toEqual([key, live[key]]);
  expect(cut.rules).toEqual((live.rules as Toml[]).filter((r) => r.type === "Text"));
  expect(cut.rules).toHaveLength(1);
  expect(() => drillToml(LIVE.replace(/\[\[durable_objects\.bindings\]\][^[]*/, ""))).toThrow("no date, flags, Text rule, object");
});

test("its Worker, in workerd: the older code, the newer, the older again, each with a point; and dead", async () => {
  const dir = mkdtempSync(join(tmp, "workerd-"));
  const persist = join(dir, "objects");
  const cut = parseToml(drillToml(LIVE));
  const object = (cut["durable_objects.bindings"] as { name: string; class_name: string }[])[0]!;
  const token = "drill-test-token";
  const hash = sha256(token);
  const OLD = "a".repeat(40);
  const NEW = "b".repeat(40);
  let key = 0;
  const start = (vars: Record<string, string>) => new Miniflare({
    modules: modules(relative(ROOT, cut.main as string)),
    modulesRoot: ROOT,
    compatibilityDate: cut.compatibility_date as string,
    compatibilityFlags: cut.compatibility_flags as string[],
    durableObjects: { [object.name]: { className: object.class_name, useSQLite: true } },
    bindings: { DRILL_TOKEN_HASH: hash, ...vars },
    durableObjectsPersist: persist,
  });
  const at = async (mf: Miniflare, method: string, path: string, body?: unknown) => {
    const headers = { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json", "idempotency-key": `k${++key}` }) };
    const res = await mf.dispatchFetch(`http://factory${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed };
  };
  // The status, with a point the token's hash proves.
  const proven = async (mf: Miniflare) => {
    const s = await at(mf, "GET", RECOVERY);
    expect(s.status).toBe(200);
    expect(s.body.point).toEqual(proof(hash, s.body.last_seq, s.body.point?.bookmark));
    return s.body;
  };

  let mf = start({ BUILD_COMMIT: OLD });
  try {
    expect((await at(mf, "POST", "/factory/halt", {})).status).toBe(200);
    expect((await at(mf, "POST", "/tickets", { title: "a ticket", body: "b" })).status).toBe(200);
    const plan = await at(mf, "GET", "/factory/fresh-start");
    expect(plan.body.refusals).toEqual([]);
    expect(await at(mf, "POST", "/factory/fresh-start", { confirm: plan.body.confirm })).toMatchObject({ status: 200, body: { seq: 1 } });
    expect(await proven(mf)).toMatchObject({ commit: OLD, migration: LATEST_MIGRATION, too_new: false, halted: true, last_seq: 1 });
    await mf.dispose();

    mf = start({ BUILD_COMMIT: NEW, DRILL_NEXT: "1" });
    expect(await proven(mf)).toMatchObject({ commit: NEW, migration: LATEST_MIGRATION + 1, code_migration: LATEST_MIGRATION + 1, too_new: false, halted: true });
    await mf.dispose();

    mf = start({ BUILD_COMMIT: OLD });
    expect(await proven(mf)).toMatchObject({ commit: OLD, migration: LATEST_MIGRATION + 1, code_migration: LATEST_MIGRATION, too_new: true });
    expect((await at(mf, "GET", "/factory")).status).toBe(503);
    await mf.dispose();

    mf = start({ BUILD_COMMIT: NEW, DRILL_NEXT: "1", DRILL_DEAD: "1" });
    for (const [method, path] of [["GET", RECOVERY], ["GET", "/factory"], ["GET", "/healthz"]] as const) expect((await at(mf, method, path)).status).toBe(500);
  } finally {
    await mf.dispose();
  }
});

test("Wrangler itself: run in the directory it is given, with no name or environment from the shell", () => {
  // A stub `npx`, first in PATH, that prints its arguments, its directory and its environment.
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npx"), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ args: process.argv.slice(2), dir: process.cwd(), env: process.env }));\n`);
  chmodSync(join(bin, "npx"), 0o755);
  const dir = mkdtempSync(join(tmp, "wrangler-"));
  Object.assign(process.env, {
    PATH: `${bin}:${process.env.PATH ?? ""}`, WRANGLER_CI_OVERRIDE_NAME: "agent-board-2", CLOUDFLARE_ENV: "production", CLOUDFLARE_ACCOUNT_ID: "drill-account",
  });
  const r = npxWrangler(["deploy", "--config", join(dir, "wrangler.toml")], dir);
  expect(r.status).toBe(0);
  const seen = JSON.parse(r.out) as { args: string[]; dir: string; env: Record<string, string> };
  expect(seen.args).toEqual(["--yes", "wrangler@4.116.0", "deploy", "--config", join(dir, "wrangler.toml")]);
  expect(realpathSync(seen.dir)).toBe(realpathSync(dir));
  expect(seen.env.CLOUDFLARE_ACCOUNT_ID).toBe("drill-account");
  expect(seen.env).not.toHaveProperty("WRANGLER_CI_OVERRIDE_NAME");
  expect(seen.env).not.toHaveProperty("CLOUDFLARE_ENV");
});
