import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";
import { LATEST_MIGRATION } from "../../server/migrations.ts";
import { RECOVERY } from "../../server/recovery.ts";
import { readUndo, undoFile } from "./rollback.ts";
import { Back, DEAD, INSTALL, NEW, OLD, PHRASE, RUNS_OUT_S, WRANGLER } from "./test/back.ts";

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
const leasedText = (job: number, ticket: number) => `job ${job} of ticket ${ticket} is leased to runner`;

type Ticket = { id: number; spec_hash: string; head_sha: string };
async function ticket(b: Back): Promise<Ticket> {
  await b.post("/tickets", { title: "a ticket", body: "spec" });
  return b.platform.rows("SELECT id, spec_hash, head_sha FROM tickets")[0] as unknown as Ticket;
}

// The factory resumed, the ticket approved and its job leased to `runner`: what an install would end.
async function lease(b: Back, t: Ticket, runner: string): Promise<number> {
  await b.post("/factory/resume");
  await b.post(`/tickets/${t.id}/approve`, { spec_hash: t.spec_hash });
  const job = b.platform.rows("SELECT id FROM jobs WHERE state = 'queued'")[0]!.id as number;
  const id = b.platform.rows("SELECT id FROM runners WHERE name = ?", runner)[0]!.id as number;
  const factory = b.platform.rows("SELECT next_token, main_sha FROM factory")[0]!;
  await b.platform.running()!.submit({
    ts: b.platform.clock.now(), actor: `runner:${id}`, ticket_id: null, dedup: null, kind: "LeaseGranted",
    payload: { job, runner: id, token: factory.next_token, head_at_lease: t.head_sha, main_sha: factory.main_sha },
  } as never);
  return job;
}

describe("deploy.sh rollback", () => {
  test("readUndo returns no undo for an unreadable or invalid file", async () => {
    const b = await rollout();
    const file = undoFile(b.file);
    expect(readUndo(file)).toBeNull();
    expect(readUndo(b.points)).toBeNull();
    writeFileSync(file, "not JSON");
    expect(readUndo(file)).toBeNull();
    writeFileSync(file, "{}");
    expect(readUndo(file)).toBeNull();
  });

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
    const first = await b.run({ args: ["--point", b.file], env: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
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
    const missing = await b.run({ env: { DEPLOY_WAIT_S: RUNS_OUT_S } });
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
    const newer = await b.run({ terminal: true, env: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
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
    const none = await c.run({ terminal: true, env: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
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
    const refused = await b.run({ env: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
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

  test("--undo: the newer Worker again, and only once", async () => {
    const b = await rollout();
    await ticket(b);
    const saved = await b.status();
    const back = await b.run();
    expect(back.status, back.out + back.err).toBe(0);
    expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, to: OLD, database: false, seq: saved.last_seq });
    const undo = await b.run({ args: ["--undo"], input: "go back to commit bbbbbbb" });
    expect(undo.status, undo.out + undo.err).toBe(0);
    expect(await b.status()).toMatchObject({ commit: NEW, halted: true, last_seq: saved.last_seq });
    expect(b.requests).not.toContain(`POST ${RECOVERY}`);
    expect(existsSync(undoFile(b.file))).toBe(false);
    const again = await b.run({ args: ["--undo"] });
    expect(again.status).toBe(1);
    expect(again.err).toContain("no rollback to undo");
    expect(deploys(b)).toHaveLength(2);
  });

  test.each([false, true])("a code-only undo refuses a migrated database (migrated during confirmation: %s)", async (during) => {
    const b = await rollout();
    const back = await b.run();
    expect(back.status, back.out + back.err).toBe(0);
    const deployNewer = () => b.platform.deploy({ commit: OTHER, newer: true });
    if (!during) deployNewer();
    const undo = await b.run({
      args: ["--undo"],
      ...(during ? { typed: (out: string) => {
        if (!out.includes("to confirm:")) return null;
        deployNewer();
        return "go back to commit bbbbbbb";
      } } : { input: "go back to commit bbbbbbb" }),
    });
    expect(undo.status, undo.out + undo.err).toBe(1);
    expect(undo.err).toContain(`the database is at migration ${LATEST_MIGRATION + 1}`);
    if (!during) expect(undo.out).not.toContain("to confirm:");
    expect(deploys(b)).toHaveLength(1);
    expect(existsSync(undoFile(b.file))).toBe(true);
    expect(await b.status()).toMatchObject({ commit: OTHER, migration: LATEST_MIGRATION + 1 });
  });

  test("a code-only undo needs an answer before it can confirm", async () => {
    const b = await rollout();
    const back = await b.run();
    expect(back.status, back.out + back.err).toBe(0);
    b.served!.dead = true;
    const undo = await b.run({ args: ["--undo"], input: "the Worker is dead, go back to commit bbbbbbb" });
    expect(undo.status, undo.out + undo.err).toBe(1);
    expect(undo.err).toContain("cannot check the database for this code-only undo");
    expect(undo.err).toContain("run rollback first");
    expect(undo.out).not.toContain("to confirm:");
    expect(deploys(b)).toHaveLength(1);
    expect(existsSync(undoFile(b.file))).toBe(true);
  });

  describe("a Worker that answers nothing", () => {
    test("dead: the usual phrase changes nothing; the other one goes back, halted, with one deploy", async () => {
      const b = await rollout();
      b.dead = true;
      const usual = await b.run();
      expect(usual.status, usual.out + usual.err).toBe(1);
      expect(b.requests.length).toBeGreaterThanOrEqual(2);
      expect(b.requests.every((r) => r === `GET ${RECOVERY}`)).toBe(true);
      expect(usual.out).toContain(`The Worker answered none of ${b.requests.length} reads in 0.1 s (the last: GET ${RECOVERY} answered HTTP 500): nobody can say whether the factory is halted.`);
      expect(usual.out).toContain(`Current Worker: unknown\nOlder commit: ${OLD}\nType "${DEAD}" to confirm:`);
      expect(usual.err).toContain("confirmation did not match; nothing changed");
      expect(effects(b)).toEqual([]);

      const dead = await b.run({ input: DEAD });
      expect(dead.status, dead.out + dead.err).toBe(0);
      expect(dead.out).toContain("Rollback complete");
      expect(deploys(b)).toHaveLength(1);
      expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, database: false });
      expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
    });

    test("only slow: one answer after a silent read, halted, and then running, which is refused", async () => {
      for (const running of [false, true]) {
        const b = await rollout();
        if (running) await b.post("/factory/resume");
        b.dead = true;
        b.after = (_req, answer) => {
          if (answer.status === 500) b.dead = false;
        };
        const r = await b.run();
        expect(r.out).not.toContain("nobody can say");
        expect(b.requests.slice(0, 2)).toEqual([`GET ${RECOVERY}`, `GET ${RECOVERY}`]);
        if (running) {
          expect(r.status, r.out + r.err).toBe(1);
          expect(r.err).toContain("the factory is not halted");
          expect(r.out).not.toContain("to confirm");
          expect(effects(b)).toEqual([]);
          expect(await b.status()).toMatchObject({ commit: NEW, halted: false });
        } else {
          expect(r.status, r.out + r.err).toBe(0);
          expect(r.out).toContain(`Type "${PHRASE}"`);
          expect(deploys(b)).toHaveLength(1);
          expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
        }
      }
    });

    test("it answers again while the phrase is typed", async () => {
      const b = await rollout();
      b.dead = true;
      const r = await b.run({
        typed: (out) => {
          if (!out.includes("to confirm:")) return null;
          b.dead = false;
          return DEAD;
        },
      });
      expect(r.status, r.out + r.err).toBe(1);
      expect(r.out).toContain("nobody can say whether the factory is halted");
      expect(r.err).toContain(`the Worker answers again (commit ${NEW}): nothing changed; run rollback again`);
      expect(effects(b)).toEqual([]);
      expect(b.requests.every((r) => r.startsWith("GET "))).toBe(true);
      expect(await b.status()).toMatchObject({ commit: NEW, halted: true });
    });

    test.skipIf(process.platform !== "linux")("it was slow, the factory ran and a runner has a job: halted, the job named, nothing installed; then again", async () => {
      const b = await rollout();
      await b.runner("mac", { flags: [] });
      const t = await ticket(b);
      const job = await lease(b, t, "mac");
      b.dead = true;
      const r = await b.run({ terminal: true, input: DEAD });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(`Type "${DEAD}"`);
      expect(r.out).toContain(leasedText(job, t.id));
      expect(installs(b)).toEqual([]);
      expect(b.passwords).toBe(0);
      expect(deploys(b)).toHaveLength(1);
      expect(await b.status()).toMatchObject({ commit: OLD, halted: true });

      await b.post(`/tickets/${t.id}/stop`);
      const again = await b.run({ terminal: true });
      expect(again.status, again.out).toBe(0);
      expect(again.out).toContain("Rollback complete");
      expect(installs(b)).toEqual([[INSTALL]]);
      expect(deploys(b)).toHaveLength(1);
      expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, database: false });
      expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
    });

    test("an answer that refuses: a 401, and a token file that is not there", async () => {
      const b = await rollout();
      const wrong = join(b.dir, "wrong-token");
      writeFileSync(wrong, "wrong");
      const refused = await b.run({ env: { FACTORY_TOKEN_FILE: wrong } });
      expect(refused.err).toContain(`GET ${RECOVERY} answered HTTP 401`);
      expect(b.requests).toEqual([`GET ${RECOVERY}`]);
      const unsent = await b.run({ env: { FACTORY_TOKEN_FILE: join(b.dir, "no-token") } });
      expect(unsent.err).toContain(`GET ${RECOVERY} not sent: FACTORY_TOKEN_FILE: ENOENT`);
      expect(b.requests).toHaveLength(1);
      for (const r of [refused, unsent]) {
        expect(r.status, r.out + r.err).toBe(1);
        expect(r.out).not.toContain("to confirm");
        expect(r.out).not.toContain("nobody can say");
      }
      expect(effects(b)).toEqual([]);
    });

    test("a server it does not reach is no dead Worker", async () => {
      const b = await rollout();
      await b.post("/factory/resume");
      for (const url of ["http://factory.invalid", "http://127.0.0.1:1", b.served!.url.replace(/^http:/, "https:")]) {
        const r = await b.run({ input: DEAD, env: { FACTORY_URL: url } });
        expect(r.status, r.out + r.err).toBe(1);
        expect(r.err).toContain(`GET ${RECOVERY} did not reach a server`);
        expect(r.out).not.toContain("to confirm");
        expect(effects(b)).toEqual([]);
        expect(await b.status()).toMatchObject({ commit: NEW, halted: false });
      }
    });

    test("a server that cuts the connection may be one", async () => {
      const b = await rollout();
      const server = createServer((socket) => socket.once("data", () => socket.destroy()));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const { port } = server.address() as { port: number };
        const r = await b.run({ input: PHRASE, env: { FACTORY_URL: `http://127.0.0.1:${port}` } });
        expect(r.status, r.out + r.err).toBe(1);
        expect(r.out).toContain(`Type "${DEAD}" to confirm:`);
        expect(effects(b)).toEqual([]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

  });

  test.skipIf(process.platform !== "linux")("resumed while sudo waits for the password, or during an install", async () => {
    for (const during of ["password", "install"]) {
      const b = await rollout();
      await b.runner("mac", { flags: [] });
      await b.runner("devin", { flags: ["--devin"] });
      const t = await ticket(b);
      b.sudoMs = 300;
      let done = false;
      const running = b.run({ terminal: true }).finally(() => { done = true; });
      while (!done && (during === "password" ? b.passwords === 0 : installs(b).length === 0)) await setTimeout(5);
      const job = await lease(b, t, "mac");
      const r = await running;
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(leasedText(job, t.id));
      expect(b.passwords).toBe(1);
      expect(installs(b)).toEqual(during === "password" ? [] : [[INSTALL]]);
      expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
    }
  });

  test.skipIf(process.platform !== "linux")("a read missed before the second install is made again", async () => {
    const b = await rollout();
    await b.runner("mac", { flags: [] });
    await b.runner("devin", { flags: ["--devin"] });
    b.sudoMs = 200;
    let done = false;
    const running = b.run({ terminal: true }).finally(() => { done = true; });
    while (!done && installs(b).length === 0) await setTimeout(5);
    b.served!.dead = true;
    const restore = setTimeout(300).then(() => { b.served!.dead = false; });
    const r = await running;
    await restore;
    expect(r.status, r.out + r.err).toBe(0);
    expect(installs(b)).toEqual([[INSTALL], [INSTALL, "--devin"]]);
    expect(r.out).toContain("Rollback complete");
  });

  test("the runners' read is made again when it is missed", async () => {
    const b = await rollout();
    let reads = 0;
    let missed = false;
    b.after = (req) => {
      // The first read of the older Worker is the one that sees it arrive; the second says that it is halted.
      if (!b.arrivals.length || new URL(req.url).pathname !== RECOVERY || ++reads !== 2) return;
      missed = true;
      b.served!.dead = true;
      void setTimeout(60).then(() => { b.served!.dead = false; });
    };
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(0);
    expect(missed).toBe(true);
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
  });

  test("a job leased just before the end is named", async () => {
    const b = await rollout();
    await b.runner("mac");
    const t = await ticket(b);
    let job: number | undefined;
    b.after = async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/factory") b.report("mac");
      if (path === "/factory/sql" && job === undefined) job = await lease(b, t, "mac");
    };
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(1);
    expect(job).toBeDefined();
    expect(r.err).toContain(leasedText(job!, t.id));
    expect(r.out).not.toContain("Rollback complete");
    expect(await b.status()).toMatchObject({ commit: OLD, halted: true });
  });

  test("another runner's config-mismatch alarm holds nobody up", async () => {
    const b = await rollout();
    await b.runner("mac");
    await b.runner("old", { disabled: true });
    const id = b.platform.rows("SELECT id FROM runners WHERE name = 'old'")[0]!.id as number;
    await b.platform.running()!.submit({
      ts: b.platform.clock.now(), actor: `runner:${id}`, ticket_id: null, dedup: null, kind: "FaultRaised",
      payload: { class: "config-mismatch", subject: `R${id}`, detail: { runner: id, runner_config_hash: "d".repeat(64), server_config_hash: "e".repeat(64) } },
    } as never);
    b.after = (req) => {
      if (new URL(req.url).pathname === "/factory") b.report("mac");
    };
    const r = await b.run();
    expect(r.status, r.out + r.err).toBe(0);
    expect(b.platform.rows("SELECT id FROM faults WHERE class = 'config-mismatch' AND resolved_seq IS NULL")).toHaveLength(1);
  });
});
