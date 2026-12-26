process.env.TZ = "America/Toronto";
// T304: the settings page, `/settings`, the same document as the homepage (server/page/board.html) in happy-dom
// (server/test/board.ts): the same reads, status line and "Needs you", then the limits the factory runs with.
import { expect, test } from "vitest";
import type { HTMLElement } from "happy-dom";
import { BOARD_STYLE, openBoard, type Board, type WriteInit } from "./test/board.ts";

const MAIN = "a".repeat(40);
const NOW = Date.UTC(2026, 11, 23, 19, 5); // 14:05 in Toronto
const MIN = 60_000;

const runner = (id: number, name: string, paused_since: number | null = null) => ({
  id, name, can: ["build:factory", "review"], enabled: true, limited: false, last_seen_at: NOW - 1000, online: true, paused_since,
  since: NOW - 86400000, builds: 0, reviews: 0, failed: 0, build_ms: 0, review_ms: 0,
});

// The limits of the shipped config (factory.config.json) and the code's two, but the no-runner alarm at 10.5 minutes.
const LIMITS = {
  build_s: 2700, review_s: 1200, max_files: 60, max_bytes: 400000, max_work: 2, max_env: 2,
  stuck_s: 3600, no_runner_s: 630, outside_s: 1200, proposals_a_day: 3,
};

// The three reads, with leo-mac paused and the factory standing still for it, and an open alarm.
function reads(limits: Record<string, number> = LIMITS) {
  return {
    "/day": {
      window: { from: NOW - 86400000, to: NOW },
      jobs: [],
      runners: [runner(1, "leo-mac", NOW - 5 * MIN), runner(2, "devin")],
      merges_by_hour: Array<number>(24).fill(1),
      tickets: [{ id: 7, title: "ticket 7", phase: "idle", waiting: { on: "owner:approve", detail: null } }],
      reviewers: [],
      reviews: [],
      pauses: {
        consequences: [{ what: "The factory stands still.", why: "No reviewer is left until leo-mac is unpaused." }],
        runners: [{ id: 1, name: "leo-mac" }],
        waiting: "1 ticket waits on leo-mac.",
      },
    },
    "/factory": {
      factory: { id: 1, halted: false, halt_reason: null, main_sha: MAIN, main_seen_at: NOW - MIN, baseline_sha: MAIN, baseline: "green", tick_at: NOW },
      repo: "o/r", commit: MAIN, runners: [], db: [], door: { open: true, why: null, proposals_left: 2, checking: 0, building: 0 }, limits,
    },
    "/faults?open=1": { faults: [{ id: 3, class: "stuck", subject: "T7", resolved_seq: null, acked_seq: null }] },
  };
}

const drawn = (b: Board) => expect.poll(() => b.board.querySelector("section.needs") !== null).toBe(true);
const html = (b: Board, selector: string) => b.board.querySelector(selector)!.outerHTML;
const links = (b: Board) => [...b.board.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
const limitRows = (b: Board) => [...b.board.querySelectorAll("section.limits .limit")]
  .map((l) => [l.querySelector("b")!.textContent, l.querySelector("h3")!.textContent, l.querySelector("p")!.textContent]);

test("the status line and the block for what needs the owner are the homepage's, character for character, with a pause held", async () => {
  const home = openBoard(reads());
  const settings = openBoard(reads(), undefined, "/settings");
  await Promise.all([drawn(home), drawn(settings)]);
  expect(settings.board.querySelector("section.needs")!.className).toBe("needs held");
  expect(html(settings, "header.status")).toBe(html(home, "header.status"));
  expect(html(settings, "section.needs")).toBe(html(home, "section.needs"));
  expect(settings.board.querySelector("header.status")!.textContent).toContain("1 alarm");
  // Each comes first: the bar with the status line, then the block.
  for (const b of [home, settings]) {
    expect([...b.board.children].slice(0, 2).map((e) => e.className)).toEqual(["bar", "needs held"]);
  }
});

test("the settings page reads what the homepage reads, and again on refresh", async () => {
  const home = openBoard(reads());
  const settings = openBoard(reads(), undefined, "/settings");
  await Promise.all([drawn(home), drawn(settings)]);
  expect(settings.paths).toEqual(home.paths);
  expect(settings.paths).toEqual(["/day", "/factory", "/faults?open=1"]);
  settings.refresh();
  await expect.poll(() => settings.paths.length).toBe(6);
  expect(settings.paths.slice(3)).toEqual(["/day", "/factory", "/faults?open=1"]);
});

test("the block's button sends its PUT from the settings page too, then the page reads again", async () => {
  const sent: { path: string; init: WriteInit }[] = [];
  const b = openBoard(reads(), (path, init) => (sent.push({ path, init }), new Response("{}", { status: 200 })), "/settings");
  await drawn(b);
  const go = b.board.querySelector("section.needs button.go") as HTMLElement;
  expect([go.textContent, go.getAttribute("data-runner")]).toEqual(["unpause leo-mac", "1"]);
  go.click();
  await expect.poll(() => sent.length).toBe(1);
  expect([sent[0]!.path, sent[0]!.init.method, sent[0]!.init.body]).toEqual(["/runners/1", "PUT", '{"paused":false}']);
  await expect.poll(() => b.paths.length).toBe(6);
});

test("each page has its one link to the other and none of the other's parts", async () => {
  const home = openBoard(reads());
  const settings = openBoard(reads(), undefined, "/settings");
  await Promise.all([drawn(home), drawn(settings)]);
  await expect.poll(() => home.board.querySelector("section.health") !== null).toBe(true);
  // The homepage: `settings` at the right of its status line, outside it; its parts as before; no title, no limits.
  const homeBar = home.board.querySelector(".bar")!;
  expect([...homeBar.children].map((e) => [e.tagName, e.className, e.textContent === "settings" ? e.getAttribute("href") : null]))
    .toEqual([["HEADER", "status", null], ["A", "", "/settings"]]);
  expect(links(home)).toEqual([["settings", "/settings"], ["Tickets and commands", "/work"]]);
  expect(home.board.querySelector("h1, section.limits")).toBeNull();
  expect(home.document.title).not.toBe("Settings");
  // The settings page: `factory` back to the homepage, then the status line; the title and the limits, and nothing
  // of the homepage under the block.
  const bar = settings.board.querySelector(".bar")!;
  expect([...bar.children].map((e) => [e.tagName, e.className])).toEqual([["A", ""], ["HEADER", "status"]]);
  expect(links(settings)).toEqual([["factory", "/"]]);
  expect(settings.board.querySelector("section.work, article.card, section.health, section.panel:not(.limits), p.more")).toBeNull();
  expect([...settings.board.children].slice(2).map((e) => [e.tagName, e.className])).toEqual([["H1", "title"], ["DIV", "label"], ["SECTION", "panel limits"]]);
  expect(settings.board.querySelector("h1")!.textContent).toBe("Settings");
  expect(settings.document.title).toBe("Settings");
});

test("the eight limits under their heading, read only: times in minutes with one decimal at most", async () => {
  const b = openBoard(reads(), undefined, "/settings");
  await drawn(b);
  const label = b.board.querySelector("section.limits")!.previousElementSibling!;
  expect([label.querySelector("h2")!.textContent, label.querySelector("span")!.textContent])
    .toEqual(["Limits", "set in the repository · changed by a reviewed change and a rollout"]);
  expect(limitRows(b)).toEqual([
    ["45 min", "Build time", "a build is stopped after this"],
    ["20 min", "Review time", "a review is stopped after this"],
    ["60 files · 400,000 bytes", "Change size", "a bigger change is refused"],
    ["2 + 2", "Retries per ticket", "for the work, and for the environment"],
    ["60 min", "Stuck alarm", "a ticket nobody picks up"],
    ["10.5 min", "No-runner alarm", "work no runner can take"],
    ["20 min", "Instinct alarm", "a review left unanswered"],
    ["3 a day", "Doctor's proposals", "fixes it may propose for parked tickets"],
  ]);
  expect(b.board.querySelector("section.limits")!.querySelector("a, button, input, select, textarea, [tabindex]")).toBeNull();
});

test("each figure is its own: ten different numbers, and a time of no whole tenth rounded to one decimal", async () => {
  const b = openBoard(reads({
    build_s: 100, review_s: 360, max_files: 7, max_bytes: 1234567, max_work: 1, max_env: 4,
    stuck_s: 5400, no_runner_s: 90, outside_s: 600, proposals_a_day: 5,
  }), undefined, "/settings");
  await drawn(b);
  expect(limitRows(b).map((r) => r[0])).toEqual(["1.7 min", "6 min", "7 files · 1,234,567 bytes", "1 + 4", "90 min", "1.5 min", "10 min", "5 a day"]);
});

test("the links beside the status line are 44 px high, and a heading of the labels does not shrink", () => {
  expect(BOARD_STYLE).toMatch(/\.bar a \{[^}]*min-height: 44px;/);
  expect(BOARD_STYLE).toMatch(/\.label h2 \{[^}]*flex: none;/);
});
