import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import { OWNER_TOKEN } from "../../server/test/access.ts";
import { readPoint } from "./point.ts";
import { readUndo, undoFile } from "./rollback.ts";
import { Back, NEW, OLD, PHRASE, RUNS_OUT_S } from "./test/back.ts";

const CLI = new URL("../factory", import.meta.url).pathname;
const run = promisify(execFile);

const opened: Back[] = [];
afterEach(async () => {
  for (const b of opened.splice(0)) await b.close();
});

const id = (b: Back, table: string, name: string, column = "title") =>
  b.platform.rows(`SELECT id FROM ${table} WHERE ${column} = ?`, name)[0]!.id as number;

// Six tickets: T1 and T4 idle at the point, T2 and T3 waiting to be built; since: T3 stopped, T4 edited, T5 and T6
// made. Two keys: `old`, a service on this host, disabled since; `new`, made since. Main has T1, T2 and T5 merged.
// `newer`: the newer Worker changed the database, so the way back puts it back.
async function since(newer = true) {
  const b = new Back();
  opened.push(b);
  await b.start(newer, async (b) => {
    await b.runner("old", { flags: ["--name", "old"] });
    for (const title of ["first", "second", "third", "fourth"]) await b.post("/tickets", { title, body: "spec" });
    for (const title of ["second", "third"]) {
      const t = b.platform.rows("SELECT id, spec_hash FROM tickets WHERE title = ?", title)[0]!;
      await b.post(`/tickets/${t.id}/approve`, { spec_hash: t.spec_hash });
    }
  });
  const point = readPoint(b.file);
  if (typeof point === "string") throw new Error(point);
  await b.post(`/tickets/${id(b, "tickets", "third")}/stop`);
  await b.post(`/tickets/${id(b, "tickets", "fourth")}`, { version: 1, title: "fourth, edited", body: "spec" }, "PUT");
  for (const title of ["fifth", "sixth"]) await b.post("/tickets", { title, body: "spec" });
  await b.post(`/runners/${id(b, "runners", "old", "name")}`, {}, "DELETE");
  await b.runner("new");
  b.merged = ["T5: fifth (#55)", "Bump the lock file", "T2: second (#52)", "T1: first (#51)"];
  return { b, point, phrase: `go back to seq ${point.seq}` };
}

const listOf = (out: string): string[] => {
  const from = out.indexOf("Before you resume:");
  return from < 0 ? [] : out.slice(from, out.indexOf("Rollback complete", from)).trimEnd().split("\n");
};

const LAST = "- approvals, edits, pauses, the door and the review seats are as they were at the point: make again those made since";

const noInstall = (b: Back, out: string) => {
  expect(b.commands.filter((c) => c.tool === "sudo")).toEqual([]);
  expect(b.passwords).toBe(0);
  expect(out).not.toContain("Runners behind");
};

test("names the tickets merged since, what is built again, what is gone and the keys", async () => {
  const { b, point, phrase } = await since();
  const r = await b.run({ input: phrase });
  expect(r.status, r.out + r.err).toBe(0);
  expect(listOf(r.out)).toEqual([
    "Before you resume:",
    "- T1 was merged on main since: scripts/factory archive 1",
    "- T2 was merged on main since: scripts/factory stop 2 && scripts/factory archive 2",
    "- T3 moved on since and is built again from the start: first close its open pull request and delete its branches (factory/T3-*), or scripts/factory stop 3",
    "- T5, T6 are gone; already merged: T5; to file again: T6; close their open pull requests and delete their branches (factory/T5-*, factory/T6-*): their numbers will be given again",
    "- key R1 (old) was disabled since and works again: scripts/factory runner-disable 1",
    "- key R2 (new) was added since and no longer works",
    LAST,
  ]);
  expect(r.out.indexOf("Before you resume:")).toBeLessThan(r.out.indexOf("Rollback complete"));
  noInstall(b, r.out);
  expect(b.commands.filter((c) => c.tool === "git" && (c.args[0] === "fetch" || c.args[0] === "log")).map((c) => c.args)).toEqual([
    ["fetch", "--quiet", "origin", "main"],
    ["log", "--first-parent", `--since=${new Date(point.ts!).toISOString()}`, "--format=%s", "origin/main"],
  ]);
  expect(readUndo(undoFile(b.file))).toMatchObject({ tickets: [3, 4, 5, 6], runners: [{ id: 1, name: "old", enabled: false }, { id: 2, name: "new", enabled: true }] });

  const token = join(b.dir, "cli-token");
  writeFileSync(token, OWNER_TOKEN, { mode: 0o600 });
  const commands = r.out.match(/scripts\/factory [a-z-]+ \d+/g)!;
  expect(commands).toHaveLength(5);
  for (const command of commands) {
    await run(process.execPath, [CLI, ...command.split(" ").slice(1)], {
      env: { PATH: process.env.PATH!, FACTORY_URL: b.served!.url, FACTORY_TOKEN_FILE: token },
    });
  }
  expect(b.platform.rows("SELECT id, phase, archived FROM tickets ORDER BY id")).toEqual([
    { id: 1, phase: "idle", archived: 1 }, { id: 2, phase: "hold", archived: 1 }, { id: 3, phase: "hold", archived: 0 }, { id: 4, phase: "idle", archived: 0 },
  ]);
  expect(b.platform.rows("SELECT id, enabled FROM runners")).toEqual([{ id: 1, enabled: 0 }]);
  expect(await b.status()).toMatchObject({ halted: true });
});

test("the list comes again, and says first when git cannot say what was merged", async () => {
  const { b, point, phrase } = await since();
  const first = await b.run({ input: phrase });
  expect(first.status, first.out + first.err).toBe(0);
  b.merged = null;
  const again = await b.run({ input: "go back to commit aaaaaaa" });
  expect(again.status, again.out + again.err).toBe(0);
  noInstall(b, again.out);
  const list = listOf(again.out);
  expect(list.slice(0, 2)).toEqual([
    "Before you resume:",
    `- git cannot say what was merged on main since ${new Date(point.ts!).toISOString()}: this list takes no ticket as merged; look at main yourself`,
  ]);
  const merged = (l: string) => / was merged on main since: /.test(l);
  expect(list.filter(merged)).toEqual([]);
  const gone = (l: string) => / gone; /.test(l);
  expect(list.find(gone)).toContain("; already merged: git cannot say; to file again: those not merged; ");
  // The rest is the first run's: what git says changes nothing else.
  expect(list.slice(2).filter((l) => !gone(l))).toEqual(listOf(first.out).slice(1).filter((l) => !gone(l) && !merged(l)));
  expect(list.at(-1)).toBe(LAST);
});

test("a read of the list that fails once is made again; one that keeps failing leaves the rollback complete", async () => {
  const { b, phrase } = await since();
  // The first /factory/sql is the check for jobs queued under the other config; those after it are the list's.
  let sql = 0;
  let failing = 1;
  b.after = (req) => {
    if (new URL(req.url).pathname === "/factory/sql" && ++sql > 1 && failing-- > 0) throw new Error("not yet");
  };
  const once = await b.run({ input: phrase });
  expect(once.status, once.out + once.err).toBe(0);
  const list = listOf(once.out);
  expect(list[0]).toBe("Before you resume:");
  expect(list.at(-1)).toBe(LAST);

  sql = 0;
  failing = Infinity;
  const again = await b.run({ input: "go back to commit aaaaaaa", env: { DEPLOY_WAIT_S: RUNS_OUT_S } });
  expect(again.status, again.out + again.err).toBe(0);
  expect(again.out).not.toContain("Before you resume:");
  expect(again.out).toMatch(/The list of what to do by hand before you resume could not be made \(POST \/factory\/sql answered HTTP 500\); the rollback itself is complete: run rollback again to see the list\.\nRollback complete: /);
  expect(await b.status()).toMatchObject({ halted: true });
});

test("an undo saved by the release before still reads, and the list says it names no ticket or key", async () => {
  const { b, phrase } = await since();
  const first = await b.run({ input: phrase });
  expect(first.status, first.out + first.err).toBe(0);
  const path = undoFile(b.file);
  const { tickets: _tickets, runners: _runners, ...older } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, `${JSON.stringify(older, null, 2)}\n`, { mode: 0o600 });
  expect(readUndo(path)).toMatchObject({ database: true, tickets: null, runners: null });

  // Such an undo does not say that `old` was disabled since: its runner is waited for, and here it answers.
  b.after = (req) => {
    if (new URL(req.url).pathname === "/factory") b.report("old", OLD);
  };
  const again = await b.run({ input: "go back to commit aaaaaaa" });
  expect(again.status, again.out + again.err).toBe(0);
  const list = listOf(again.out);
  expect(list).toContain("- the undo was saved by an older release, which kept no tickets or keys of before: this list names no ticket built again or gone, and no key; look at them yourself");
  expect(list.filter((l) => / gone; |^- key |built again from the start/.test(l))).toEqual([]);
  expect(list.at(-1)).toBe(LAST);

  b.after = (req) => {
    if (new URL(req.url).pathname === "/factory" && b.platform.rows("SELECT id FROM runners WHERE name = 'new'").length) b.report("new", NEW);
  };
  const undone = await b.run({ args: ["--undo"], input: `go back to seq ${(older as { seq: number }).seq}` });
  expect(undone.status, undone.out + undone.err).toBe(0);
  expect(undone.out).toContain("Undo complete");
});

test("a way back that leaves the database keeps in its undo the tickets with an event since its base, and lists nothing", async () => {
  const { b } = await since(false);
  b.after = (req) => {
    if (new URL(req.url).pathname === "/factory" && b.platform.rows("SELECT id FROM runners WHERE name = 'new'").length) b.report("new", OLD);
  };
  const r = await b.run();
  expect(r.status, r.out + r.err).toBe(0);
  expect(r.out).not.toContain("Before you resume:");
  expect(readUndo(undoFile(b.file))).toMatchObject({
    database: false, tickets: [3, 4, 5, 6], runners: [{ id: 1, name: "old", enabled: false }, { id: 2, name: "new", enabled: true }],
  });
});

test("an undo that stopped, then the way back", async () => {
  const { b, phrase } = await since();
  const first = await b.run({ input: phrase });
  expect(first.status, first.out + first.err).toBe(0);
  const saved = readUndo(undoFile(b.file))!;
  // The undo stops before the database: it stays at the point, and the newer Worker is there.
  b.platform.refuseBookmarks = true;
  const stopped = await b.run({ args: ["--undo"], input: `go back to seq ${saved.seq}` });
  expect(stopped.status, stopped.out + stopped.err).toBe(1);
  expect(await b.status()).toMatchObject({ commit: NEW });
  b.platform.refuseBookmarks = false;
  await b.post(`/tickets/${id(b, "tickets", "first")}`, { version: 1, title: "first, edited", body: "spec" }, "PUT");

  // The database that came back knows nothing of T3, T5, T6, nor that `old` was disabled: the kept undo does.
  const again = await b.run({ input: phrase });
  expect(again.status, again.out + again.err).toBe(0);
  expect(listOf(again.out)).toEqual(listOf(first.out));
  noInstall(b, again.out);
  expect(readUndo(undoFile(b.file))).toMatchObject({
    seq: saved.seq, tickets: [1, 3, 4, 5, 6], runners: [{ id: 1, name: "old", enabled: false }, { id: 2, name: "new", enabled: true }],
  });
});

test("a number or a key's id given again", async () => {
  const { b, phrase } = await since();
  await b.post(`/runners/${id(b, "runners", "new", "name")}`, {}, "DELETE");
  const first = await b.run({ input: phrase });
  expect(first.status, first.out + first.err).toBe(0);
  // After the way back: T5 and T6 again, T6 approved, and a key with the id of `new`.
  for (const title of ["fifth again", "sixth again"]) await b.post("/tickets", { title, body: "spec" });
  const sixth = b.platform.rows("SELECT id, spec_hash FROM tickets WHERE title = 'sixth again'")[0]!;
  await b.post(`/tickets/${sixth.id}/approve`, { spec_hash: sixth.spec_hash });
  await b.runner("newer");
  expect(b.platform.rows("SELECT id FROM tickets WHERE title LIKE '% again' ORDER BY id")).toEqual([{ id: 5 }, { id: 6 }]);
  expect(id(b, "runners", "newer", "name")).toBe(2);

  const silent = await b.run({ input: PHRASE, env: { ROLLOUT_RUNNER_WAIT_S: RUNS_OUT_S } });
  expect(silent.status, silent.out + silent.err).toBe(1);
  expect(silent.err).toContain(`timed out waiting for the Worker and fresh runner reports at ${OLD} (newer(${NEW}))`);
  expect(silent.out).not.toContain("Before you resume:");

  b.after = (req) => {
    if (new URL(req.url).pathname === "/factory") b.report("newer", OLD);
  };
  const again = await b.run({ input: PHRASE });
  expect(again.status, again.out + again.err).toBe(0);
  const list = listOf(again.out);
  expect(list).toEqual([
    "Before you resume:",
    "- T1 was merged on main since: scripts/factory archive 1",
    "- T2 was merged on main since: scripts/factory stop 2 && scripts/factory archive 2",
    "- T3 moved on since and is built again from the start: first close its open pull request and delete its branches (factory/T3-*), or scripts/factory stop 3",
    "- key R1 (old) was disabled since and works again: scripts/factory runner-disable 1",
    "- key R2 (new) was added since and no longer works",
    LAST,
  ]);
  expect(list.filter((l) => /T5|T6|newer|runner-disable 2/.test(l))).toEqual([]);
});

test("a ticket whose pull request was open at the point", async () => {
  const b = new Back();
  opened.push(b);
  await b.start(true, async (b) => {
    await b.post("/tickets", { title: "open", body: "spec" });
    const t = b.platform.rows("SELECT id, spec_hash FROM tickets WHERE title = 'open'")[0]!;
    await b.post(`/tickets/${t.id}/approve`, { spec_hash: t.spec_hash });
    b.platform.rows("UPDATE tickets SET pr = 'open', pr_number = 7 WHERE id = ?", t.id!);
  });
  const point = readPoint(b.file);
  if (typeof point === "string") throw new Error(point);
  const t = id(b, "tickets", "open");
  expect(b.platform.rows("SELECT phase, pr FROM tickets WHERE id = ?", t)).toEqual([{ phase: "build", pr: "open" }]);
  await b.post(`/tickets/${t}/stop`);

  const r = await b.run({ input: `go back to seq ${point.seq}` });
  expect(r.status, r.out + r.err).toBe(0);
  expect(readUndo(undoFile(b.file))).toMatchObject({ tickets: [t] });
  expect(b.platform.rows("SELECT phase, pr FROM tickets WHERE id = ?", t)).toEqual([{ phase: "build", pr: "open" }]);
  expect(listOf(r.out)).toEqual(["Before you resume:", LAST]);
});
