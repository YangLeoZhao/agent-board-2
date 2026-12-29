process.env.TZ = "America/Toronto";
// The owner's page (server/page/board.html) in happy-dom (server/test/board.ts): what it reads,
// its status line, and what it says when it cannot read.
import { expect, test } from "vitest";
import type { Element, HTMLElement } from "happy-dom";
import { BOARD_STYLE, openBoard, type Board, type WriteInit } from "./test/board.ts";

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
      merges_by_hour: Array<number>(24).fill(1),
      tickets: [] as Record<string, unknown>[],
      reviewers: [] as Record<string, unknown>[],
      reviews: [] as Record<string, unknown>[],
    },
    "/factory": { factory: { ...factoryRow, ...factory }, repo: "o/r", commit, runners: [], db: [], door: { open: true, why: null, proposals_left: 2, checking: 0, building: 0 } },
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
  expect([needs.querySelector("h2")!.textContent, needs.querySelector("span")!.textContent]).toEqual(["NEEDS YOU", "nothing right now"]);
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

test("a last tick more than two minutes before the read is a stopped clock, in coral with a steady dot; at two minutes it is not", async () => {
  const stopped = openBoard(reads({ tick_at: NOW - 2 * MIN - 1000 }));
  await drawn(stopped);
  expect(status(stopped)).toBe("CLOCK STOPPED (last tick 14:02) · deployed = main · CI passing · 3 runners live · 14:05");
  const run = stopped.document.querySelector("header.status > span.run")!;
  expect([run.className, run.querySelector("i")!.className]).toEqual(["run bad", "dot bad"]);
  const at = openBoard(reads({ tick_at: NOW - 2 * MIN }));
  await drawn(at);
  expect(status(at)).toBe("RUNNING · deployed = main · CI passing · 3 runners live · 14:05");
  const never = openBoard(reads({ tick_at: null }));
  await drawn(never);
  expect(status(never)).toBe("RUNNING · deployed = main · CI passing · 3 runners live · 14:05");
});

test("a halted factory with an old tick says both: the halt first, then the stopped clock as a part of its own, in coral", async () => {
  const b = openBoard(reads({ halted: true, halt_reason: "baseline", tick_at: NOW - 7 * MIN }));
  await drawn(b);
  expect(status(b)).toBe("HALTED (baseline) · CLOCK STOPPED (last tick 13:58) · deployed = main · CI passing · 3 runners live · 14:05");
  expect([...b.document.querySelectorAll("header.status > span")].slice(0, 2).map((s) => s.className)).toEqual(["run bad", "bad"]);
});

// happy-dom draws no pseudo-element and has no layout, so these pin the style by its text.
test("a tap leaves no wash on the timeline, and the status dots stand before a part, clipped where it begins a line", () => {
  expect(BOARD_STYLE).toContain("overflow: hidden; cursor: pointer; -webkit-tap-highlight-color: transparent; }");
  expect(BOARD_STYLE).toContain(".status { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 27px; overflow: hidden;");
  expect(BOARD_STYLE).toContain(".status > span:not(.run, .when) { position: relative; }");
  expect(BOARD_STYLE).toContain('.status > span:not(.run, .when)::before { content: "·"; position: absolute; right: 100%; margin-right: 10px; color: var(--faint); }');
  expect(BOARD_STYLE).not.toContain('::after { content: "·"');
});

// The link to the old page (server/page/index.html at /work): its text and where it goes.
const more = (b: Board) => {
  const a = b.board.querySelector("p.more > a")!;
  return [a.textContent, a.getAttribute("href")];
};

test("the page reads its three parts, and reads them again on refresh", async () => {
  const b = openBoard(reads());
  await drawn(b);
  expect(b.paths).toEqual(["/day", "/factory", "/faults?open=1"]);
  b.refresh();
  await expect.poll(() => b.paths.length).toBe(6);
  expect(b.paths.slice(3)).toEqual(["/day", "/factory", "/faults?open=1"]);
});

test("a read refused for want of a sign-in says so, with the way to the old page under it", async () => {
  const b = openBoard({});
  await expect.poll(() => b.board.firstElementChild?.textContent).toBe("Could not read the factory: not signed in");
  expect([...b.board.children].map((e) => [e.tagName, e.className])).toEqual([["P", "bad"], ["P", "more"]]);
  expect(more(b)).toEqual(["Tickets and commands", "/work"]);
});

// The backlog, between the Needs-you slot and the runners: the open tickets of /day in their groups.
const ticket = (id: number, phase: string, on = "nothing", detail: string | null = null, title = `ticket ${id}`) =>
  ({ id, title, phase, waiting: { on, detail } });
function backlog(tickets: Record<string, unknown>[], jobs: Record<string, unknown>[] = [], faults: unknown[] = []) {
  const r = reads({}, faults);
  return { ...r, "/day": { ...r["/day"], tickets, jobs } };
}
const work = (b: Board) => b.document.querySelector("section.work")!;
const workDrawn = (b: Board) => expect.poll(() => b.document.querySelector("section.work") !== null).toBe(true);
// Each group heading as [heading, note], each ticket as [number, title, its words' class, its dot, its words].
const rows = (b: Board) => [...work(b).querySelectorAll(".group, .item")].map((e) => e.className === "group"
  ? [e.querySelector("h3")!.textContent, e.querySelector("span")!.textContent]
  : [...e.children].map((c) => c.tagName === "BUTTON" ? `button: ${c.textContent}` : c.className === "id" || c.className === "" ? c.textContent : [c.className, c.querySelector("i")!.className, c.textContent]));
const counts = (b: Board) => [work(b).querySelector(".top .big")!.className, ...[...work(b).querySelectorAll(".top b")].map((x) => x.textContent),
  ...[...work(b).querySelectorAll(".top span")].map((x) => x.textContent)];
const sentence = (b: Board) => [...work(b).querySelectorAll("p.quiet")].map((p) => p.textContent);
const readyIds = (b: Board) => {
  const all = [...work(b).querySelectorAll(".group, .item")];
  return all.slice(all.findIndex((e) => e.querySelector("h3")?.textContent === "Ready, not released") + 1)
    .map((e) => e.querySelector(".id")?.textContent).filter((x) => x !== undefined);
};
const button = (b: Board) => work(b).querySelector("button.all") as HTMLElement | null;

test("the backlog comes right after the Needs-you slot, under its heading and note", async () => {
  const b = openBoard(reads());
  await workDrawn(b);
  const label = b.document.querySelector("section.needs + .label")!;
  expect([label.querySelector("h2")!.textContent, label.querySelector("span")!.textContent]).toEqual(["Backlog", "low under 5 ready"]);
  expect(label.nextElementSibling).toBe(work(b));
  expect(work(b).className).toBe("panel work");
  expect(BOARD_STYLE).toContain(".work .mini { margin: 0; padding: 0; border: 0; }\n.work .low { color: var(--coral); }");
  expect(BOARD_STYLE.indexOf(".work .mini {")).toBeLessThan(BOARD_STYLE.indexOf("\n.mini {"));
});

test("every phase in its group, in the order of the groups and then of the ids, each with its words and dot", async () => {
  const b = openBoard(backlog([
    ticket(101, "idle", "owner:approve"),
    ticket(102, "build", "job:running"),
    ticket(103, "build", "runner:busy"),
    ticket(104, "review", "job:running"),
    ticket(105, "review", "runner:none-online"),
    ticket(106, "hold", "owner:approve", "stopped"),
    ticket(107, "hold", "owner:approve", "edited"),
    ticket(108, "parked", "owner:approve", "budget-work"),
    ticket(109, "owner", "owner:github-review", "changes requested"),
    ticket(110, "ci", "owner:resume", "baseline"),
    ticket(111, "queued", "merge-slot"),
    ticket(112, "merge", "github:merge"),
    ticket(113, "merging", "github:merge"),
    ticket(114, "build", "runner:model-limit"),
    ticket(115, "ci", "ci"),
    ticket(116, "review", "runner:busy"),
    ticket(117, "parked", "owner:approve", null),
  ], [job(2, "build", 102, NOW - 6 * MIN, null, "running"), job(9, "review", 104, NOW - 3 * MIN, null, "running"),
    job(1, "build", 115, NOW - 60 * MIN, NOW - 50 * MIN)]));
  await workDrawn(b);
  expect(counts(b)).toEqual(["big low", "1", "7", "4", "ready", "in progress", "waiting"]);
  expect(sentence(b)).toEqual(["Running low: under 5 tickets. Time to write more."]);
  const owner = (id: number) => [`T${id}`, `ticket ${id}`, ["doing", "dot blue", "in the owner's review"]];
  const stopped = (id: number, words: string) => [`T${id}`, `ticket ${id}`, ["doing bad", "dot bad", words]];
  const moving = (id: number, dot: string, words: string) => [`T${id}`, `ticket ${id}`, ["doing", dot, words]];
  const waiting = (id: number, words: string) => [`T${id}`, `ticket ${id}`, ["doing", "dot dim", words]];
  expect(rows(b)).toEqual([
    ["Stopped, needs a person", ""],
    stopped(106, "stopped"), stopped(107, "stopped · edited"), stopped(108, "parked · budget-work"), stopped(117, "parked"),
    ["In progress", ""],
    moving(102, "dot pulse", "building · mac-2 · 6m in"), moving(104, "dot blue pulse", "reviewing · R9 · 3m in"),
    moving(110, "dot pulse", "in CI · factory halted"), moving(111, "dot pulse", "in line to merge"),
    moving(112, "dot pulse", "merging"), moving(113, "dot pulse", "merging"), moving(115, "dot pulse", "in CI"),
    ["In the owner's review", ""],
    owner(109),
    ["Released, waiting for a runner", ""],
    waiting(103, "to build"), waiting(105, "to review · no runner online"),
    waiting(114, "to build · runners at their usage limit"), waiting(116, "to review"),
    ["Ready, not released", "oldest first"],
    ["T101", "ticket 101"],
  ]);
});

test("a review waiting for the reviewer outside alone is in progress, and says whom it waits for (T206)", async () => {
  const b = openBoard(backlog([ticket(1, "review", "reviewer:outside", "instinct"), ticket(2, "review", "runner:busy")]));
  await workDrawn(b);
  expect(counts(b)).toEqual(["big low", "0", "1", "1", "ready", "in progress", "waiting"]);
  expect(rows(b)).toEqual([
    ["In progress", ""], ["T1", "ticket 1", ["doing", "dot blue pulse", "reviewing · waits for instinct"]],
    ["Released, waiting for a runner", ""], ["T2", "ticket 2", ["doing", "dot dim", "to review"]],
  ]);
});

test("tickets that wait for other tickets are a group after those that wait for a runner, and count as waiting; a blocked one says by which, in coral (T344)", async () => {
  const b = openBoard(backlog([
    ticket(1, "build", "ticket:after", "T3, T4"),
    ticket(2, "build", "runner:busy"),
    ticket(5, "build", "ticket:blocked", "T3 parked"),
    ticket(6, "build", "owner:resume"),
  ]));
  await workDrawn(b);
  expect(counts(b)).toEqual(["big low", "0", "0", "4", "ready", "in progress", "waiting"]);
  expect(rows(b)).toEqual([
    ["Released, waiting for a runner", ""],
    ["T2", "ticket 2", ["doing", "dot dim", "to build"]], ["T6", "ticket 6", ["doing", "dot dim", "to build · factory halted"]],
    ["Released, waiting for other tickets", ""],
    ["T1", "ticket 1", ["doing", "dot dim", "after T3, T4"]], ["T5", "ticket 5", ["doing bad", "dot bad", "blocked: T3 parked"]],
  ]);
});

test("five ready is not low; four is, in coral; none says the backlog is empty, after the work below or not", async () => {
  const ready = (n: number) => Array.from({ length: n }, (_, i) => ticket(i + 1, "idle", "owner:approve"));
  const five = openBoard(backlog(ready(5)));
  await workDrawn(five);
  expect([counts(five), sentence(five)]).toEqual([["big", "5", "0", "0", "ready", "in progress", "waiting"], []]);
  expect(work(five).querySelectorAll(".low").length).toBe(0);
  expect([...work(five).querySelectorAll(".group h3")].map((h) => h.textContent)).toEqual(["Ready, not released"]);
  const four = openBoard(backlog(ready(4)));
  await workDrawn(four);
  expect([counts(four)[0], sentence(four)]).toEqual(["big low", ["Running low: under 5 tickets. Time to write more."]]);
  const after = "The backlog is empty. After the work below, the factory has nothing to build.";
  const moving = openBoard(backlog([ticket(1, "ci", "ci")]));
  await workDrawn(moving);
  expect([counts(moving), sentence(moving)]).toEqual([["big low", "0", "1", "0", "ready", "in progress", "waiting"], [after]]);
  expect(rows(moving).map((r) => r[0])).toEqual(["In progress", "T1"]);
  const waiting = openBoard(backlog([ticket(1, "build", "runner:busy")]));
  await workDrawn(waiting);
  expect(sentence(waiting)).toEqual([after]);
  const empty = "The backlog is empty, and the factory has nothing to build.";
  const stopped = openBoard(backlog([ticket(1, "hold", "owner:approve", "stopped")]));
  await workDrawn(stopped);
  expect([counts(stopped)[0], sentence(stopped), rows(stopped).map((r) => r[0])]).toEqual(["big low", [empty], ["Stopped, needs a person", "T1"]]);
  const none = openBoard(backlog([]));
  await workDrawn(none);
  expect([counts(none)[0], sentence(none), rows(none)]).toEqual(["big low", [empty], []]);
});

test("of seven ready the five oldest are shown; the button shows all and back, keeps the focus, and holds over a refresh", async () => {
  const b = openBoard(backlog(Array.from({ length: 7 }, (_, i) => ticket(i + 1, "idle", "owner:approve"))));
  await workDrawn(b);
  expect(readyIds(b)).toEqual(["T1", "T2", "T3", "T4", "T5"]);
  expect(counts(b).slice(0, 2)).toEqual(["big", "7"]);
  expect(button(b)!.textContent).toBe("2 more");
  expect(button(b)!.getAttribute("type")).toBe("button");
  const holder = button(b)!.parentElement!;
  expect([holder.className, holder.children.length, holder.firstElementChild!.tagName, holder.firstElementChild!.textContent]).toEqual(["item", 2, "SPAN", ""]);
  const old = work(b);
  button(b)!.click();
  expect(work(b)).not.toBe(old);
  expect(readyIds(b)).toEqual(["T1", "T2", "T3", "T4", "T5", "T6", "T7"]);
  expect(button(b)!.textContent).toBe("show fewer");
  expect(b.document.activeElement).toBe(button(b));
  const before = work(b);
  b.refresh();
  await expect.poll(() => work(b) !== before).toBe(true);
  expect([readyIds(b).length, button(b)!.textContent]).toEqual([7, "show fewer"]);
  button(b)!.click();
  expect([readyIds(b).length, button(b)!.textContent]).toEqual([5, "2 more"]);
  expect(b.document.activeElement).toBe(button(b));
  const five = openBoard(backlog(Array.from({ length: 5 }, (_, i) => ticket(i + 1, "idle", "owner:approve"))));
  await workDrawn(five);
  expect([readyIds(five).length, button(five)]).toEqual([5, null]);
});

test("the owner's review is a normal step in blue; only an open wait-owner alarm for the ticket stops it, in coral", async () => {
  const tickets = [ticket(1, "idle", "owner:approve"), ticket(2, "ci", "ci"), ticket(3, "build", "runner:busy"),
    ticket(4, "hold", "owner:approve", "stopped"), ticket(5, "parked", "owner:approve", "budget-work"),
    ticket(9, "owner", "owner:github-review")];
  const review = ["T9", "ticket 9", ["doing", "dot blue", "in the owner's review"]];
  const late = ["T9", "ticket 9", ["doing bad", "dot bad", "waits for the owner's review on GitHub"]];
  const stopped = [["Stopped, needs a person", ""], ["T4", "ticket 4", ["doing bad", "dot bad", "stopped"]],
    ["T5", "ticket 5", ["doing bad", "dot bad", "parked · budget-work"]]];
  const moving = [["In progress", ""], ["T2", "ticket 2", ["doing", "dot pulse", "in CI"]]];
  const rest = [["Released, waiting for a runner", ""], ["T3", "ticket 3", ["doing", "dot dim", "to build"]],
    ["Ready, not released", "oldest first"], ["T1", "ticket 1"]];
  const inReview = [...stopped, ...moving, ["In the owner's review", ""], review, ...rest];
  const counted = ["big low", "1", "1", "1", "ready", "in progress", "waiting"];
  for (const faults of [[], [{ class: "wait-owner", subject: "T8" }], [{ class: "parked", subject: "T9" }], [{ class: "stuck", subject: "T9" }]]) {
    const b = openBoard(backlog(tickets, [], faults));
    await workDrawn(b);
    expect([faults, rows(b), counts(b)]).toEqual([faults, inReview, counted]);
    expect(work(b).querySelector(".bad .dot.blue, .dot.blue.pulse")).toBeNull();
  }
  const b = openBoard(backlog(tickets, [], [{ class: "stuck", subject: "T2" }, { class: "wait-owner", subject: "T9" }]));
  await workDrawn(b);
  expect(rows(b)).toEqual([...stopped, late, ...moving, ...rest]);
  expect(counts(b)).toEqual(counted);
});

test("the button's redraw keeps a ticket in the owner's review, and one stopped by its alarm stopped", async () => {
  const ready = Array.from({ length: 7 }, (_, i) => ticket(i + 1, "idle", "owner:approve"));
  const b = openBoard(backlog([...ready, ticket(8, "owner", "owner:github-review"), ticket(9, "owner", "owner:github-review")], [],
    [{ class: "wait-owner", subject: "T9" }]));
  await workDrawn(b);
  const groups = () => [...work(b).querySelectorAll(".group h3")].map((h) => h.textContent);
  const where = () => [groups(), rows(b).find((r) => r[0] === "T8"), rows(b).find((r) => r[0] === "T9")];
  const expected = [["Stopped, needs a person", "In the owner's review", "Ready, not released"],
    ["T8", "ticket 8", ["doing", "dot blue", "in the owner's review"]],
    ["T9", "ticket 9", ["doing bad", "dot bad", "waits for the owner's review on GitHub"]]];
  expect(where()).toEqual(expected);
  button(b)!.click();
  expect(readyIds(b)).toEqual(["T1", "T2", "T3", "T4", "T5", "T6", "T7"]);
  expect(where()).toEqual(expected);
  button(b)!.click();
  expect(readyIds(b).length).toBe(5);
  expect(where()).toEqual(expected);
});

test("a ticket's title is text, never markup", async () => {
  const b = openBoard(backlog([ticket(1, "idle", "owner:approve", null, "<b>x</b>"), ticket(2, "ci", "ci", null, "<b>y</b>")]));
  await workDrawn(b);
  expect([...work(b).querySelectorAll(".item > span:nth-child(2)")].map((s) => s.textContent)).toEqual(["<b>y</b>", "<b>x</b>"]);
  expect(work(b).querySelector(".item b")).toBeNull();
});

// The outside reviewers and the reviews of /day, which an outside reviewer's card draws (T220).
const SINCE = NOW - 3600000; // an hour before the read
const reviewer = (id: number, name: string, enabled = true, asked_at: number | null = NOW - 180000) => ({ id, name, enabled, asked_at });
const review = (job: number, answers: Record<string, unknown>[] = [], over: Record<string, unknown> = {}) =>
  ({ job, ticket: 100 + job, title: `review ${job}`, pr: 50 + job, since: SINCE, gone: null, answers, ...over });
const answer = (runner: number, verdict: string, minutes: number, over: Record<string, unknown> = {}) =>
  ({ runner, verdict, findings: [], at: SINCE + minutes * 60000, late: false, moved: false, ...over });
const pageDrawn = (b: Board) => expect.poll(() => b.board.querySelector("section.health") !== null).toBe(true);
const headings = (b: Board) => [...b.document.querySelectorAll(".label")].map((l) => [l.querySelector("h2")!.textContent, l.querySelector("span")!.textContent]);

// T219: a ticket's number links to its pull request on GitHub, only for a plain owner/name and a whole number above zero.
const links = (b: Board, selector = "a.id") => [...b.board.querySelectorAll(selector)].map((a) =>
  [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")]);
const pull = (pr: number) => `https://github.com/o/r/pull/${pr}`;
function linked(tickets: Record<string, unknown>[], repo?: unknown) {
  const r = reads();
  const factory: Record<string, unknown> = { ...r["/factory"], repo };
  if (repo === undefined) delete factory.repo;
  return { ...r, "/day": { ...r["/day"], tickets }, "/factory": factory };
}

test("a ticket's number with a pull request links to it in a new tab; one without stays text", async () => {
  const b = openBoard(linked([{ ...ticket(7, "ci", "ci"), pr: 489 }, { ...ticket(8, "idle", "owner:approve"), pr: null }], "o/r"));
  await pageDrawn(b);
  expect(links(b)).toEqual([["T7", pull(489), "_blank", "noreferrer noopener"]]);
  expect(work(b).querySelector(".item a.id")!.parentElement!.firstElementChild!.tagName).toBe("A");
  const ready = [...work(b).querySelectorAll(".item")].find((e) => e.textContent!.startsWith("T8"))!;
  expect([ready.firstElementChild!.tagName, ready.firstElementChild!.className, ready.querySelector("a")]).toEqual(["SPAN", "id", null]);
  expect(rows(b).filter((r) => r[0] === "T7" || r[0] === "T8").map((r) => r.slice(0, 2))).toEqual([["T7", "ticket 7"], ["T8", "ticket 8"]]);
});

test("no number links with a repo that is not owner/name, or a pull request that is not a whole number above zero", async () => {
  for (const repo of ["o/r/x", "javascript:alert(1)", undefined, null, 7]) {
    const b = openBoard(linked([{ ...ticket(7, "ci", "ci"), pr: 489 }], repo));
    await pageDrawn(b);
    expect([repo, links(b)]).toEqual([repo, []]);
  }
  for (const pr of [0, -1, 1.5, "12", "12/../../x", 2 ** 53]) {
    const b = openBoard(linked([{ ...ticket(7, "ci", "ci"), pr }], "o/r"));
    await pageDrawn(b);
    expect([pr, links(b)]).toEqual([pr, []]);
    expect([...b.board.querySelectorAll(".item .id")].map((e) => [e.tagName, e.textContent])).toEqual([["SPAN", "T7"]]);
  }
});

test("the show-all button's redraws keep the links", async () => {
  const ready = Array.from({ length: 7 }, (_, i) => ({ ...ticket(i + 1, "idle", "owner:approve"), pr: i === 6 ? 70 : null }));
  const b = openBoard(linked([{ ...ticket(9, "ci", "ci"), pr: 489 }, ...ready], "o/r"));
  await pageDrawn(b);
  const hrefs = () => links(b).map((l) => l[1]);
  expect(hrefs()).toEqual([pull(489)]);
  button(b)!.click();
  expect(hrefs()).toEqual([pull(489), pull(70)]);
  button(b)!.click();
  expect(hrefs()).toEqual([pull(489)]);
  expect(links(b).every((l) => l[2] === "_blank" && l[3] === "noreferrer noopener")).toBe(true);
});

test("a number's link looks like the number: its place, size and colour, underlined only under the pointer or with the focus ring", () => {
  expect(BOARD_STYLE).toContain(".item .id { font-family: var(--mono); font-size: 11px; color: var(--faint); }\n" +
    ".item a.id { text-decoration: none; } .item a.id:hover, .item a.id:focus-visible { text-decoration: underline; }\n" +
    ".item a.id:focus-visible { outline: 2px solid var(--text); }\n");
});

test("ticket links on runner cards and alarms keep their colour and underline only on hover or focus", () => {
  expect(BOARD_STYLE).toContain(":is(.now, .readout, .row) a.id { color: inherit; text-decoration: none; }");
  expect(BOARD_STYLE).toContain(":is(.now, .readout, .row) a.id:is(:hover, :focus-visible) { text-decoration: underline; }");
  expect(BOARD_STYLE).toContain(":is(.now, .readout, .row) a.id:focus-visible { outline: 1px solid var(--text); outline-offset: -1px; }");
});

// The runner cards, under the backlog.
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

test("the runner cards come under the backlog, one per runner in the order of /day", async () => {
  const b = openBoard(reads());
  await cardsDrawn(b);
  const label = b.document.querySelector("section.work + .label")!;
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

test("the busy bar's fill ends round: on the review segment if there was review time, else on the build one", async () => {
  const b = openBoard(day([{ build_ms: 3 * 3600000, review_ms: 2 * 3600000 }, { build_ms: 3 * 3600000 }]));
  await cardsDrawn(b);
  const classes = (c: Element) => [...c.querySelectorAll(".busy i")].map((i) => i.className);
  expect(cards(b).slice(0, 2).map(classes)).toEqual([["build", "review tail"], ["build tail", "review"]]);
  expect(BOARD_STYLE).toContain(".busy .tail { border-radius: 0 99px 99px 0; }");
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

test("a limited runner is at its usage limit", async () => {
  const b = openBoard(day([{ limited: true }], [job(1, "build", 150, NOW - 300 * MIN, NOW - 222 * MIN)]));
  await cardsDrawn(b);
  expect(head(cards(b)[0]!)[2]).toBe("at its usage limit · last job 3h 42m ago");
  expect(dot(cards(b)[0]!)).toBe("dot dim");
});

test("a runner not seen says since when, or that it never was", async () => {
  const b = openBoard(day([{ online: false, last_seen_at: NOW - 60 * MIN }, { online: false, last_seen_at: null }]));
  await cardsDrawn(b);
  expect(head(cards(b)[0]!)[2]).toBe("not seen since 13:05");
  expect(head(cards(b)[1]!)[2]).toBe("never seen");
  expect(cards(b).map(dot)).toEqual(["dot dim", "dot dim"]);
});

// T286: the owner's pause, in words and as a button on the card.
test("a paused runner says for how long: in place of idle, after when it was last seen, and after its running job", async () => {
  const paused = { paused_since: NOW - 185 * MIN };
  const b = openBoard(day([
    { ...paused }, { ...paused, limited: true }, { ...paused, online: false, last_seen_at: NOW - 60 * MIN }, { ...paused, online: false, last_seen_at: null }, { ...paused },
    { paused_since: null },
  ], [job(1, "build", 150, NOW - 300 * MIN, NOW - 222 * MIN), job(5, "build", 160, NOW - 6 * MIN, null, "running")]));
  await cardsDrawn(b);
  expect(cards(b).map((c) => head(c)[2])).toEqual([
    "paused for 3h 5m · last job 3h 42m ago", "paused for 3h 5m · no job in 24 h", "not seen since 13:05 · paused for 3h 5m",
    "never seen · paused for 3h 5m", "building T160 · 6m in · then paused", "idle · no job in 24 h",
  ]);
  expect(cards(b).map(dot)).toEqual(["dot dim", "dot dim", "dot dim", "dot dim", "dot pulse", "dot dim"]);
});

const pauseOf = (c: Element) => c.querySelector("button.pause") as HTMLElement | null;
const side = (c: Element) => [...c.querySelector(".head > span.side")!.children].map((e) => e.className);

test("an enabled runner that takes jobs has one button beside what it does now, pause or unpause; no other card has one", async () => {
  const b = openBoard(day([
    {}, { can: ["build:factory"], paused_since: NOW - MIN }, { online: false, last_seen_at: null }, { can: ["review"] },
    { enabled: false }, { can: ["check"] }, { can: ["propose"] }, { can: ["review:instinct"] }, { can: ["review:security"] }, { can: ["build"] },
  ], [job(4, "review", 161, NOW - MIN, null, "running")]));
  await cardsDrawn(b);
  expect(cards(b).map((c) => pauseOf(c)?.textContent ?? null)).toEqual(["pause", "unpause", "pause", "pause", null, null, null, null, null, null]);
  expect(cards(b).map((c) => c.querySelectorAll("button.pause").length)).toEqual([1, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
  const two = pauseOf(cards(b)[1]!)!;
  expect([two.getAttribute("type"), two.getAttribute("data-runner"), two.getAttribute("aria-label"), (two as unknown as { disabled: boolean }).disabled])
    .toEqual(["button", "2", "unpause mac-2", false]);
  expect(side(cards(b)[0]!)).toEqual(["now", "pause"]);
  expect(side(cards(b)[4]!)).toEqual(["now"]);
  expect(BOARD_STYLE).toMatch(/\.pause \{ min-height: 44px; margin: -12px 0;/);
});

// A write that waits until the test answers it, and the requests it was sent.
function writes() {
  const sent: { path: string; init: WriteInit }[] = [];
  let answer: (r: Response) => void = () => {};
  const write = (path: string, init: WriteInit) => {
    sent.push({ path, init });
    return new Promise<Response>((resolve) => (answer = resolve));
  };
  return { sent, write, answer: (status: number, body: unknown) => answer(new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) };
}
const disabled = (e: HTMLElement | null) => (e as unknown as { disabled: boolean }).disabled;

test("a press sends one PUT with a new key; a second click sends nothing; a redraw meanwhile keeps it disabled; then the page reads the new state", async () => {
  const r = day([{}]);
  const w = writes();
  const b = openBoard(r, w.write);
  await cardsDrawn(b);
  pauseOf(cards(b)[0]!)!.click();
  await expect.poll(() => w.sent.length).toBe(1);
  const { path, init } = w.sent[0]!;
  const headers = init.headers as Record<string, string>;
  expect([path, init.method, init.cache, init.body, headers["content-type"]]).toEqual(["/runners/1", "PUT", "no-store", '{"paused":true}', "application/json"]);
  expect(headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
  expect(disabled(pauseOf(cards(b)[0]!))).toBe(true);
  pauseOf(cards(b)[0]!)!.click();
  const reads = b.paths.length;
  b.refresh();
  await expect.poll(() => b.paths.length).toBe(reads + 3);
  await expect.poll(() => b.board.querySelector("header.status") !== null && cards(b).length === 1).toBe(true);
  expect(disabled(pauseOf(cards(b)[0]!))).toBe(true);
  expect(w.sent.length).toBe(1);
  r["/day"].runners = [{ ...r["/day"].runners[0]!, paused_since: NOW - MIN } as (typeof r)["/day"]["runners"][number]];
  w.answer(200, { seq: 9 });
  await expect.poll(() => pauseOf(cards(b)[0]!)?.textContent).toBe("unpause");
  expect(b.paths.length).toBe(reads + 6);
  expect(disabled(pauseOf(cards(b)[0]!))).toBe(false);
  expect(head(cards(b)[0]!)[2]).toBe("paused for 1m · no job in 24 h");
  expect(b.document.activeElement).toBe(pauseOf(cards(b)[0]!));
  expect(cards(b)[0]!.querySelector(".undone")).toBeNull();
  // The next press asks to unpause, with a key of its own.
  pauseOf(cards(b)[0]!)!.click();
  await expect.poll(() => w.sent.length).toBe(2);
  expect(w.sent[1]!.init.body).toBe('{"paused":false}');
  const key = (i: number) => (w.sent[i]!.init.headers as Record<string, string>)["idempotency-key"];
  expect(key(1)).not.toBe(key(0));
});

test("a write the harness was given no answer for is a fetch that throws: the page says there was no answer", async () => {
  const b = openBoard(day([{}]));
  await cardsDrawn(b);
  pauseOf(cards(b)[0]!)!.click();
  await expect.poll(() => cards(b)[0]?.querySelector(".undone")?.textContent).toBe("Not paused: no answer: no write expected: PUT /runners/1");
});

test.each([
  ["a refusal's why", 409, { seq: 3, rejected: "invalid", why: "no-jobs" }, "no-jobs"],
  ["an error", 400, { error: "body does not have this command's fields" }, "body does not have this command's fields"],
  ["a refusal with no why", 409, { seq: 3, rejected: "x", why: null }, "409"],
  ["an answer that is not JSON", 502, "Bad gateway", "502"],
  ["markup, as text", 400, { error: "<b>x</b>" }, "<b>x</b>"],
])("a press not done says why under the card's head, in coral: %s; it goes once a read shows the state asked for", async (_, status, body, why) => {
  const r = day([{}]);
  const w = writes();
  const b = openBoard(r, w.write);
  await cardsDrawn(b);
  pauseOf(cards(b)[0]!)!.click();
  await expect.poll(() => w.sent.length).toBe(1);
  w.answer(status, body);
  await expect.poll(() => cards(b)[0]?.querySelector(".undone") ?? null).not.toBeNull();
  const line = () => cards(b)[0]!.querySelector(".undone");
  expect([line()!.tagName, line()!.className, line()!.textContent, line()!.children.length]).toEqual(["P", "undone bad", `Not paused: ${why}`, 0]);
  expect(line()!.previousElementSibling!.className).toBe("head");
  expect([pauseOf(cards(b)[0]!)!.textContent, disabled(pauseOf(cards(b)[0]!))]).toEqual(["pause", false]);
  // A read that shows the runner still not paused keeps the line; one that shows it paused takes it away.
  const drawnAgain = async () => {
    const n = b.paths.length;
    b.refresh();
    await expect.poll(() => b.paths.length).toBe(n + 3);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  await drawnAgain();
  expect(line()?.textContent).toBe(`Not paused: ${why}`);
  r["/day"].runners = [{ ...r["/day"].runners[0]!, paused_since: NOW - MIN } as (typeof r)["/day"]["runners"][number]];
  await drawnAgain();
  await expect.poll(() => pauseOf(cards(b)[0]!)?.textContent).toBe("unpause");
  expect(line()).toBeNull();
  r["/day"].runners = [{ ...r["/day"].runners[0]!, paused_since: null } as (typeof r)["/day"]["runners"][number]];
  await drawnAgain();
  await expect.poll(() => pauseOf(cards(b)[0]!)?.textContent).toBe("pause");
  expect(line()).toBeNull();
});

test("an unpause not done says Not unpaused; a fetch that throws says there was no answer", async () => {
  const b = openBoard(day([{ paused_since: NOW - MIN }]), () => Promise.reject(new Error("offline")));
  await cardsDrawn(b);
  pauseOf(cards(b)[0]!)!.click();
  await expect.poll(() => cards(b)[0]?.querySelector(".undone")?.textContent).toBe("Not unpaused: no answer: offline");
});

test("a runner already in the state asked for is no failure: no line, and the page is read again", async () => {
  const w = writes();
  const b = openBoard(day([{}]), w.write);
  await cardsDrawn(b);
  pauseOf(cards(b)[0]!)!.click();
  await expect.poll(() => w.sent.length).toBe(1);
  const n = b.paths.length;
  w.answer(409, { seq: 4, rejected: "not-enabled", why: "already" });
  await expect.poll(() => b.paths.length).toBe(n + 3);
  await expect.poll(() => disabled(pauseOf(cards(b)[0]!))).toBe(false);
  expect(cards(b)[0]!.querySelector(".undone")).toBeNull();
});

// T303: the card at the top while the owner's pauses hold work back (`pauses` of /day, server/pause.ts).
const STILL = { what: "The factory stands still.", why: "No reviewer is left: no change that still needs a review can merge until leo-mac or devin is unpaused." };
const LANE = { what: "Nothing is built in the lane factory.", why: "No runner is left for it until leo-mac or devin is unpaused." };
function held(pauses: unknown, runners: Record<string, unknown>[] = [{ name: "leo-mac", paused_since: NOW - MIN }, { name: "devin", paused_since: NOW - MIN }, {}]) {
  const r = day(runners);
  return { ...r, "/day": { ...r["/day"], pauses } as (typeof r)["/day"] & { pauses: unknown } };
}
const needs = (b: Board) => b.document.querySelector("section.needs")!;
// The card's lines, as [class, text], and its buttons as [class, text, runner].
const lines = (b: Board) => [...needs(b).children].filter((e) => !e.classList.contains("buttons")).map((e) => [e.tagName === "H2" ? "h2" : e.className, e.textContent]);
const gos = (b: Board) => [...needs(b).querySelectorAll("button")] as HTMLElement[];
const goWords = (b: Board) => gos(b).map((x) => [x.className, x.textContent, x.getAttribute("data-runner")]);
const heldDrawn = (b: Board) => expect.poll(() => b.document.querySelector("section.needs.held") !== null).toBe(true);

test("the card says whom the owner paused, the first consequence in bold, its why, the others and the tickets, and a button for each runner", async () => {
  const b = openBoard(held({ consequences: [STILL, LANE], runners: [{ id: 1, name: "leo-mac" }, { id: 2, name: "devin" }], waiting: "3 tickets wait on leo-mac or devin." }));
  await heldDrawn(b);
  expect(needs(b).className).toBe("needs held");
  expect(lines(b)).toEqual([
    ["h2", "NEEDS YOU · YOUR PAUSE HOLDS WORK BACK"],
    ["lead", "You paused leo-mac and devin. The factory stands still."],
    ["", STILL.why],
    ["", `${LANE.what} ${LANE.why}`],
    ["", "3 tickets wait on leo-mac or devin."],
  ]);
  expect(goWords(b)).toEqual([["go", "unpause leo-mac", "1"], ["go", "unpause devin", "2"]]);
  expect(gos(b).map((x) => [x.getAttribute("type"), disabled(x)])).toEqual([["button", false], ["button", false]]);
  expect(needs(b).querySelectorAll(".bad").length).toBe(0);
  expect(BOARD_STYLE).toContain(".needs.held p { margin-top: 6px; } .needs.held .lead { font-weight: 600; }");
  expect(BOARD_STYLE).toMatch(/\.needs\.held \{[^}]*border-left: 4px solid var\(--coral\);/);
  expect(BOARD_STYLE).toMatch(/\.go \{ min-height: 44px; max-width: 100%;[^}]* background: var\(--text\);/);
});

test("with one runner and one consequence the card says just those; with none but a ticket that waits, the ticket alone", async () => {
  const one = openBoard(held({ consequences: [STILL], runners: [{ id: 2, name: "devin" }], waiting: null }));
  await heldDrawn(one);
  expect(lines(one)).toEqual([["h2", "NEEDS YOU · YOUR PAUSE HOLDS WORK BACK"], ["lead", "You paused devin. The factory stands still."], ["", STILL.why]]);
  expect(goWords(one)).toEqual([["go", "unpause devin", "2"]]);
  const waits = openBoard(held({ consequences: [], runners: [{ id: 1, name: "leo-mac" }], waiting: "1 ticket waits on leo-mac." }));
  await heldDrawn(waits);
  expect(lines(waits)).toEqual([["h2", "NEEDS YOU · YOUR PAUSE HOLDS WORK BACK"], ["lead", "You paused leo-mac."], ["", "1 ticket waits on leo-mac."]]);
  expect(goWords(waits)).toEqual([["go", "unpause leo-mac", "1"]]);
});

test("three names are listed with commas, and markup in a name is text", async () => {
  const b = openBoard(held({ consequences: [], runners: [{ id: 1, name: "<b>x</b>" }, { id: 2, name: "devin" }, { id: 3, name: "jessie" }], waiting: "2 tickets wait on <b>x</b>." },
    [{ name: "<b>x</b>", paused_since: NOW - MIN }, { name: "devin", paused_since: NOW - MIN }, { name: "jessie", paused_since: NOW - MIN }]));
  await heldDrawn(b);
  expect(lines(b).slice(1)).toEqual([["lead", "You paused <b>x</b>, devin and jessie."], ["", "2 tickets wait on <b>x</b>."]]);
  expect(goWords(b)[0]).toEqual(["go", "unpause <b>x</b>", "1"]);
  expect(needs(b).querySelector("b")).toBeNull();
});

test("with pauses null, or none in the read, the block says nothing right now, and is no alarm", async () => {
  for (const r of [held(null), reads()]) {
    const b = openBoard(r);
    await cardsDrawn(b);
    expect([needs(b).className, needs(b).textContent, gos(b).length]).toEqual(["needs", "NEEDS YOUnothing right now", 0]);
  }
});

test("two presses on the card and one on the runner's own card send one PUT, all disabled; a refusal stands on the card and the focus stays; then the card goes", async () => {
  const r = held({ consequences: [STILL], runners: [{ id: 1, name: "leo-mac" }, { id: 2, name: "devin" }], waiting: null });
  const w = writes();
  const b = openBoard(r, w.write);
  await heldDrawn(b);
  gos(b)[0]!.click();
  await expect.poll(() => w.sent.length).toBe(1);
  expect([w.sent[0]!.path, w.sent[0]!.init.method, w.sent[0]!.init.body]).toEqual(["/runners/1", "PUT", '{"paused":false}']);
  expect([disabled(gos(b)[0]!), disabled(pauseOf(cards(b)[0]!)), disabled(gos(b)[1]!), disabled(pauseOf(cards(b)[1]!))]).toEqual([true, true, false, false]);
  gos(b)[0]!.click();
  pauseOf(cards(b)[0]!)!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(w.sent.length).toBe(1);
  w.answer(409, { seq: 3, rejected: "invalid", why: "no-jobs" });
  await expect.poll(() => needs(b).querySelector(".undone")?.textContent).toBe("Not unpaused: no-jobs");
  expect(needs(b).querySelector(".undone")!.previousElementSibling!.className).toBe("buttons");
  expect(cards(b)[0]!.querySelector(".undone")!.textContent).toBe("Not unpaused: no-jobs");
  await expect.poll(() => b.document.activeElement).toBe(gos(b)[0]);
  expect([disabled(gos(b)[0]!), disabled(pauseOf(cards(b)[0]!))]).toEqual([false, false]);
  // A read with the runner unpaused and nothing held back: the card and the line go.
  r["/day"].runners = r["/day"].runners.map((x) => ({ ...x, paused_since: null }));
  r["/day"].pauses = null;
  b.refresh();
  await expect.poll(() => needs(b).className).toBe("needs");
  expect(needs(b).textContent).toBe("NEEDS YOUnothing right now");
  expect(b.document.querySelectorAll(".undone").length).toBe(0);
});

test("a paused runner's card says how many tickets wait on it; with none, nothing of it", async () => {
  const paused = { paused_since: NOW - 185 * MIN };
  const b = openBoard(day([{ ...paused, tickets_waiting: 2 }, { ...paused, tickets_waiting: 1 }, { ...paused, tickets_waiting: 0 }, { ...paused },
    { ...paused, tickets_waiting: 3, online: false, last_seen_at: NOW - 60 * MIN }, { ...paused, tickets_waiting: 1 }], [job(6, "build", 160, NOW - 6 * MIN, null, "running")]));
  await cardsDrawn(b);
  expect(cards(b).map((c) => head(c)[2])).toEqual([
    "paused for 3h 5m · 2 tickets wait on it · no job in 24 h", "paused for 3h 5m · 1 ticket waits on it · no job in 24 h",
    "paused for 3h 5m · no job in 24 h", "paused for 3h 5m · no job in 24 h",
    "not seen since 13:05 · paused for 3h 5m · 3 tickets wait on it", "building T160 · 6m in · then paused · 1 ticket waits on it",
  ]);
});

test("a ticket that waits on paused runners names them", async () => {
  const b = openBoard(backlog([ticket(1, "review", "runner:paused", "leo-mac"), ticket(2, "build", "runner:paused", "leo-mac, devin")]));
  await workDrawn(b);
  expect(rows(b)).toEqual([
    ["Released, waiting for a runner", ""],
    ["T1", "ticket 1", ["doing", "dot dim", "to review · paused: leo-mac"]],
    ["T2", "ticket 2", ["doing", "dot dim", "to build · paused: leo-mac, devin"]],
  ]);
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

// The timeline under each card: the runner's jobs on the 24 hours of the window, and the axis of local hours.
const marks = (c: Element) => [...c.querySelectorAll(".timeline button.mark")] as HTMLElement[];
const box = (e: HTMLElement) => [e.className, e.style.left, e.style.width, e.style.right];
const FROM = NOW - 1440 * MIN;

test("a mark starts at its job's true place for its true length; one begun before the window starts at the left edge", async () => {
  const b = openBoard(day([{}], [
    job(1, "build", 150, FROM - 5 * MIN, FROM + 10 * MIN),
    job(1, "review", 151, FROM + 720 * MIN, FROM + 726 * MIN, "failed"),
    job(1, "build", 160, NOW - 6 * MIN, null, "running"),
  ]));
  await cardsDrawn(b);
  const m = marks(cards(b)[0]!);
  expect(m.map(box)).toEqual([
    ["mark build ok", "calc(min(0.000%, 100% - 4px))", "0.694%", ""],
    ["mark review failed", "calc(min(50.000%, 100% - 4px))", "0.417%", ""],
    ["mark build running pulse", "calc(min(99.583%, 100% - 4px))", "", "0px"],
  ]);
  expect(m.map((e) => [e.tagName, e.getAttribute("type")])).toEqual([["BUTTON", "button"], ["BUTTON", "button"], ["BUTTON", "button"]]);
});

test("each mark says its job in full, ending in its outcome", async () => {
  const at = (h: number, m: number) => NOW - ((14 - h) * 60 + 5 - m) * MIN; // h:m today in Toronto
  const b = openBoard(day([{}], [
    { ...job(1, "build", 113, at(8, 51), at(8, 54)), pr: 327 },
    { ...job(1, "review", 114, at(9, 0), at(9, 12)), pr: 328 },
    job(1, "build", 115, at(9, 20), at(9, 25), "failed"),
    job(1, "build", 116, at(9, 30), at(10, 15), "timeout"),
    job(1, "review", 117, at(10, 20), at(10, 40), "lost"),
    job(1, "build", 118, at(11, 0), at(11, 2), "stopped"),
    { ...job(1, "build", 119, at(13, 59), null, "running"), pr: 330 },
  ]));
  await cardsDrawn(b);
  expect(marks(cards(b)[0]!).map((e) => e.getAttribute("aria-label"))).toEqual([
    "BUILD · T113 · PR #327 · 08:51–08:54 · 3m · done",
    "REVIEW · T114 · PR #328 · 09:00–09:12 · 12m · reviewed",
    "BUILD · T115 · 09:20–09:25 · 5m · FAILED",
    "BUILD · T116 · 09:30–10:15 · 45m · TIMED OUT",
    "REVIEW · T117 · 10:20–10:40 · 20m · RUNNER LOST",
    "BUILD · T118 · 11:00–11:02 · 2m · stopped",
    "BUILD · T119 · PR #330 · 13:59–now · 6m · RUNNING",
  ]);
});

test("a runner added in the window has the time before hatched, with when it was added above; one there before has neither", async () => {
  const b = openBoard(day([{ since: NOW - 228 * MIN }, {}]));
  await cardsDrawn(b);
  const [added, before] = cards(b) as [Element, Element];
  const joined = added.querySelector(".joined") as HTMLElement;
  expect([joined.textContent, joined.style.width]).toEqual(["added 10:17", "calc(max(84.167%, 8em))"]);
  expect(joined.nextElementSibling!.className).toBe("timeline");
  const away = added.querySelectorAll(".timeline i.away") as unknown as HTMLElement[];
  expect([...away].map((e) => e.style.width)).toEqual(["84.167%"]);
  expect([before.querySelector(".joined"), before.querySelector(".away")]).toEqual([null, null]);
});

test("the axis: local whole hours divisible by four at their true places, none near the edges, and now", async () => {
  const to = Date.UTC(2026, 11, 24, 2, 7); // 21:07 in Toronto
  const r = day([{ since: to - 1440 * MIN }]);
  const b = openBoard({ ...r, "/day": { ...r["/day"], window: { from: to - 1440 * MIN, to } } });
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  const at = (min: number) => `${((min / 1440) * 100).toFixed(3)}%`;
  const lines = [173, 413, 653, 893, 1133, 1373].map(at);
  expect([...c.querySelectorAll(".timeline i.grid")].map((e) => (e as HTMLElement).style.left)).toEqual(lines);
  expect([...c.querySelectorAll(".axis span")].map((s) => [s.className, s.textContent, (s as HTMLElement).style.left])).toEqual([
    ["", "00:00", at(173)], ["", "04:00", at(413)], ["", "08:00", at(653)], ["", "12:00", at(893)], ["", "16:00", at(1133)], ["end", "now", ""],
  ]);
  expect(c.querySelector(".timeline")!.previousElementSibling!.className).toBe("stats");
});

// The throughput panel, after the runner cards: the merges in each of the window's 24 hours.
const panel = (b: Board) => b.document.querySelector("section.panel.throughput");
const panelDrawn = (b: Board) => expect.poll(() => panel(b) !== null).toBe(true);
const merges = (hours: number[], runners: Record<string, unknown>[] = [{}]) => {
  const r = day(runners);
  return { ...r, "/day": { ...r["/day"], merges_by_hour: hours } };
};
const bars = (b: Board) => [...panel(b)!.querySelectorAll(".bars i")] as HTMLElement[];
const quiet = (b: Board) => panel(b)!.querySelector("p.quiet")?.textContent ?? null;
const mini = (b: Board) => [...panel(b)!.querySelectorAll(".mini > div")].map((d) => [d.querySelector("b")!.textContent, d.querySelector("span")!.textContent]);
const HOURS = [2, 4, 0, 1, 0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]; // 27 merges, best hour 4

test("the throughput panel comes after the cards: the total, and one bar per hour at its share of the best hour", async () => {
  const b = openBoard(merges(HOURS));
  await panelDrawn(b);
  const p = panel(b)!;
  const label = p.previousElementSibling!;
  expect([label.className, label.querySelector("h2")!.textContent, label.querySelector("span")!.textContent]).toEqual(["label", "Throughput", "merged per hour · last 24 h"]);
  expect(label.previousElementSibling!.closest("article.card")).not.toBeNull();
  expect([p.querySelector(".top .big b")!.textContent, p.querySelector(".top .big span")!.textContent]).toEqual(["27", "MERGED · LAST 24 H"]);
  expect(bars(b).length).toBe(24);
  expect(bars(b).filter((i) => i.className === "none").length).toBe(3);
  expect(bars(b).filter((i) => i.className === "none").map((i) => i.style.height)).toEqual(["", "", ""]);
  expect([bars(b)[0]!.style.height, bars(b)[1]!.style.height]).toEqual(["50.000%", "100.000%"]);
});

test("hours with no merge are counted in a coral line with the longest run of them", async () => {
  const b = openBoard(merges([0, 0, 3, 0, 1, ...Array<number>(19).fill(1)]));
  await panelDrawn(b);
  expect(quiet(b)).toBe("3 of the last 24 hours had no merges · longest gap 2 h");
  expect(bars(b).map((i) => i.className).slice(0, 5)).toEqual(["none", "none", "", "none", ""]);
});

test("no coral line when every hour has a merge", async () => {
  const b = openBoard(merges(Array<number>(24).fill(2)));
  await panelDrawn(b);
  expect(quiet(b)).toBeNull();
  expect(bars(b).map((i) => i.style.height)).toEqual(Array<string>(24).fill("100.000%"));
});

test("a day with no merge at all: 24 coral stubs, a gap of 24 h, and nothing divided by zero", async () => {
  const b = openBoard(merges(Array<number>(24).fill(0)));
  await panelDrawn(b);
  expect(panel(b)!.querySelector(".big b")!.textContent).toBe("0");
  expect(bars(b).map((i) => [i.className, i.style.height])).toEqual(Array(24).fill(["none", ""]));
  expect(quiet(b)).toBe("24 of the last 24 hours had no merges · longest gap 24 h");
  expect(mini(b)[0]).toEqual(["0.0", "PER HOUR"]);
});

test("the three small numbers: merges per hour, jobs failed, and busy of the time the runners could work", async () => {
  const b = openBoard(merges(HOURS, [
    { failed: 2, build_ms: 5 * 3600000, review_ms: 2 * 3600000 },
    { since: NOW - 4 * 3600000, failed: 1, build_ms: 3600000, review_ms: 0 },
  ]));
  await panelDrawn(b);
  // 8 h busy of 24 h + 4 h: 29 %, not 8 of 48 h.
  expect(mini(b)).toEqual([["1.1", "PER HOUR"], ["3", "JOBS FAILED"], ["29%", "RUNNER BUSY · ALL"]]);
});

test("RUNNER BUSY · ALL counts only the keys that take jobs: not check, propose or review:instinct", async () => {
  const busy = async (runners: Record<string, unknown>[]) => {
    const b = openBoard(merges(HOURS, runners));
    await panelDrawn(b);
    return mini(b)[2];
  };
  const worker = { build_ms: 12 * 3600000 };
  expect(await busy([worker])).toEqual(["50%", "RUNNER BUSY · ALL"]);
  for (const can of ["check", "propose", "review:instinct"]) {
    expect([can, await busy([worker, { can: [can] }])]).toEqual([can, ["50%", "RUNNER BUSY · ALL"]]);
  }
  // A second runner that did nothing still could have worked: 12 h of 48 h.
  expect(await busy([worker, { can: ["review"] }])).toEqual(["25%", "RUNNER BUSY · ALL"]);
  expect(await busy([{ can: ["check"] }])).toEqual(["0%", "RUNNER BUSY · ALL"]);
});

// Under the box, how many jobs began in each quarter hour; under the axis, the chosen job in words.
const line = (c: Element) => c.querySelector(".timeline") as unknown as HTMLElement;
const pressed = (m: HTMLElement) => m.getAttribute("aria-pressed") === "true";
const read = (c: Element) => [c.querySelector("p.readout")!.className, c.querySelector("p.readout")!.textContent];
// The card's ringed marks and its readout: the k-th job, said in full, coral if `bad`.
const chosenIs = (c: Element, k: number, cls = "readout") => {
  const label = marks(c)[k]!.getAttribute("aria-label");
  expect([marks(c).filter(pressed).map((m) => m.getAttribute("aria-label")), read(c)]).toEqual([[label], [cls, label]]);
};
// A tap at a minute of the window, in the upper or the lower half of a box 1440 px wide and 40 high.
function tap(b: Board, c: Element, minute: number, half: "upper" | "lower") {
  const l = line(c);
  Object.assign(l, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1440, height: 40 }) });
  l.dispatchEvent(new b.window.MouseEvent("click", { clientX: minute, clientY: half === "upper" ? 10 : 30, detail: 1 }));
}

test("the running and chosen jobs link their ticket numbers without changing their words or timeline marks", async () => {
  const jobs = (buildPr: number | null, reviewPr: number | null) => [
    { ...job(1, "build", 150, FROM + 100 * MIN, FROM + 110 * MIN, "failed"), pr: buildPr },
    { ...job(1, "review", 151, NOW - 6 * MIN, null, "running"), pr: reviewPr },
  ];
  const b = openBoard(day([{}], jobs(327, 328)));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  expect(head(c)[2]).toBe("reviewing T151 · 6m in");
  expect(c.querySelector(".now > span")!.textContent).toBe("reviewing T151 · 6m in");
  expect(links(b, ".now a")).toEqual([["T151", pull(328), "_blank", "noreferrer noopener"]]);
  expect(read(c)).toEqual(["readout bad", "BUILD · T150 · PR #327 · 15:45–15:55 · 10m · FAILED"]);
  expect(links(b, ".readout a")).toEqual([["T150", pull(327), "_blank", "noreferrer noopener"]]);
  expect(links(b, ".timeline a")).toEqual([]);
  expect(marks(c).map((m) => m.getAttribute("aria-label"))).toEqual([
    "BUILD · T150 · PR #327 · 15:45–15:55 · 10m · FAILED",
    "REVIEW · T151 · PR #328 · 13:59–now · 6m · RUNNING",
  ]);

  const unlinked = openBoard(day([{}], jobs(null, null)));
  await cardsDrawn(unlinked);
  const plain = cards(unlinked)[0]!;
  expect(head(plain)[2]).toBe("reviewing T151 · 6m in");
  expect(read(plain)).toEqual(["readout bad", "BUILD · T150 · 15:45–15:55 · 10m · FAILED"]);
  expect(links(unlinked, ".now a, .readout a, .timeline a")).toEqual([]);
});

test("a tap chooses the job nearest the finger in the half tapped, and says it", async () => {
  const b = openBoard(day([{}], [job(1, "build", 150, FROM + 100 * MIN, FROM + 110 * MIN), job(1, "review", 151, FROM + 120 * MIN, FROM + 130 * MIN)]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  tap(b, c, 118, "upper");
  chosenIs(c, 0);
  expect(read(c)[1]).toBe("BUILD · T150 · 15:45–15:55 · 10m · done");
  tap(b, c, 112, "lower");
  chosenIs(c, 1);
  expect(read(c)[1]).toBe("REVIEW · T151 · 16:05–16:15 · 10m · reviewed");
});

test("the chosen job is drawn as unbreakable parts, each after the first beginning with its dot", async () => {
  const b = openBoard(day([{}], [{ ...job(1, "build", 154, FROM + 100 * MIN, FROM + 160 * MIN, "timeout"), pr: 327 }]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  tap(b, c, 130, "upper");
  expect(read(c)).toEqual(["readout bad", "BUILD · T154 · PR #327 · 15:45–16:45 · 1h 0m · TIMED OUT"]);
  expect([...c.querySelectorAll(".readout > .part")].map((p) => p.textContent))
    .toEqual(["BUILD", " · T154", " · PR #327", " · 15:45–16:45", " · 1h 0m", " · TIMED OUT"]);
  expect([...c.querySelectorAll(".readout > .part > .sep")].map((s) => s.textContent)).toEqual(Array(5).fill(" · "));
  expect(BOARD_STYLE).toContain(".readout:not(.hint) { display: flex; flex-wrap: wrap; column-gap: 3ch; overflow: hidden; }");
  expect(BOARD_STYLE).toContain(".readout .part { position: relative; white-space: nowrap; }");
  expect(BOARD_STYLE).toContain(".readout .sep { position: absolute; right: 100%; white-space: pre; }");
});

test("a failed job ends in why it failed, in its readout and its mark; a timed-out one still says TIMED OUT", async () => {
  const failed = (runner: number, why: Record<string, unknown>, outcome = "failed") =>
    ({ ...job(runner, "build", 150, FROM + 100 * MIN, FROM + 110 * MIN, outcome), ...why });
  const b = openBoard(day([{}, {}, {}, {}], [
    failed(1, { failed_step: "clone", reason: "VM did not start" }),
    failed(2, { failed_step: "push", reason: null }),
    failed(3, { failed_step: null, reason: null }),
    failed(4, { failed_step: "model", reason: "timed out after 3600 s" }, "timeout"),
  ]));
  await cardsDrawn(b);
  const said = cards(b).map((c) => [read(c), marks(c)[0]!.getAttribute("aria-label")]);
  const at = "BUILD · T150 · 15:45–15:55 · 10m · ";
  expect(said).toEqual([
    [["readout bad", `${at}failed: VM did not start`], `${at}failed: VM did not start`],
    [["readout bad", `${at}failed in push`], `${at}failed in push`],
    [["readout bad", `${at}FAILED`], `${at}FAILED`],
    [["readout bad", `${at}TIMED OUT`], `${at}TIMED OUT`],
  ]);
  // Only a failed job's last part may wrap, so that a long reason does not overflow a phone.
  expect(cards(b).map((c) => [...c.querySelectorAll(".readout > .part")].map((p) => p.className).at(-1))).toEqual(["part why", "part why", "part why", "part"]);
  expect(BOARD_STYLE).toContain(".readout .part.why { white-space: normal; }");
});

test("a reason is text, never markup", async () => {
  const b = openBoard(day([{}], [{ ...job(1, "build", 150, FROM + 100 * MIN, FROM + 110 * MIN, "failed"), failed_step: "model", reason: "<b>x</b>" }]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  expect(read(c)[1]).toBe("BUILD · T150 · 15:45–15:55 · 10m · failed: <b>x</b>");
  expect(marks(c)[0]!.getAttribute("aria-label")).toBe("BUILD · T150 · 15:45–15:55 · 10m · failed: <b>x</b>");
  expect(c.querySelector(".readout b")).toBeNull();
  expect(c.querySelector(".timeline b")).toBeNull();
});

test("a failed review stands in both halves: a tap in the upper half chooses it, in coral", async () => {
  const b = openBoard(day([{}], [job(1, "build", 152, FROM + 300 * MIN, FROM + 310 * MIN), job(1, "review", 153, FROM + 320 * MIN, FROM + 325 * MIN, "failed")]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  tap(b, c, 316, "upper");
  chosenIs(c, 1, "readout bad");
});

test("before any tap a card shows its latest failed, timed-out or lost job; with none, a faint hint; Tab reaches one mark", async () => {
  const b = openBoard(day([{}, {}], [
    job(1, "build", 154, FROM + 100 * MIN, FROM + 110 * MIN, "timeout"), job(1, "review", 155, FROM + 200 * MIN, FROM + 210 * MIN, "lost"),
    job(1, "build", 156, FROM + 300 * MIN, FROM + 310 * MIN), job(2, "build", 157, FROM + 100 * MIN, FROM + 110 * MIN),
    job(2, "review", 158, FROM + 200 * MIN, FROM + 210 * MIN, "stopped"),
  ]));
  await cardsDrawn(b);
  const [trouble, fine] = cards(b) as [Element, Element];
  chosenIs(trouble, 1, "readout bad");
  expect(marks(trouble).map((m) => m.tabIndex)).toEqual([-1, 0, -1]);
  expect([marks(fine).filter(pressed), read(fine)]).toEqual([[], ["readout hint", "Tap the timeline to read a job."]]);
  expect(marks(fine).map((m) => m.tabIndex)).toEqual([-1, 0]);
});

test("the chosen job stays chosen when the page draws itself anew", async () => {
  const b = openBoard(day([{}], [job(1, "build", 150, FROM + 100 * MIN, FROM + 110 * MIN), job(1, "review", 151, FROM + 200 * MIN, FROM + 210 * MIN, "failed")]));
  await cardsDrawn(b);
  const old = cards(b)[0]!;
  chosenIs(old, 1, "readout bad");
  tap(b, old, 105, "upper");
  chosenIs(old, 0);
  b.refresh();
  await expect.poll(() => cards(b)[0] !== old).toBe(true);
  chosenIs(cards(b)[0]!, 0);
});

test("the arrow keys choose the previous and next job and move the focus with it", async () => {
  const b = openBoard(day([{}], [
    job(1, "build", 150, FROM + 100 * MIN, FROM + 110 * MIN), job(1, "review", 151, FROM + 200 * MIN, FROM + 210 * MIN),
    job(1, "build", 152, FROM + 300 * MIN, FROM + 310 * MIN),
  ]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  const key = (m: HTMLElement, k: string) => m.dispatchEvent(new b.window.KeyboardEvent("keydown", { key: k, bubbles: true }));
  key(marks(c)[2]!, "ArrowLeft");
  chosenIs(c, 1);
  expect(b.document.activeElement).toBe(marks(c)[1]);
  key(marks(c)[1]!, "ArrowLeft");
  chosenIs(c, 0);
  key(marks(c)[0]!, "ArrowRight");
  chosenIs(c, 1);
  expect(b.document.activeElement).toBe(marks(c)[1]);
  expect(marks(c).map((m) => m.tabIndex)).toEqual([-1, 0, -1]);
});

test("Enter on a mark, a click with no place, chooses that mark itself", async () => {
  const b = openBoard(day([{}], [job(1, "build", 150, FROM + 10 * MIN, FROM + 20 * MIN), job(1, "review", 151, FROM + 900 * MIN, FROM + 910 * MIN)]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  Object.assign(line(c), { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1440, height: 40 }) });
  marks(c)[1]!.dispatchEvent(new b.window.MouseEvent("click", { bubbles: true, detail: 0 }));
  chosenIs(c, 1);
});

test("the density strip: 96 bars under the box, each the share of the busiest quarter hour, at least 18 per cent, none for zero", async () => {
  const quarter = (q: number, n: number) => Array.from({ length: n }, (_, i) => job(1, "build", 100 + q * 10 + i, FROM + (q * 15 + i) * MIN, FROM + (q * 15 + i) * MIN + 30000));
  const b = openBoard(day([{}], [job(1, "build", 99, FROM - 5 * MIN, FROM + 2 * MIN), ...quarter(3, 6), ...quarter(5, 3), ...quarter(7, 1)]));
  await cardsDrawn(b);
  const c = cards(b)[0]!;
  const strip = c.querySelector(".density")!;
  expect([strip.previousElementSibling!.className, strip.nextElementSibling!.className]).toEqual(["timeline", "axis"]);
  expect(c.lastElementChild!.className).toContain("readout");
  const bars = [...strip.querySelectorAll("i")].map((e) => (e as unknown as HTMLElement).style.height);
  expect(bars.length).toBe(96);
  expect([bars[0], bars[3], bars[5], bars[7], bars[95]]).toEqual(["0.000%", "100.000%", "50.000%", "18.000%", "0.000%"]);
});

// T220: an outside reviewer's card. Its marks are its answers, blue, a tall one for changes; its numbers are of /day's reviews.
const outsideDay = (runners: Record<string, unknown>[], reviewers: Record<string, unknown>[], reviews: Record<string, unknown>[], jobs: Record<string, unknown>[] = []) => {
  const r = day(runners, jobs);
  return { ...r, "/day": { ...r["/day"], reviewers, reviews } };
};
const OWN = { name: "instinct-own", can: ["check"], online: false, last_seen_at: null };
const FOUND = "this breaks the parser";
// Runner 2 answered three reviews of five, one of them twice over with runner 9; review 4 is gone, review 5 waits.
const ownReads = () => outsideDay([{}, OWN], [reviewer(2, "instinct-own")], [
  review(5),
  review(4, [], { gone: "moved", since: SINCE - MIN }),
  review(3, [answer(2, "approve", 30, { late: true, moved: true })], { pr: null, since: SINCE - 60 * MIN }),
  review(2, [answer(9, "approve", 1), answer(2, "changes", 5, { moved: true, findings: [{ path: "src/a.ts", line: 3, text: FOUND }] })], { since: SINCE - 120 * MIN }),
  review(1, [answer(2, "approve", -172)], { since: SINCE - 180 * MIN }),
]);
const own = async (reads: ReturnType<typeof outsideDay>) => {
  const b = openBoard(reads);
  await pageDrawn(b);
  return { b, c: cards(b).find((c) => c.querySelector("h3")!.firstChild!.textContent === reads["/day"].runners[1]!.name)! };
};

test("no outside review section: its heading, panel and findings are gone from the page", async () => {
  const { b } = await own(ownReads());
  expect(headings(b).map((h) => h[0])).toEqual(["Backlog", "Runners · 24 h", "Throughput", "Health"]);
  expect([b.document.querySelector("section.reviews"), b.document.querySelector("details")]).toEqual([null, null]);
  expect(b.board.textContent).not.toContain(FOUND);
});

test("an outside reviewer's answers are blue marks, oldest review first, from the review's start to the answer; a tall one asks for changes", async () => {
  const { c } = await own(ownReads());
  const at = (p: string) => `calc(min(${p}, 100% - 4px))`;
  expect(marks(c).map(box)).toEqual([
    ["mark review approve", at("83.333%"), "0.556%", ""],
    ["mark review changes", at("87.500%"), "8.681%", ""],
    ["mark review approve", at("91.667%"), "6.250%", ""],
  ]);
  expect(marks(c).map((m) => m.getAttribute("aria-label"))).toEqual([
    "REVIEW · T101 · PR #51 · 10:05–10:13 · 8m · approve",
    "REVIEW · T102 · PR #52 · 11:05–13:10 · 2h 5m · changes · the head had moved",
    "REVIEW · T103 · 12:05–13:35 · 1h 30m · approve · late: already merged",
  ]);
  expect(marks(c).some((m) => m.hasAttribute("title"))).toBe(false);
  expect([read(c), marks(c).filter(pressed).length]).toEqual([["readout hint", "Tap the timeline to read an answer. A tall mark asks for changes."], 0]);
});

test("a changes mark is the full height of a failed one, blue, with a hairline parting it from a mark it overlaps; the ring still wins", () => {
  const changes = ".mark.changes { top: 3px; bottom: 3px; height: auto; min-width: 4px; }";
  const hairline = ".mark.approve, .mark.changes { box-shadow: -1px 0 0 var(--timeline); }";
  expect(BOARD_STYLE).toContain(changes);
  expect(BOARD_STYLE).toContain(hairline);
  expect(BOARD_STYLE.indexOf(changes)).toBeLessThan(BOARD_STYLE.indexOf('.mark[aria-pressed="true"]'));
  expect(BOARD_STYLE.indexOf(hairline)).toBeLessThan(BOARD_STYLE.indexOf('.mark[aria-pressed="true"]'));
  expect(BOARD_STYLE).not.toContain(".said");
  expect(BOARD_STYLE).not.toContain(".reviews");
});

test("an outside reviewer's head says when it last asked and what waits; its numbers replace the busy bar", async () => {
  const { c } = await own(ownReads());
  expect(head(c)).toEqual(["instinct-own", "OUTSIDE REVIEWS", "last asked 3m ago · 1 waiting"]);
  expect(dot(c)).toBe("dot dim");
  expect(stats(c)).toEqual([
    ["3", "3of 5 reviews answered", ""], ["1", "1asked for changes", ""], ["1", "1gone unanswered", ""], ["1h 30m", "1h 30mmiddle wait", ""],
  ]);
  expect(c.querySelectorAll(".stats").length).toBe(1);
  expect([c.querySelector(".busy"), c.querySelector(".bad"), c.querySelector(".of")]).toEqual([null, null, null]);
});

test("an outside reviewer with nothing yet: never asked, none waiting, zeros, no middle wait and no mark", async () => {
  const { c } = await own(outsideDay([{}, OWN], [reviewer(2, "instinct-own", true, null)], []));
  expect(head(c)[2]).toBe("never asked · none waiting");
  expect(stats(c)).toEqual([["0", "0of 0 reviews answered", ""], ["0", "0asked for changes", ""], ["0", "0gone unanswered", ""]]);
  expect(marks(c)).toEqual([]);
  expect(read(c)).toEqual(["readout hint", "No review answered in 24 h."]);
  const gone = await own(outsideDay([{}, OWN], [reviewer(2, "instinct-own")], [review(2), review(1, [], { gone: "stopped" })]));
  expect(head(gone.c)[2]).toBe("last asked 3m ago · 1 waiting");
  expect(stats(gone.c)).toEqual([["0", "0of 2 reviews answered", ""], ["0", "0asked for changes", ""], ["1", "1gone unanswered", ""]]);
  expect(read(gone.c)).toEqual(["readout hint", "No review answered in 24 h."]);
});

test("a tap on an outside reviewer's timeline chooses the nearest answer in either half, the later of equally near, and it holds over a refresh", async () => {
  const { b, c } = await own(ownReads());
  tap(b, c, 1262, "upper");
  chosenIs(c, 1);
  expect(read(c)[1]).toBe("REVIEW · T102 · PR #52 · 11:05–13:10 · 2h 5m · changes · the head had moved");
  tap(b, c, 1340, "lower");
  chosenIs(c, 2);
  tap(b, c, 1340, "upper");
  chosenIs(c, 2);
  b.refresh();
  await expect.poll(() => cards(b)[1] !== c).toBe(true);
  chosenIs(cards(b)[1]!, 2);
});

test("an outside reviewer's chosen answer links its ticket number only with a pull request", async () => {
  const { b, c } = await own(ownReads());
  marks(c)[1]!.click();
  chosenIs(c, 1);
  expect(links(b, ".readout a")).toEqual([["T102", pull(52), "_blank", "noreferrer noopener"]]);
  marks(c)[2]!.click();
  chosenIs(c, 2);
  expect(read(c)[1]).toBe("REVIEW · T103 · 12:05–13:35 · 1h 30m · approve · late: already merged");
  expect(links(b, ".readout a, .timeline a")).toEqual([]);
});

test("with fifty reviews or more the card says they are the newest fifty, and since when; with 49 it does not", async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => review(i + 1, [], { since: NOW - (i + 1) * 10 * MIN }));
  const fifty = await own(outsideDay([{}, OWN], [reviewer(2, "instinct-own")], many(50)));
  expect(fifty.c.querySelector(".stats .of")!.textContent).toBe("newest 50, since 05:45");
  expect(stats(fifty.c)[0]).toEqual(["0", "0of 50 reviews answered", ""]);
  const fortyNine = await own(outsideDay([{}, OWN], [reviewer(2, "instinct-own")], many(49)));
  expect(fortyNine.c.querySelector(".of")).toBeNull();
});

test("a key with check and another capability has the ordinary card and none of its answers; a disabled outside reviewer says disabled", async () => {
  const { c } = await own(outsideDay([{}, { name: "mixed", can: ["check", "review"] }], [reviewer(2, "mixed")],
    [review(1, [answer(2, "changes", 5)])], [job(2, "build", 150, FROM + 100 * MIN, FROM + 110 * MIN)]));
  expect(c.querySelector(".busy")).not.toBeNull();
  expect(head(c)).toEqual(["mixed", "OUTSIDE REVIEWS · REVIEWS", "idle · last job 22h 10m ago"]);
  expect(marks(c).map((m) => m.className)).toEqual(["mark build ok"]);
  const off = await own(outsideDay([{}, { ...OWN, enabled: false }], [reviewer(2, "instinct-own", false)], [review(1, [answer(2, "approve", 5)])]));
  expect([head(off.c)[2], dot(off.c)]).toEqual(["disabled", "dot dim"]);
});

// T257: the key of a review seat. Its reviews are those with a job of its seat no other key answered, its verdict in the seat.
const seat = (state: string, since: number, at: number | null = null, runner: number | null = null) => ({ seat: "instinct", state, since, at, runner });
const claude = { seat: "claude", state: "waiting", since: SINCE, at: null, runner: null };
test("a seat's key has the outside reviewer's card: its verdicts are blue marks, and a job called off or answered by another key is not its answer", async () => {
  const { c } = await own(outsideDay([{}, { ...OWN, can: ["review:instinct"] }], [reviewer(2, "instinct-own")], [
    review(6, [], { seats: [claude, seat("waiting", SINCE)] }),
    review(5, [], { seats: [claude, seat("changes", SINCE + 5 * MIN, SINCE + 20 * MIN, 2)] }),
    review(4, [], { seats: [seat("called-off", SINCE - 30 * MIN, SINCE - 20 * MIN)], since: SINCE - 30 * MIN }),
    review(3, [], { seats: [seat("approve", SINCE - 60 * MIN, SINCE - 50 * MIN, 7)], since: SINCE - 60 * MIN }),
    review(2, [], { seats: [seat("approve", SINCE - 120 * MIN, SINCE - 100 * MIN, 2)], since: SINCE - 120 * MIN }),
    review(1, [answer(2, "approve", -170)], { seats: [{ ...claude, since: SINCE - 180 * MIN }], since: SINCE - 180 * MIN }),
  ]));
  expect(head(c)).toEqual(["instinct-own", "REVIEWS INSTINCT", "last asked 3m ago · 1 waiting"]);
  expect(marks(c).map((m) => [m.className, m.getAttribute("aria-label")])).toEqual([
    ["mark review approve", "REVIEW · T102 · PR #52 · 11:05–11:25 · 20m · approve"],
    ["mark review changes", "REVIEW · T105 · PR #55 · 13:10–13:25 · 15m · changes"],
  ]);
  expect(stats(c)).toEqual([
    ["2", "2of 4 reviews answered", ""], ["1", "1asked for changes", ""], ["1", "1gone unanswered", ""], ["15m", "15mmiddle wait", ""],
  ]);
  expect(c.querySelector(".busy")).toBeNull();
});

test("an outside reviewer's name and verdict are text, never markup", async () => {
  const { b, c } = await own(outsideDay([{}, { ...OWN, name: "<b>x</b>" }], [reviewer(2, "<b>x</b>")], [review(1, [answer(2, "<b>x</b>", 5)])]));
  tap(b, c, 1385, "upper");
  expect(c.querySelector("h3")!.firstChild!.textContent).toBe("<b>x</b>");
  expect(read(c)[1]).toBe("REVIEW · T101 · PR #51 · 13:05–13:10 · 5m · <b>x</b>");
  expect(marks(c)[0]!.getAttribute("aria-label")).toBe("REVIEW · T101 · PR #51 · 13:05–13:10 · 5m · <b>x</b>");
  expect([c.querySelector("h3 b"), c.querySelector(".timeline b"), c.querySelector(".readout b")]).toEqual([null, null, null]);
});

// The health panel, last: the deployed commit against main, CI on main, the doctor, and the alarms.
const healthRows = (b: Board) => [...b.document.querySelectorAll("section.panel.health > div.row")].map((r) => {
  const value = r.querySelector("div")!;
  return [r.querySelector("h3")!.textContent, [...value.childNodes].filter((n) => n.nodeName !== "P").map((n) => n.textContent).join(""),
    [...value.querySelectorAll("p")].map((p) => p.textContent)];
});
const healthDrawn = (b: Board) => expect.poll(() => b.board.querySelector("section.health") !== null).toBe(true);
const link = (b: Board) => b.document.querySelector("section.health a");

test("a healthy factory: in sync, CI passing as recorded, the doctor's door open, no alarm; the panel comes last under its heading", async () => {
  const b = openBoard(reads());
  await healthDrawn(b);
  expect(healthRows(b)).toEqual([
    ["Deployed", "aaaaaaa = main aaaaaaa", ["In sync"]],
    ["Main CI", "Passing", ["as recorded 14:04"]],
    ["Doctor", "Open", ["nothing in hand", "may propose 2 more in 24 hours"]],
    ["Alarms", "None", []],
  ]);
  const panel = b.document.querySelector("section.health")!;
  expect(panel.nextElementSibling).toBe(b.board.lastElementChild);
  expect(panel.previousElementSibling!.querySelector("h2")!.textContent).toBe("Health");
  expect([...panel.querySelectorAll(".row:first-child span.sha")].map((s) => s.textContent)).toEqual(["aaaaaaa", "aaaaaaa"]);
  expect([...panel.querySelectorAll(".ok")].map((e) => e.textContent)).toEqual(["In sync", "Passing", "Open", "None"]);
  expect([panel.querySelectorAll(".bad").length, link(b)]).toEqual([0, null]);
});

test("a deploy behind main links to what is not deployed, and is not coral", async () => {
  const b = openBoard(reads({}, [], OTHER));
  await healthDrawn(b);
  expect(healthRows(b)[0]).toEqual(["Deployed", "bbbbbbb ≠ main aaaaaaa", ["what is not deployed"]]);
  const a = link(b)!;
  expect([a.getAttribute("href"), a.getAttribute("rel")]).toEqual([`https://github.com/o/r/compare/${OTHER}...${MAIN}`, "noreferrer"]);
  expect(b.document.querySelectorAll("section.health .bad").length).toBe(0);
});

test("an unknown deployed commit says so, and that what is not deployed is not known", async () => {
  const b = openBoard(reads({}, [], null));
  await healthDrawn(b);
  expect(healthRows(b)[0]).toEqual(["Deployed", "unknown ≠ main aaaaaaa", ["Not known"]]);
  expect(b.document.querySelectorAll("section.health span.sha").length).toBe(1);
  expect(link(b)).toBeNull();
});

test("a repo that is not a plain owner/name gives no link", async () => {
  const r = reads({}, [], OTHER);
  const b = openBoard({ ...r, "/factory": { ...r["/factory"], repo: "javascript:a/b" } });
  await healthDrawn(b);
  expect(healthRows(b)[0]).toEqual(["Deployed", "bbbbbbb ≠ main aaaaaaa", ["Not known"]]);
  expect(link(b)).toBeNull();
});

test("CI red on main is failing in coral; with no reading of main, there is no time", async () => {
  const red = openBoard(reads({ baseline: "red" }));
  await healthDrawn(red);
  expect(healthRows(red)[1]).toEqual(["Main CI", "Failing", ["as recorded 14:04"]]);
  expect([...red.document.querySelectorAll("section.health .bad")].map((e) => e.textContent)).toEqual(["Failing"]);
  const unseen = openBoard(reads({ main_seen_at: null, baseline: "probing" }));
  await healthDrawn(unseen);
  expect(healthRows(unseen)[1]).toEqual(["Main CI", "Unknown", []]);
});

// The /factory read of a healthy factory with its doctor's door replaced, or taken out with undefined.
const withDoor = (door: unknown) => {
  const r = reads();
  const { door: _, ...rest } = r["/factory"];
  return { ...r, "/factory": door === undefined ? rest : { ...rest, door } };
};

test.each([
  ["door-closed", "closed by the owner", []],
  ["breaker", "fixes in a row failed: only the owner can open it again", ["Shut: breaker"]],
  ["systemic", "held while the factory is halted, main is red or builds keep failing", []],
])("a door shut by %s says so, and why in plain words; only the breaker is coral", async (why, words, coral) => {
  const b = openBoard(withDoor({ open: false, why, proposals_left: 1, checking: 0, building: 0 }));
  await healthDrawn(b);
  expect(healthRows(b)[2]).toEqual(["Doctor", `Shut: ${why}`, [words, "nothing in hand", "may propose 1 more in 24 hours"]]);
  expect([...b.document.querySelectorAll("section.health .bad")].map((e) => e.textContent)).toEqual(coral);
  expect(b.document.querySelectorAll("section.health .ok").length).toBe(3);
});

test("a reason the page does not know is shown as text, with no line of words and not in coral", async () => {
  const b = openBoard(withDoor({ open: false, why: "<b>x</b>", proposals_left: 0, checking: 0, building: 0 }));
  await healthDrawn(b);
  expect(healthRows(b)[2]).toEqual(["Doctor", "Shut: <b>x</b>", ["nothing in hand", "limit of proposals reached for now"]]);
  expect(b.document.querySelector("section.health b")).toBeNull();
  expect(b.document.querySelectorAll("section.health .bad").length).toBe(0);
});

test.each([
  ["one being checked", { proposals_left: 2, checking: 1, building: 0 }, ["1 fix being checked", "may propose 2 more in 24 hours"]],
  ["one being built", { proposals_left: 1, checking: 0, building: 1 }, ["1 fix being built", "may propose 1 more in 24 hours"]],
  ["two being checked and one being built", { proposals_left: 1, checking: 2, building: 1 }, ["2 fixes being checked · 1 fix being built", "may propose 1 more in 24 hours"]],
  ["the limit reached", { proposals_left: 0, checking: 0, building: 0 }, ["nothing in hand", "limit of proposals reached for now"]],
  ["an older server, with neither number", { proposals_left: 3 }, ["may propose 3 more in 24 hours"]],
])("the doctor's door with %s: what it has in hand, then its limit", async (_, door, lines) => {
  const b = openBoard(withDoor({ open: true, why: null, ...door }));
  await healthDrawn(b);
  expect(healthRows(b)[2]).toEqual(["Doctor", "Open", lines]);
});

test("no door in the read: the doctor is unknown", async () => {
  const b = openBoard(withDoor(undefined));
  await healthDrawn(b);
  expect(healthRows(b)[2]).toEqual(["Doctor", "Unknown", []]);
});

test("two open faults: the alarms in coral, a line each, as text", async () => {
  const b = openBoard(reads({}, [
    { id: 7, class: "stuck", subject: "T73", resolved_seq: null, acked_seq: null },
    { id: 8, class: "config-mismatch", subject: "<b>R1</b>", resolved_seq: null, acked_seq: null },
  ]));
  await healthDrawn(b);
  expect(healthRows(b)[3]).toEqual(["Alarms", "2 open", ["stuck T73", "config-mismatch <b>R1</b>"]]);
  expect([...b.document.querySelectorAll("section.health .bad")].map((e) => e.textContent)).toEqual(["2 open"]);
  expect(b.document.querySelector("section.health b")).toBeNull();
});

test("only an alarm on a known ticket with a pull request links its number", async () => {
  const faults = ["T7", "T8", "T9", "R1", "<b>T7</b>"].map((subject, i) => ({
    id: i + 1, class: "stuck", subject, resolved_seq: null, acked_seq: null,
  }));
  const b = openBoard(backlog([{ ...ticket(7, "ci", "ci"), pr: 52 }, { ...ticket(8, "idle"), pr: null }], [], faults));
  await healthDrawn(b);
  expect(healthRows(b)[3]).toEqual(["Alarms", "5 open", ["stuck T7", "stuck T8", "stuck T9", "stuck R1", "stuck <b>T7</b>"]]);
  expect(links(b, "section.health a")).toEqual([["T7", pull(52), "_blank", "noreferrer noopener"]]);
  const lines = [...b.document.querySelectorAll("section.health .row:last-child p")];
  expect(lines.map((p) => p.querySelector("a")?.textContent ?? null)).toEqual(["T7", null, null, null, null]);
  expect(b.document.querySelector("section.health b")).toBeNull();
});

test("after the health panel, last, one small link to the old page with the tickets and commands", async () => {
  const b = openBoard(reads());
  await healthDrawn(b);
  const last = b.board.lastElementChild!;
  expect([last.tagName, last.className, last.previousElementSibling]).toEqual(["P", "more", b.document.querySelector("section.health")]);
  expect(more(b)).toEqual(["Tickets and commands", "/work"]);
  expect([...b.board.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/settings", "/work"]);
  expect(BOARD_STYLE).toContain(".more { margin-top: 18px; text-align: center; font-family: var(--mono); font-size: 11px; }");
  expect(BOARD_STYLE).toContain(".more a { color: var(--muted); }");
});
