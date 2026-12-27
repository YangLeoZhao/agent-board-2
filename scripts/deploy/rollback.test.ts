import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";
import { LATEST_MIGRATION } from "../../server/migrations.ts";
import { RECOVERY } from "../../server/recovery.ts";
import { Back, INSTALL, NEW, OLD, PHRASE, WRANGLER } from "./test/back.ts";

const OTHER = "c".repeat(40);
const opened: Back[] = [];
afterEach(async () => {
  for (const b of opened.splice(0)) await b.close();
});

async function rollout(newer = false): Promise<Back> {
  const b = new Back();
  opened.push(b);
  await b.start(newer);
  return b;
}

const effects = (b: Back) => b.commands.filter((c) => c.tool !== "git" || c.args[0] === "worktree");
const installs = (b: Back) => b.commands.filter((c) => c.tool === "sudo").map((c) => c.args);
const deploys = (b: Back) => b.commands.filter((c) => c.tool === "npx");

describe("deploy.sh rollback", () => {
  test.skipIf(process.platform !== "linux")("at a terminal", async () => {
    const b = await rollout();
    await b.runner("mac", { flags: [] });
    await b.runner("devin", { flags: ["--devin"] });
    await b.runner("beta", { flags: ["--name", "beta"] });
    await b.runner("alpha", { flags: ["--name", "alpha"] });
    await b.runner("doctor", { can: ["propose"] });
    await b.runner("disabled", { disabled: true });
    writeFileSync(join(b.launchd, "com.agentboard2.runner-INVALID.plist"), "");
    const r = await b.run({ terminal: true });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toContain(`Current Worker: ${NEW}\nOlder commit: ${OLD}`);
    const [add, deploy, ...rest] = effects(b);
    const checkout = add!.args[3]!;
    expect(add).toMatchObject({ tool: "git", args: ["worktree", "add", "--detach", checkout, OLD] });
    expect(deploy).toEqual({ tool: "npx", args: WRANGLER, cwd: checkout });
    expect(b.arrivals[0]!.filter((c) => c.tool !== "git")).toEqual([deploy]);
    expect(installs(b)).toEqual([[INSTALL], [INSTALL, "--devin"], [INSTALL, "--name", "alpha"], [INSTALL, "--name", "beta"]]);
    expect(rest.slice(0, -1).map((c) => c.cwd)).toEqual(Array(4).fill(checkout));
    expect(rest.at(-1)).toMatchObject({ tool: "git", args: ["worktree", "remove", "--force", checkout] });
    expect(existsSync(dirname(checkout))).toBe(false);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true, migration: LATEST_MIGRATION });
  });

  test("without a terminal, then again", async () => {
    const b = await rollout();
    await b.runner("devin", { flags: ["--devin"] });
    const first = await b.run({ args: ["--point", b.file] });
    expect(first.status, first.out + first.err).toBe(1);
    expect(first.out).toContain(`git worktree add --detach "$dir/checkout" ${OLD}`);
    expect(first.out).toContain(`sudo ${INSTALL} --devin`);
    expect(first.err).toContain("timed out");
    expect(first.err).toContain("devin");
    expect(first.err).toContain(`--point ${b.file} again`);
    expect(installs(b)).toEqual([]);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });

    b.report("devin"); // Matching version from before this attempt is not sufficient.
    let reads = 0;
    let readsAtSql = 0;
    b.after = (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/factory" && ++reads === 3) b.report("devin");
      if (path === "/factory/sql") readsAtSql = reads;
    };
    const again = await b.run();
    expect(again.status, again.out + again.err).toBe(0);
    expect(again.out).toContain("the factory is halted");
    expect(readsAtSql).toBeGreaterThan(3);
    expect(deploys(b)).toHaveLength(1);
    expect(installs(b)).toEqual([]);
  });

  test.skipIf(process.platform !== "linux")("--install-by-hand at a terminal", async () => {
    const b = await rollout();
    await b.runner("devin", { flags: ["--devin"] });
    let reads = 0;
    b.after = (req) => {
      if (new URL(req.url).pathname === "/factory" && ++reads === 2) b.report("devin");
    };
    const r = await b.run({ terminal: true, args: ["--install-by-hand"] });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.out).toContain(`sudo ${INSTALL} --devin`);
    expect(installs(b)).toEqual([]);
  });

  test("another phrase, or none", async () => {
    const b = await rollout();
    for (const input of [`${PHRASE} `, null]) {
      const r = await b.run({ input });
      expect(r.status, r.out + r.err).toBe(1);
      expect(r.out).toContain(`Type "${PHRASE}"`);
      expect(r.err).toContain("confirmation did not match; nothing changed");
    }
    expect(effects(b)).toEqual([]);
    expect(b.requests.every((r) => r.startsWith("GET "))).toBe(true);
    expect(await b.status()).toMatchObject({ commit: NEW, halted: true });
  });

  test("a factory that is not halted", async () => {
    const b = await rollout();
    await b.post("/factory/resume");
    b.platform.running()!.x.db.exec("INSERT INTO effects (kind, payload, state, due, created_seq) VALUES ('Notify', '{}', 'running', 0, 1)");
    const s = await b.status();
    expect(s.refusals).toHaveLength(2);
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(1);
    expect(r.out).not.toContain("to confirm");
    for (const reason of s.refusals) expect(r.err).toContain(reason);
    expect(effects(b)).toEqual([]);
    expect(b.requests).toEqual(["GET /factory/recovery"]);
    expect(await b.status()).toMatchObject({ commit: NEW, halted: false });
  });

  test("a deploy that fails, or that does not arrive", async () => {
    const b = await rollout();
    b.fail = true;
    const failed = await b.run();
    expect(failed.status, failed.out + failed.err).toBe(1);
    expect(failed.err).toContain("failed (exit 1)");
    b.fail = false;
    b.arrive = false;
    const missing = await b.run();
    expect(missing.status, missing.out + missing.err).toBe(1);
    expect(missing.err).toContain(`the Worker at ${OLD} did not arrive`);
    expect(b.requests).not.toContain("GET /factory");
    expect(await b.status()).toMatchObject({ commit: NEW, halted: true });
    b.arrive = true;
    b.arrivalDelay = 1;
    const again = await b.run();
    expect(again.status, again.out + again.err).toBe(0);
    expect(deploys(b)).toHaveLength(3);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
  });

  test("resumed by someone", async () => {
    const b = await rollout();
    b.after = async (req) => {
      if (new URL(req.url).pathname === "/factory/sql") await b.post("/factory/resume");
    };
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(0);
    expect(b.requests.filter((r) => r === "POST /factory/halt")).toHaveLength(1);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
  });

  test("resumed, or another Worker, while the phrase is typed", async () => {
    for (const meanwhile of ["resumed", "another Worker"]) {
      const b = await rollout();
      let reads = 0;
      b.after = async (req) => {
        if (new URL(req.url).pathname !== RECOVERY || ++reads !== 1) return;
        if (meanwhile === "resumed") await b.post("/factory/resume");
        else b.platform.deploy({ commit: OTHER });
      };
      const r = await b.run();
      expect(r.status, r.out + r.err).toBe(1);
      expect(r.out).toContain(`Type "${PHRASE}"`);
      expect(r.err).toContain(meanwhile === "resumed" ? "the factory is not halted" : "the Worker changed during confirmation");
      expect(effects(b)).toEqual([]);
      expect(b.requests).toEqual([`GET ${RECOVERY}`, `GET ${RECOVERY}`]);
      expect(await b.status()).toMatchObject(meanwhile === "resumed" ? { commit: NEW, halted: false } : { commit: OTHER, halted: true });
    }
  });

  test("resumed while it deploys, and a runner has taken a job", async () => {
    const b = await rollout();
    await b.runner("mac", { flags: [] });
    await b.post("/tickets", { title: "a ticket", body: "spec" });
    const ticket = b.platform.rows("SELECT id, spec_hash, head_sha FROM tickets")[0]!;
    let leased: number | undefined;
    b.after = async (req) => {
      if (leased !== undefined || !deploys(b).length || new URL(req.url).pathname !== RECOVERY) return;
      await b.post("/factory/resume");
      await b.post(`/tickets/${ticket.id}/approve`, { spec_hash: ticket.spec_hash });
      const job = b.platform.rows("SELECT id FROM jobs WHERE state = 'queued'")[0]!.id as number;
      const runner = b.platform.rows("SELECT id FROM runners WHERE name = 'mac'")[0]!.id as number;
      const factory = b.platform.rows("SELECT next_token, main_sha FROM factory")[0]!;
      await b.platform.running()!.submit({
        ts: b.platform.clock.now(), actor: `runner:${runner}`, ticket_id: null, dedup: null, kind: "LeaseGranted",
        payload: { job, runner, token: factory.next_token, head_at_lease: ticket.head_sha, main_sha: factory.main_sha },
      } as never);
      leased = job;
    };
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(1);
    expect(leased).toBeDefined();
    expect(r.err).toContain(`job ${leased} of ticket ${ticket.id} is leased to runner`);
    expect(installs(b)).toEqual([]);
    expect(b.requests).not.toContain("GET /factory");
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
  });

  test("resumed while a deploy fails", async () => {
    const b = await rollout();
    b.fail = true;
    let reads = 0;
    b.after = async (req) => {
      if (new URL(req.url).pathname === RECOVERY && ++reads === 2) await b.post("/factory/resume");
    };
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(1);
    expect(r.err).toContain("failed (exit 1)");
    expect(await b.status()).toMatchObject({ commit: NEW, halted: true });
  });

  test.skipIf(process.platform !== "linux")("an install that fails is named, and the next run goes on; a runner back on another commit does not count", async () => {
    const b = await rollout();
    await b.runner("mac", { flags: [] });
    await b.runner("devin", { flags: ["--devin"] });
    b.noInstall = `${INSTALL} --devin`;
    const failed = await b.run({ terminal: true });
    expect(failed.status, failed.out + failed.err).toBe(1);
    expect(failed.out).toContain(`sudo ${INSTALL} --devin failed (exit 1)`);
    expect(failed.out).toContain("rollback again");
    expect(installs(b)).toEqual([[INSTALL], [INSTALL, "--devin"]]);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });

    b.noInstall = undefined;
    b.after = (req) => {
      if (new URL(req.url).pathname === "/factory") b.report("devin", NEW);
    };
    const newer = await b.run({ terminal: true });
    expect(newer.status, newer.out + newer.err).toBe(1);
    expect(newer.out).toContain("timed out");
    expect(newer.out).toContain(`devin(${NEW})`);
    expect(newer.out).not.toContain("mac(");

    b.after = undefined;
    const again = await b.run({ terminal: true });
    expect(again.status, again.out + again.err).toBe(0);
    expect(deploys(b)).toHaveLength(1);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
  });

  test("a read missed just after the older Worker came up is made again; a checkout that cannot be removed hides nothing", async () => {
    const b = await rollout();
    b.keep = true;
    let missed = false;
    b.after = () => {
      if (missed || !deploys(b).length) return;
      missed = true;
      b.served!.dead = true;
      void setTimeout(60).then(() => { b.served!.dead = false; });
    };
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(0);
    expect(missed).toBe(true);
    expect(r.out).toContain("Rollback complete");
    const checkout = deploys(b)[0]!.cwd;
    expect(r.err).toContain(`deploy.sh: the temporary checkout is still there: git worktree remove --force ${checkout}`);
    expect(existsSync(checkout)).toBe(true);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });

    const c = await rollout();
    c.keep = true;
    c.fail = true;
    const failed = await c.run();
    expect(failed.status, failed.out + failed.err).toBe(1);
    expect(failed.err).toContain("failed (exit 1)");
    expect(failed.err).toContain(`git worktree remove --force ${deploys(c)[0]!.cwd}`);
    expect(await c.status()).toMatchObject({ commit: NEW, halted: true });
  });

  test.skipIf(process.platform !== "linux")("only the services this Mac has; none, by hand", async () => {
    const b = await rollout();
    await b.runner("devin", { flags: ["--devin"] });
    await b.runner("beta", { flags: ["--name", "beta"] });
    const r = await b.run({ terminal: true });
    expect(r.status, r.out + r.err).toBe(0);
    expect(installs(b)).toEqual([[INSTALL, "--devin"], [INSTALL, "--name", "beta"]]);

    const c = await rollout();
    await c.runner("mac");
    const none = await c.run({ terminal: true });
    expect(none.status, none.out + none.err).toBe(1);
    expect(none.out).toContain("No runner service is installed on this host.");
    expect(none.out).toContain(`  sudo ${INSTALL} [--devin | --name N]\n)`);
    expect(none.out).toContain("timed out");
    expect(installs(c)).toEqual([]);
  });

  test("a runner whose config the server refuses does not count", async () => {
    const b = await rollout();
    await b.runner("devin", { flags: ["--devin"] });
    const id = b.platform.rows("SELECT id FROM runners WHERE name = 'devin'")[0]!.id as number;
    await b.platform.running()!.submit({
      ts: b.platform.clock.now(), actor: `runner:${id}`, ticket_id: null, dedup: null, kind: "FaultRaised",
      payload: { class: "config-mismatch", subject: `R${id}`, detail: { runner: id, runner_config_hash: "d".repeat(64), server_config_hash: "e".repeat(64) } },
    } as never);
    b.after = (req) => {
      if (new URL(req.url).pathname === "/factory") b.report("devin");
    };
    const refused = await b.run();
    expect(refused.status, refused.out + refused.err).toBe(1);
    expect(refused.err).toContain("timed out");
    expect(refused.err).toContain("devin(config mismatch");
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });

    const fault = b.platform.rows("SELECT id FROM faults WHERE class = 'config-mismatch' AND resolved_seq IS NULL")[0]!.id as number;
    await b.platform.running()!.submit({
      ts: b.platform.clock.now(), actor: `runner:${id}`, ticket_id: null, dedup: null, kind: "FaultResolved", payload: { fault },
    } as never);
    const again = await b.run();
    expect(again.status, again.out + again.err).toBe(0);
    expect(deploys(b)).toHaveLength(1);
  });

  test("a stranded job", async () => {
    const b = await rollout();
    await b.post("/factory/resume");
    await b.post("/tickets", { title: "a ticket", body: "spec" });
    const ticket = b.platform.rows("SELECT id, spec_hash FROM tickets")[0]!;
    await b.post(`/tickets/${ticket.id}/approve`, { spec_hash: ticket.spec_hash });
    const job = b.platform.rows("SELECT id FROM jobs WHERE state = 'queued'")[0]!;
    b.platform.running()!.x.db.exec("UPDATE jobs SET inputs = json_set(inputs, '$.config_hash', ?) WHERE id = ?", ["d".repeat(64), job.id!]);
    await b.post("/factory/halt");
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(1);
    expect(r.err).toContain(`J${job.id}(T${ticket.id})`);
    expect(r.err).toContain(`scripts/factory stop ${ticket.id}\n  scripts/factory approve ${ticket.id} ${ticket.spec_hash}`);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
    await b.post(`/tickets/${ticket.id}/stop`);
    await b.post(`/tickets/${ticket.id}/approve`, { spec_hash: ticket.spec_hash });
    const again = await b.run();
    expect(again.status, again.out + again.err).toBe(0);
    expect(deploys(b)).toHaveLength(1);
  });

  test("no point, a bad one, a commit that is not here, a wrong option", async () => {
    const b = await rollout();
    b.missing = true;
    const missing = await b.run();
    expect(missing.err).toContain(`commit ${OLD} is not in this checkout; fetch it first`);
    b.missing = false;
    const invalid = await b.run({ args: ["--missing"] });
    expect(invalid.err).toContain("unknown or incomplete option --missing");
    const badFile = join(b.points, "2026-08-21T00-00-00Z-broken.json");
    writeFileSync(badFile, "not json");
    const bad = await b.run();
    expect(bad.err).toContain(`${badFile}: not a point`);
    rmSync(b.points, { recursive: true });
    const none = await b.run();
    expect(none.err).toContain(`no recovery point in ${b.points}`);
    for (const r of [missing, invalid, bad, none]) {
      expect(r.status).toBe(1);
      expect(r.out).not.toContain("to confirm");
    }
    expect(b.requests).toEqual([]);
    expect(effects(b)).toEqual([]);
  });

  test("a changed database", async () => {
    const b = await rollout(true);
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(1);
    expect(r.err).toContain(`the database changed (point migration ${LATEST_MIGRATION}, live migration ${LATEST_MIGRATION + 1}`);
    expect(r.out).not.toContain("to confirm");
    expect(effects(b)).toEqual([]);
    expect(b.requests).toEqual(["GET /factory/recovery"]);
    expect(await b.status()).toMatchObject({ commit: NEW, halted: true, migration: LATEST_MIGRATION + 1 });
  });
});
