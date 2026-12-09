// The simulation checks itself: a seed is a complete reproduction, and each of
// the five planted bugs of issue 09 makes it fail within 1,000 seeds. A bug is
// planted in a copy of core/ and server/, never in the tree under test.
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "../../core/test/temp.ts";
import { TICKET_ACTIONS, World } from "./world.ts";

const ROOT = new URL("../../", import.meta.url).pathname;

test("the run counts the 36 actions of spec/Ticket.tla", () => {
  expect(TICKET_ACTIONS).toHaveLength(36);
});

test("a seed is a complete reproduction: the same steps, events and outcome", async () => {
  for (const seed of [1, 2]) {
    const runs = [];
    for (let i = 0; i < 2; i++) {
      const w = new World(seed);
      const o = await w.run();
      runs.push({ o: { ...o, actions: [...o.actions] }, events: w.db.exec("SELECT * FROM events ORDER BY seq") });
    }
    expect(runs[0]!.o.failure).toBeNull();
    expect(runs[1]).toEqual(runs[0]);
  }
}, 60_000);

// Each bug: the file, each text replaced and what it becomes, and the failure it must cause.
type Bug = readonly [name: string, file: string, edits: readonly (readonly [from: string, to: string])[], caught: RegExp];
const BUGS: readonly Bug[] = [
  ["accepting a report without checking the token", "core/step.ts",
    // step's check, and the Lease reducer's fencing (Lease.nofence) behind it.
    [['j.state === "leased" && j.token === e.payload.token && ', 'j.state === "leased" && '], ["fenced: true", "fenced: false"]], /NoStaleAccept/],
  ["granting the slot while it is held", "core/step.ts",
    [["Q.nextHolder(queue, holder === null ? null : String(holder.id))", "Q.nextHolder(queue, null)"]], /SlotShape|constraint/],
  ["calling a merge while halted", "server/effects.ts",
    [["OR (SELECT halted FROM factory WHERE id = 1) = 0", "OR 1"], ["if (halted(x)) throw new Deferred(x.clock.now());", ""]], /NoHaltBreach/],
  ["counting a review for a head that moved", "core/ticket.ts",
    [['(s.jobFresh ? { ...EndJob("queued")', '(true ? { ...EndJob("queued")']], /ReviewedMerge/],
  ["retrying a failed effect without a limit", "server/effects.ts",
    [["if (answers || attempts <= delays.length) {", "if (true) {"]], /retried without a limit/],
];

function sim(dir: string, ...args: string[]): string {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "server/sim/run.ts", ...args], { cwd: dir, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(1);
  return r.stdout;
}

for (const [name, file, edits, caught] of BUGS) {
  test(`planted: ${name}, is caught within 1,000 seeds, and its seed reproduces it`, () => {
    const dir = tempDir("sim-bug-");
    for (const f of ["core", "server", "factory.config.json", "package.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    let text = readFileSync(join(dir, file), "utf8");
    for (const [from, to] of edits) {
      expect(text.split(from).length - 1, `${file} no longer holds the text the bug replaces: ${from}`).toBe(1);
      text = text.replace(from, to);
    }
    writeFileSync(join(dir, file), text);
    const found = sim(dir, "--seeds", "1000", "--first");
    const m = /^seed (\d+) failed at step (\d+) .*\n((?: {2}\S.*\n)+)/m.exec(found);
    expect(m, found).not.toBeNull();
    expect(m![3]).toMatch(caught);
    // Run alone, the seed fails at the same step, the same way.
    const again = sim(dir, "--seed", m![1]!);
    expect(again).toContain(`seed ${m![1]} failed at step ${m![2]} `);
    expect(again).toContain(m![3]!.split("\n")[0]!);
  }, 600_000);
}
