import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { LATEST_MIGRATION } from "../../server/migrations.ts";
import { RECOVERY } from "../../server/recovery.ts";
import { readPoint } from "./point.ts";
import { readUndo, undoFile } from "./rollback.ts";
import { Back, DEAD, HEADERS, INSTALL, NEW, OLD, PHRASE, RUNS_OUT_S } from "./test/back.ts";

const opened: Back[] = [];
afterEach(async () => {
  for (const b of opened.splice(0)) await b.close();
});

async function rollout(newer = true, before?: Parameters<Back["start"]>[1]) {
  const b = new Back();
  opened.push(b);
  await b.start(newer, before);
  const point = readPoint(b.file);
  if (typeof point === "string") throw new Error(point);
  return { b, point, phrase: `go back to seq ${point.seq}` };
}

const posts = (b: Back) => b.requests.filter((r) => r === `POST ${RECOVERY}`);
const deploys = (b: Back) => b.commands.filter((c) => c.tool === "npx").map((c) => c.args.at(-1));
const installs = (b: Back) => b.commands.filter((c) => c.tool === "sudo").map((c) => c.args);
const ticket = (b: Back, title = "a ticket") => b.post("/tickets", { title, body: "spec" });

test.skipIf(process.platform !== "linux")("the older Worker, then the database, then the runners; the loss and the phrase", async () => {
  const { b, point, phrase } = await rollout(true, async (b) => b.runner("mac", { flags: [] }));
  await ticket(b);
  const newer = await b.status();
  let atPost: unknown;
  b.after = async (req, response) => {
    if (req.method !== "POST" || new URL(req.url).pathname !== RECOVERY) return;
    atPost = { deploys: deploys(b), installs: installs(b), status: await b.status(), answered: response.ok };
  };
  const r = await b.run({ terminal: true, input: phrase });
  expect(r.status, r.out + r.err).toBe(0);
  expect(r.out).toContain(`${newer.last_seq - point.seq} events will be forgotten (T1).`);
  expect(r.out.indexOf("events will be forgotten")).toBeLessThan(r.out.indexOf(`Type "${phrase}"`));
  expect(r.out).toContain("The next backups go to after-rollback/");
  expect(atPost).toMatchObject({ deploys: [`BUILD_COMMIT:${OLD}`], installs: [], status: { commit: OLD, too_new: true }, answered: true });
  expect(installs(b)).toEqual([[INSTALL]]);
  expect(await b.status()).toMatchObject({ commit: OLD, migration: LATEST_MIGRATION, last_seq: point.seq, halted: true });
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, migration: LATEST_MIGRATION + 1, seq: newer.last_seq, database: true, base: point.seq });
  expect(undoFile(b.file)).toMatch(/\.undo$/);
  expect(statSync(undoFile(b.file)).mode & 0o777).toBe(0o600);
});

test("what the returned database says of a runner is old", async () => {
  const { b, phrase } = await rollout(true, async (b) => {
    await b.runner("silent");
    await b.runner("still-new");
    await b.runner("speaks");
    b.report("silent");
    b.report("speaks");
  });
  let reads = 0;
  b.after = (req, answer) => {
    if (new URL(req.url).pathname === "/factory" && answer.ok && ++reads === 3) {
      b.report("still-new", NEW);
      b.report("speaks");
    }
  };
  const r = await b.run({ input: phrase, env: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
  expect(r.status, r.out + r.err).toBe(1);
  expect(r.out).toContain("Runners behind: silent(aaaa");
  expect(r.out).toMatch(/Runners behind: [^\n]*still-new\(bbbb/);
  expect(r.out.match(/Runners behind:[^\n]*/)?.[0]).not.toContain("speaks");
  expect(r.err).toContain("timed out waiting for the Worker and fresh runner reports");
});

test("other phrases never deploy or put back the database", async () => {
  const { b, phrase } = await rollout();
  for (const input of [PHRASE, `${phrase} `, null]) {
    const r = await b.run({ input });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`Type "${phrase}"`);
    expect(r.err).toContain("confirmation did not match");
  }
  expect(deploys(b)).toEqual([]);
  expect(posts(b)).toEqual([]);
  expect(readUndo(undoFile(b.file))).toBeNull();
});

test("the undo shows its loss, then the way back can be taken once more", async () => {
  const { b, point, phrase } = await rollout();
  await ticket(b, "newer ticket");
  const newer = await b.status();
  const back = await b.run({ input: phrase });
  expect(back.status, back.out + back.err).toBe(0);
  await ticket(b, "after rollback");
  const undo = await b.run({ args: ["--undo"], input: `go back to seq ${newer.last_seq}` });
  expect(undo.status, undo.out + undo.err).toBe(0);
  expect(undo.out).toContain("1 events will be forgotten (T1).");
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "newer ticket" }]);
  expect(await b.status()).toMatchObject({ commit: NEW, migration: newer.migration, last_seq: newer.last_seq, halted: true });
  expect(existsSync(undoFile(b.file))).toBe(false);
  const again = await b.run({ input: phrase });
  expect(again.status, again.out + again.err).toBe(0);
  expect(await b.status()).toMatchObject({ commit: OLD, migration: point.migration, last_seq: point.seq });
  expect(posts(b)).toHaveLength(3);
});

test.each([false, true])("a stop between the two, then the next run (undo: %s)", async (undo) => {
  const { b, phrase } = await rollout();
  await ticket(b);
  b.platform.refuseBookmarks = true;
  const stopped = await b.run({ input: phrase });
  expect(stopped.status, stopped.out + stopped.err).toBe(1);
  expect(await b.status()).toMatchObject({ commit: OLD, too_new: true });
  const unavailable = await fetch(`${b.served!.url}/factory`, { headers: HEADERS });
  expect(unavailable.status).toBe(503);
  expect(await unavailable.text()).toContain("newer than this code's");
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, database: true });
  b.platform.refuseBookmarks = false;
  const resumed = await b.run(undo ? { args: ["--undo"], input: "go back to commit bbbbbbb" } : { input: phrase });
  expect(resumed.status, resumed.out + resumed.err).toBe(0);
  expect(deploys(b)).toEqual(undo ? [`BUILD_COMMIT:${OLD}`, `BUILD_COMMIT:${NEW}`] : [`BUILD_COMMIT:${OLD}`]);
  expect(await b.status()).toMatchObject({ commit: undo ? NEW : OLD, halted: true, too_new: false });
  expect(posts(b)).toHaveLength(undo ? 1 : 2);
});

test("a lost answer: the log says it went back", async () => {
  const { b, point, phrase } = await rollout();
  b.after = (req, response) => {
    if (req.method === "POST" && new URL(req.url).pathname === RECOVERY && response.ok) throw new Error("the answer was lost");
  };
  const r = await b.run({ input: phrase });
  expect(r.status, r.out + r.err).toBe(0);
  expect(posts(b)).toHaveLength(1);
  expect(await b.status()).toMatchObject({ commit: OLD, last_seq: point.seq, migration: point.migration });
});

test("a job still with a runner: wait for its lease before the database goes back", async () => {
  const { b, phrase } = await rollout();
  await b.runner("mac");
  await ticket(b);
  await b.post("/factory/resume");
  const t = b.platform.rows("SELECT id, spec_hash, head_sha FROM tickets")[0]!;
  await b.post(`/tickets/${t.id}/approve`, { spec_hash: t.spec_hash });
  const job = b.platform.rows("SELECT id FROM jobs WHERE state = 'queued'")[0]!.id;
  const runner = b.platform.rows("SELECT id FROM runners WHERE name = 'mac'")[0]!.id;
  const f = b.platform.rows("SELECT next_token, main_sha FROM factory")[0]!;
  await b.platform.running()!.submit({
    ts: b.platform.clock.now(), actor: `runner:${runner}`, ticket_id: null, dedup: null, kind: "LeaseGranted",
    payload: { job, runner, token: f.next_token, head_at_lease: t.head_sha, main_sha: f.main_sha },
  } as never);
  await b.post("/factory/halt");
  b.dead = true;
  let afterQuestion = false;
  let leasedReads = 0;
  let expired = false;
  b.after = async (req, response) => {
    if (!afterQuestion || req.method !== "GET" || new URL(req.url).pathname !== RECOVERY || !response.ok) return;
    const body = await response.clone().json() as { refusals: string[] };
    if (!body.refusals.some((r) => r.includes(`job ${job}`)) || ++leasedReads !== 2) return;
    expect(posts(b)).toHaveLength(0);
    b.platform.clock.advance(1_000_000);
    expired = true;
  };
  const r = await b.run({ typed: (out) => {
    if (out.includes(`Type "${DEAD}"`)) return DEAD;
    if (!out.includes(`Type "${phrase}"`)) return null;
    afterQuestion = true;
    return phrase;
  } });
  expect(r.status, r.out + r.err).toBe(0);
  expect(expired).toBe(true);
  expect(posts(b)).toHaveLength(1);
});

test("a dead newer Worker: the older one first, then the database question on the same input", async () => {
  const { b, point, phrase } = await rollout();
  await ticket(b);
  b.dead = true;
  const no = await b.run({ input: `${DEAD}\n${PHRASE}` });
  expect(no.status, no.out + no.err).toBe(1);
  expect(no.out).toContain(`Type "${DEAD}"`);
  expect(no.out).toContain(`Type "${phrase}"`);
  expect(no.err).toContain("the database was not changed");
  expect(posts(b)).toEqual([]);
  expect(await b.status()).toMatchObject({ commit: OLD, too_new: true });
  const next = await b.run({ input: phrase });
  expect(next.status, next.out + next.err).toBe(0);
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, database: true, point: expect.any(Object) });
  expect(await b.status()).toMatchObject({ commit: OLD, last_seq: point.seq, halted: true });
  expect(deploys(b)).toHaveLength(1);
  const other = await rollout();
  other.b.dead = true;
  const yes = await other.b.run({ input: `${DEAD}\n${other.phrase}` });
  expect(yes.status, yes.out + yes.err).toBe(0);
  expect(yes.out.indexOf(`Type "${DEAD}"`)).toBeLessThan(yes.out.indexOf(`Type "${other.phrase}"`));
});

test("a dead Worker whose database stays still has an undo", async () => {
  const { b } = await rollout(false);
  await ticket(b);
  const newer = await b.status();
  b.dead = true;
  const r = await b.run({ input: DEAD });
  expect(r.status, r.out + r.err).toBe(0);
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, database: false, seq: newer.last_seq });
  b.dead = false;
  const undo = await b.run({ args: ["--undo"], input: "go back to commit bbbbbbb" });
  expect(undo.status, undo.out + undo.err).toBe(0);
  expect(await b.status()).toMatchObject({ commit: NEW, last_seq: newer.last_seq });
  expect(posts(b)).toEqual([]);
});

test.each([false, true])("an older point undoes back to the Worker actually replaced (changed database: %s)", async (changed) => {
  const { b, phrase } = await rollout(false);
  const latest = "c".repeat(40);
  await b.rolloutTo(latest, changed, join(b.points, "2026-07-20T00-00-01Z-bbbbbbb.json"));
  await ticket(b, "on the latest Worker");
  const live = await b.status();
  b.dead = true;

  const back = await b.run({ args: ["--point", b.file], input: changed ? `${DEAD}\n${phrase}` : DEAD });
  expect(back.status, back.out + back.err).toBe(0);
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: latest, database: changed, seq: live.last_seq });
  expect(await b.status()).toMatchObject({ commit: OLD, halted: true });

  b.dead = false;
  const undo = await b.run({ args: ["--undo"], input: changed ? `go back to seq ${live.last_seq}` : "go back to commit ccccccc" });
  expect(undo.status, undo.out + undo.err).toBe(0);
  expect(deploys(b)).toEqual([`BUILD_COMMIT:${OLD}`, `BUILD_COMMIT:${latest}`]);
  expect(await b.status()).toMatchObject({ commit: latest, halted: true, migration: live.migration, last_seq: live.last_seq });
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "on the latest Worker" }]);
});

test.each(["", "not a commit"])("a dead Worker is replaced though Wrangler does not name its commit (%j)", async (named) => {
  const { b, point, phrase } = await rollout();
  await ticket(b);
  const newer = await b.status();
  b.dead = true;
  const back = await b.run({ input: `${DEAD}\n${phrase}`, env: { BACK_DEPLOYED_COMMIT: named } });
  expect(back.status, back.out + back.err).toBe(0);
  const line = `Wrangler does not name the commit that is replaced: rollback --undo will deploy ${NEW}.`;
  expect(back.out).toContain(`${line}\n`);
  expect(back.out.indexOf(line)).toBeLessThan(back.out.indexOf(`Type "${DEAD}"`));
  expect(deploys(b)).toEqual([`BUILD_COMMIT:${OLD}`]);
  expect(await b.status()).toMatchObject({ commit: OLD, last_seq: point.seq, halted: true });
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, database: true, seq: newer.last_seq });
});

test.each([false, true])("a dead Worker's way back that did not arrive, then once more: its undo has the newer commit (changed database: %s)", async (changed) => {
  const { b, phrase } = await rollout(changed);
  await ticket(b, "on the newer Worker");
  const newer = await b.status();
  b.dead = true;
  const input = changed ? `${DEAD}\n${phrase}` : DEAD;
  b.arrive = false;
  const lost = await b.run({ input, env: { DEPLOY_WAIT_S: RUNS_OUT_S } });
  expect(lost.status, lost.out + lost.err).toBe(1);
  expect(lost.err).toContain("did not arrive");
  expect(existsSync(undoFile(b.file))).toBe(false);

  b.arrive = true;
  const again = await b.run({ input, env: { BACK_DEPLOYED_COMMIT: OLD } });
  expect(again.status, again.out + again.err).toBe(0);
  expect(again.out).toContain(`Wrangler does not name the commit that is replaced: rollback --undo will deploy ${NEW}.`);
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, database: changed, seq: newer.last_seq });

  b.dead = false;
  const undo = await b.run({ args: ["--undo"], input: changed ? `go back to seq ${newer.last_seq}` : "go back to commit bbbbbbb" });
  expect(undo.status, undo.out + undo.err).toBe(0);
  expect(deploys(b)).toEqual([`BUILD_COMMIT:${OLD}`, `BUILD_COMMIT:${OLD}`, `BUILD_COMMIT:${NEW}`]);
  expect(await b.status()).toMatchObject({ commit: NEW, halted: true, migration: newer.migration, last_seq: newer.last_seq });
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "on the newer Worker" }]);
});

test("Wrangler is asked before the question: a Worker that answers after it is not replaced", async () => {
  const { b } = await rollout();
  await b.post("/factory/resume");
  b.dead = true;
  let atQuestion: string[] | undefined;
  const r = await b.run({ typed: (out) => {
    if (!out.includes(`Type "${DEAD}"`)) return null;
    atQuestion = b.lookups;
    b.dead = false;
    return DEAD;
  } });
  expect(r.status, r.out + r.err).toBe(1);
  expect(atQuestion).toEqual(["deployments", "versions"]);
  expect(r.err).toContain("the Worker answers again");
  expect(deploys(b)).toEqual([]);
  expect(b.lookups).toEqual(["deployments", "versions"]);
  expect(await b.status()).toMatchObject({ commit: NEW, halted: false });
});

test("and the factory ran: nothing is forgotten without --without-undo", async () => {
  const { b, point, phrase } = await rollout();
  await b.post("/factory/resume");
  b.dead = true;
  const blocked = await b.run({ input: `${DEAD}\n${phrase}` });
  expect(blocked.status, blocked.out + blocked.err).toBe(1);
  expect(blocked.err).toContain("this way back could not be undone");
  expect(blocked.err).toContain("--without-undo");
  expect(await b.status()).toMatchObject({ commit: OLD, halted: false, too_new: true });
  expect(posts(b)).toEqual([]);
  const forced = await b.run({ args: ["--without-undo"], input: phrase });
  expect(forced.status, forced.out + forced.err).toBe(0);
  expect(forced.out).toContain("this way back could not be undone");
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, point: null, database: true });
  const undo = await b.run({ args: ["--undo"], input: PHRASE });
  expect(undo.status).toBe(1);
  expect(undo.err).toContain("this way back could not be undone");
  expect(await b.status()).toMatchObject({ commit: OLD, last_seq: point.seq, halted: true });
  expect(posts(b)).toHaveLength(1);
  expect(deploys(b)).toHaveLength(1);
});

test("it stays, unless --database; an earlier way back is not repeated", async () => {
  const { b, point, phrase } = await rollout(false);
  await ticket(b);
  const unchanged = await b.run();
  expect(unchanged.status, unchanged.out + unchanged.err).toBe(0);
  expect(posts(b)).toEqual([]);
  expect((await b.status()).last_seq).toBeGreaterThan(point.seq);
  const restored = await b.run({ args: ["--database"], input: phrase });
  expect(restored.status, restored.out + restored.err).toBe(0);
  await ticket(b, "keep this one");
  const again = await b.run({ args: ["--database"], input: PHRASE });
  expect(again.status, again.out + again.err).toBe(0);
  expect(posts(b)).toHaveLength(1);
  expect(deploys(b)).toHaveLength(1);
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "keep this one" }]);
});

test("it is halted before the second question with --database", async () => {
  const { b, phrase } = await rollout(false);
  await b.post("/factory/resume");
  b.dead = true;
  let haltedAtQuestion: unknown;
  const r = await b.run({ args: ["--database", "--without-undo"], typed: (out) => {
    if (out.includes(`Type "${DEAD}"`)) return DEAD;
    if (!out.includes(`Type "${phrase}"`)) return null;
    haltedAtQuestion = b.platform.rows("SELECT halted FROM factory");
    return phrase;
  } });
  expect(r.status, r.out + r.err).toBe(0);
  expect(haltedAtQuestion).toEqual([{ halted: 1 }]);
  expect(b.requests.indexOf("POST /factory/halt")).toBeLessThan(b.requests.indexOf(`POST ${RECOVERY}`));
  expect(readUndo(undoFile(b.file))).toMatchObject({ commit: NEW, point: null });
});

test("past a fresh start, and its undo", async () => {
  const { b, phrase } = await rollout(false, async (b) => ticket(b, "before the rollout"));
  b.platform.clock.advance(10_000);
  const response = await b.platform.fetch(new Request("http://factory/factory/fresh-start", { headers: HEADERS }));
  const { confirm } = await response.json() as { confirm: string };
  await b.post("/factory/fresh-start", { confirm });
  await ticket(b, "after fresh start");
  const newer = await b.status();
  const r = await b.run({ args: ["--database"], input: phrase });
  expect(r.status, r.out + r.err).toBe(0);
  expect(r.out).toContain(`${newer.last_seq} events will be forgotten (T2).`);
  expect(readUndo(undoFile(b.file))?.base).toBe(0);
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "before the rollout" }]);
  const undo = await b.run({ args: ["--undo"], input: `go back to seq ${newer.last_seq}` });
  expect(undo.status, undo.out + undo.err).toBe(0);
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "after fresh start" }]);
});

test("--database past a fresh start saves a new undo after a code-only rollback", async () => {
  const { b, point, phrase } = await rollout(false, async (b) => ticket(b, "before the rollout"));
  await ticket(b, "before the fresh start");
  const code = await b.run();
  expect(code.status, code.out + code.err).toBe(0);
  const path = undoFile(b.file);
  expect(readUndo(path)).toMatchObject({ database: false, base: point.seq, point: expect.any(Object) });

  b.platform.clock.advance(10_000);
  const response = await b.platform.fetch(new Request("http://factory/factory/fresh-start", { headers: HEADERS }));
  const { confirm } = await response.json() as { confirm: string };
  await b.post("/factory/fresh-start", { confirm });
  await ticket(b, "after the fresh start");
  const live = await b.status();

  const back = await b.run({ args: ["--database"], input: phrase });
  expect(back.status, back.out + back.err).toBe(0);
  expect(back.out).not.toContain("The undo saved before stays");
  expect(readUndo(path)).toMatchObject({ database: true, base: 0, seq: live.last_seq, ts: live.after.ts });
  const undo = await b.run({ args: ["--undo"], input: `go back to seq ${live.last_seq}` });
  expect(undo.status, undo.out + undo.err).toBe(0);
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "after the fresh start" }]);
});

test.each([true, false])("an undo that stopped, then the way back: its undo stays (changed database: %s)", async (changed) => {
  const { b, point, phrase } = await rollout(changed);
  const args = changed ? [] : ["--database"];
  await ticket(b, "before rollback");
  const newer = await b.status();
  const back = await b.run({ args, input: phrase });
  expect(back.status, back.out + back.err).toBe(0);
  const undoPath = undoFile(b.file);
  const saved = readUndo(undoPath);
  expect(saved).toMatchObject({ commit: NEW, seq: newer.last_seq, ts: newer.after.ts, database: true, point: expect.any(Object) });

  const undoOptions = { args: ["--undo"], input: `go back to seq ${newer.last_seq}` };
  b.platform.refuseBookmarks = true;
  const stopped = await b.run(undoOptions);
  expect(stopped.status, stopped.out + stopped.err).toBe(1);
  expect(stopped.err).toContain("POST /factory/recovery");
  expect(await b.status()).toMatchObject({ commit: NEW, last_seq: point.seq });
  b.platform.refuseBookmarks = false;

  const stays = `The undo saved before stays: rollback --undo goes to seq ${newer.last_seq}.`;
  const declined = await b.run({ args, input: null });
  expect(declined.err).toContain("confirmation did not match");
  expect(declined.out).toContain(`${stays}\n`);
  expect(readUndo(undoPath)).toEqual(saved);

  b.platform.clock.advance(1000);
  await ticket(b, "after the stopped undo");
  const again = await b.run({ args, input: phrase });
  expect(again.status, again.out + again.err).toBe(0);
  const notice = `${stays} The 1 events forgotten now are in no undo.`;
  expect(again.out).toContain(`${notice}\n`);
  expect(again.out.indexOf(notice)).toBeGreaterThan(again.out.indexOf("1 events will be forgotten"));
  expect(again.out.indexOf(notice)).toBeLessThan(again.out.indexOf(`Type "${phrase}"`));
  const kept = readUndo(undoPath);
  expect(kept).toMatchObject({ ...saved, saved_at: expect.any(Number) });
  expect(kept!.saved_at).toBeGreaterThan(saved!.saved_at);

  const undo = await b.run(undoOptions);
  expect(undo.status, undo.out + undo.err).toBe(0);
  expect(await b.status()).toMatchObject({ commit: NEW, migration: newer.migration, last_seq: newer.last_seq, halted: true });
  expect(b.platform.rows("SELECT title FROM tickets")).toEqual([{ title: "before rollback" }]);
});

test("an undo that the log still holds is saved anew", async () => {
  const { b, phrase } = await rollout();
  await ticket(b, "before the failed deploy");
  const first = await b.status();
  b.fail = true;
  const failed = await b.run({ input: phrase });
  expect(failed.status, failed.out + failed.err).toBe(1);
  expect(failed.err).toContain("exit 1");
  const undoPath = undoFile(b.file);
  expect(readUndo(undoPath)).toMatchObject({ commit: NEW, seq: first.last_seq, point: expect.any(Object) });

  await ticket(b, "after the failed deploy");
  const newer = await b.status();
  b.fail = false;
  const back = await b.run({ input: phrase });
  expect(back.status, back.out + back.err).toBe(0);
  expect(back.out).not.toContain("The undo saved before stays");
  expect(newer.last_seq).toBeGreaterThan(first.last_seq);
  expect(readUndo(undoPath)).toMatchObject({ commit: NEW, seq: newer.last_seq, ts: newer.after.ts });
});
