process.env.TZ = "America/Toronto";
// The owner's page (server/page/board.html) in happy-dom (server/test/board.ts): what it reads,
// its status line, and what it says when it cannot read.
import { expect, test } from "vitest";
import type { Element, HTMLElement } from "happy-dom";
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

// The runner cards, under the Needs-you slot.
const cards = (b: Board) => [...b.document.querySelectorAll("article.card")];
const cardsDrawn = (b: Board) => expect.poll(() => cards(b).length > 0).toBe(true);
const head = (c: Element) => [c.querySelector(".head h3")!.firstChild!.textContent, c.querySelector(".head .can")?.textContent, c.querySelector(".now")!.textContent];
const dot = (c: Element) => c.querySelector(".now i")!.className;
const stats = (c: Element) => [...c.querySelectorAll(".stats > span")].map((s) => [s.querySelector("b")?.textContent ?? null, s.textContent, s.className]);
const widths = (c: Element) => [(c.querySelector(".busy i.build") as HTMLElement).style.width, (c.querySelector(".busy i.review") as HTMLElement).style.width];

const MIN = 60000;
function day(runners: Record<string, unknown>[], jobs: Record<string, unknown>[] = []) {
  const r = reads();
  return { ...r, "/day": { ...r["/day"], jobs, runners: runners.map((x, i) => ({ ...runner(i + 1, true, true), ...x })) } };
}
const job = (runner: number, kind: string, ticket: number, start: number, end: number | null, outcome = "ok") =>
  ({ job: ticket * 10, runner, kind, ticket, pr: null, start, end, outcome });

test("the runner cards come under the Needs-you slot, one per runner in the order of /day", async () => {
  const b = openBoard(reads());
  await cardsDrawn(b);
  const label = b.document.querySelector("section.needs + .label")!;
  expect([label.querySelector("h2")!.textContent, label.querySelector("span")!.textContent]).toEqual(["Runners · 24 h", "builds above · reviews below"]);
  expect(cards(b).map((c) => c.querySelector("h3")!.firstChild!.textContent)).toEqual(["mac-1", "mac-2", "mac-3", "mac-4", "mac-5"]);
  expect(head(cards(b)[4]!)).toEqual(["mac-5", "BUILDS · REVIEWS", "disabled"]);
});

test("a runner building: what it can do, its ticket with a green pulsing dot, its numbers and its bar", async () => {
  const b = openBoard(day([{
    can: ["build:factory", "review"], builds: 31, reviews: 31, failed: 3, build_ms: 3 * 3600000, review_ms: 2 * 3600000,
  }], [job(1, "build", 158, NOW - 300 * MIN, NOW - 200 * MIN), job(1, "build", 160, NOW - 6 * MIN, null, "running")]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  expect(head(c)).toEqual(["mac-1", "BUILDS FACTORY · REVIEWS", "building T160 · 6m in"]);
  expect(dot(c)).toBe("dot pulse");
  expect(stats(c)).toEqual([["31", "31builds", ""], ["31", "31reviews", ""], ["3", "3failed", "bad"], ["21%", "21%busy", ""]]);
  expect(c.querySelector(".stats .of")).toBeNull();
  expect(widths(c)).toEqual(["12.500%", "8.333%"]);
});

test("a runner reviewing has a blue pulsing dot; one of each is singular and 0 failed is not coral", async () => {
  const b = openBoard(day([{ can: ["review"], reviews: 1, builds: 1 }], [job(1, "review", 161, NOW - 60 * 1000, null, "running")]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  expect(head(c)).toEqual(["mac-1", "REVIEWS", "reviewing T161 · 1m in"]);
  expect(dot(c)).toBe("dot blue pulse");
  expect(stats(c)).toEqual([["1", "1build", ""], ["1", "1review", ""], ["0", "0failed", ""], ["0%", "0%busy", ""]]);
  expect(c.querySelectorAll(".bad").length).toBe(0);
});

test("an idle runner says when its last job ended, or that it had none", async () => {
  const b = openBoard(day([{}, {}], [
    job(1, "build", 150, NOW - 600 * MIN, NOW - 500 * MIN), job(1, "review", 151, NOW - 300 * MIN, NOW - 222 * MIN),
  ]));
  await cardsDrawn(b);
  expect(head(cards(b)[0]!)[2]).toBe("idle · last job 3h 42m ago");
  expect(dot(cards(b)[0]!)).toBe("dot dim");
  expect(head(cards(b)[1]!)[2]).toBe("idle · no job in 24 h");
});

test("a limited runner is paused", async () => {
  const b = openBoard(day([{ limited: true }], [job(1, "build", 150, NOW - 300 * MIN, NOW - 222 * MIN)]));
  await cardsDrawn(b);
  expect(head(cards(b)[0]!)[2]).toBe("paused: usage limit · last job 3h 42m ago");
  expect(dot(cards(b)[0]!)).toBe("dot dim");
});

test("a runner not seen says since when, or that it never was", async () => {
  const b = openBoard(day([{ online: false, last_seen_at: NOW - 60 * MIN }, { online: false, last_seen_at: null }]));
  await cardsDrawn(b);
  expect(head(cards(b)[0]!)[2]).toBe("not seen since 13:05");
  expect(head(cards(b)[1]!)[2]).toBe("never seen");
  expect(cards(b).map(dot)).toEqual(["dot dim", "dot dim"]);
});

test("a runner added today: its shares are of the time since it was added", async () => {
  const b = openBoard(day([{ since: NOW - 228 * MIN, build_ms: 57 * MIN, review_ms: 11.4 * MIN }]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  expect(widths(c)).toEqual(["25.000%", "5.000%"]);
  expect(stats(c)[3]).toEqual(["30%", "30%busy", ""]);
  expect(c.querySelector(".stats .of")!.textContent).toBe("of 3.8 h since added");
});

test("a runner's name is text, never markup", async () => {
  const b = openBoard(day([{ name: "<b>x</b>" }]));
  await cardsDrawn(b);
  const h3 = cards(b)[0]!.querySelector("h3")!;
  expect(h3.firstChild!.textContent).toBe("<b>x</b>");
  expect(h3.querySelector("b")).toBeNull();
});
