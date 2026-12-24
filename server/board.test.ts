process.env.TZ = "America/Toronto";
// The owner's page (server/page/board.html) in happy-dom (server/test/board.ts): what it reads,
// its status line, and what it says when it cannot read.
import { expect, test } from "vitest";
import { openBoard, type Board } from "./test/board.ts";

const MAIN = "a".repeat(40);
const OTHER = "b".repeat(40);
const NOW = Date.UTC(2026, 11, 23, 19, 5); // 14:05 in Toronto

const runner = (id: number, enabled: boolean, online: boolean) => ({
  id, name: `mac-${id}`, can: ["build", "review"], enabled, limited: false, last_seen_at: online ? NOW - 1000 : null,
  online, since: NOW - 86400000, builds: 0, reviews: 0, failed: 0, build_ms: 0, review_ms: 0,
});

const factoryRow = {
  id: 1, halted: false, halt_reason: null, halt_seq: null, main_sha: MAIN, main_seen_at: NOW - 60000,
  baseline_sha: MAIN, baseline: "green", next_token: 1, config_hash: "c".repeat(64), tick_at: NOW,
};

// The three reads of a healthy factory, with `factory` and `faults` changed by the test.
function reads(factory: Partial<typeof factoryRow> | Record<string, unknown> = {}, faults: unknown[] = [], commit: string | null = MAIN) {
  return {
    "/day": {
      window: { from: NOW - 86400000, to: NOW },
      jobs: [],
      runners: [runner(1, true, true), runner(2, true, true), runner(3, true, true), runner(4, true, false), runner(5, false, true)],
    },
    "/factory": { factory: { ...factoryRow, ...factory }, repo: "o/r", commit, runners: [], db: [] },
    "/faults?open=1": { faults },
  };
}

// The status line's parts, as the middle dots between them part them.
const status = (b: Board) => [...b.document.querySelectorAll("header.status > span")].map((s) => s.textContent).join(" · ");
const drawn = (b: Board) => expect.poll(() => b.board.querySelector("header.status") !== null).toBe(true);

test("a healthy factory: running, main deployed, CI passing, the live runners, and the time of the read", async () => {
  const b = openBoard(reads());
  expect(b.board.textContent).toBe("Reading…");
  await drawn(b);
  expect(status(b)).toBe("RUNNING · deployed = main · CI passing · 3 runners live · 14:05");
  const run = b.document.querySelector("header.status > span.run")!;
  expect([run.className, run.querySelector("i")!.className]).toEqual(["run", "dot pulse"]);
  expect(b.document.querySelector("header.status > span:last-child")!.className).toBe("when");
  expect(b.document.querySelectorAll("header.status .bad").length).toBe(0);
  const needs = b.document.querySelector("section.needs")!;
  expect([needs.querySelector("h2")!.textContent, needs.querySelector("span")!.textContent]).toEqual(["NEEDS YOU", "reserved — nothing here yet"]);
});

test("a halted factory says why, in coral with a steady dot", async () => {
  const b = openBoard(reads({ halted: true, halt_reason: "baseline" }));
  await drawn(b);
  expect(status(b)).toBe("HALTED (baseline) · deployed = main · CI passing · 3 runners live · 14:05");
  const run = b.document.querySelector("header.status > span.run")!;
  expect([run.className, run.querySelector("i")!.className]).toEqual(["run bad", "dot bad"]);
});

test("CI red on main is failing, in coral", async () => {
  const b = openBoard(reads({ baseline: "red" }));
  await drawn(b);
  expect(status(b)).toBe("RUNNING · deployed = main · CI failing · 3 runners live · 14:05");
  expect([...b.document.querySelectorAll("header.status .bad")].map((e) => e.textContent)).toEqual(["CI failing"]);
});

test("a baseline of another commit than main is unknown, and so is one still probing", async () => {
  const other = openBoard(reads({ baseline_sha: OTHER, baseline: "green" }));
  await drawn(other);
  expect(status(other)).toBe("RUNNING · deployed = main · CI unknown · 3 runners live · 14:05");
  const probing = openBoard(reads({ baseline: "probing" }));
  await drawn(probing);
  expect(status(probing)).toBe("RUNNING · deployed = main · CI unknown · 3 runners live · 14:05");
});

test("a deploy behind main is not coral, and an unknown commit or main is a question", async () => {
  const behind = openBoard(reads({}, [], OTHER));
  await drawn(behind);
  expect(status(behind)).toBe("RUNNING · deployed ≠ main · CI passing · 3 runners live · 14:05");
  expect(behind.document.querySelectorAll("header.status .bad").length).toBe(0);
  const unknown = openBoard(reads({ main_sha: null, baseline_sha: null, baseline: "unknown" }, [], OTHER));
  await drawn(unknown);
  expect(status(unknown)).toBe("RUNNING · deployed ? main · CI unknown · 3 runners live · 14:05");
});

test("an open fault is an alarm, in coral", async () => {
  const b = openBoard(reads({}, [{ id: 7, class: "config-mismatch", subject: "R1", resolved_seq: null, acked_seq: null }]));
  await drawn(b);
  expect(status(b)).toBe("RUNNING · deployed = main · CI passing · 3 runners live · 1 alarm · 14:05");
  expect([...b.document.querySelectorAll("header.status .bad")].map((e) => e.textContent)).toEqual(["1 alarm"]);
});

test("the page reads its three parts, and reads them again on refresh", async () => {
  const b = openBoard(reads());
  await drawn(b);
  expect(b.paths).toEqual(["/day", "/factory", "/faults?open=1"]);
  b.refresh();
  await expect.poll(() => b.paths.length).toBe(6);
  expect(b.paths.slice(3)).toEqual(["/day", "/factory", "/faults?open=1"]);
});

test("a read refused for want of a sign-in says so", async () => {
  const b = openBoard({});
  await expect.poll(() => b.board.textContent).toBe("Could not read the factory: not signed in");
});
