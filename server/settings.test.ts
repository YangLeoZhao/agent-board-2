process.env.TZ = "America/Toronto";
// T304: the settings page, `/settings`, the same document as the homepage (server/page/board.html) in happy-dom
// (server/test/board.ts): the same reads, status line and "Needs you", then the limits the factory runs with.
import { expect, test } from "vitest";
import type { HTMLButtonElement, HTMLElement } from "happy-dom";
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
      factory: {
        id: 1, halted: false, halt_reason: null, main_sha: MAIN, main_seen_at: NOW - MIN, baseline_sha: MAIN, baseline: "green", tick_at: NOW,
        seats: ["claude"], door: "open",
      },
      repo: "o/r", commit: MAIN, runners: [], db: [], door: { open: true, why: null, proposals_left: 2, checking: 0, building: 0 }, limits,
      switched: { seats: null, door: null, resumed: null, halted: null },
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
  expect(settings.board.querySelector("section.work, article.card, section.health, section.panel:not(.switches, .limits), p.more")).toBeNull();
  expect([...settings.board.children].slice(2).map((e) => [e.tagName, e.className]))
    .toEqual([["H1", "title"], ["DIV", "label"], ["SECTION", "panel switches"], ["DIV", "label"], ["SECTION", "panel limits"]]);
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

// T305: the owner's two switches, above the limits.
type Reads = ReturnType<typeof reads>;
type Factory = Reads["/factory"];
// The reads with the factory's row, its door as the doctor reads it and when each switch was set, changed as given.
type Over = Record<string, unknown>;
function with_(row: Over, door: Over = {}, switched: Over = {}): Reads {
  const r = reads();
  const f = r["/factory"];
  return { ...r, "/factory": { ...f, factory: { ...f.factory, ...row }, door: { ...f.door, ...door }, switched: { ...f.switched, ...switched } } as Factory };
}
const switchOf = (b: Board, key: string) => b.board.querySelector(`[data-key^="${key}:"]`)!.closest(".switch")!;
const shownRow = (b: Board, key: string) => {
  const s = switchOf(b, key);
  return {
    title: s.querySelector("h3")!.textContent,
    when: s.querySelector(".when")?.textContent ?? null,
    says: [...s.querySelectorAll(".says")].map((p) => p.textContent),
    choices: [...s.querySelectorAll(".choice")].map((c) => [c.textContent, c.getAttribute("aria-pressed")]),
  };
};
const press = (b: Board, key: string) => (b.board.querySelector(`[data-key="${key}"]`) as HTMLElement).click();
const line = (b: Board) => {
  const asks = [...b.board.querySelectorAll(".ask")];
  if (asks.length === 0) return null;
  expect(asks).toHaveLength(1);
  const a = asks[0]!;
  return { row: a.closest(".switch")!.querySelector("h3")!.textContent, question: a.querySelector("p")!.textContent, buttons: [...a.querySelectorAll("button")].map((x) => x.textContent) };
};
const button = (b: Board, key: string) => b.board.querySelector(`[data-key="${key}"]`) as HTMLButtonElement | null;
const refusalOf = (b: Board, key: string) => {
  const p = switchOf(b, key).querySelector(".undone");
  return p === null ? null : [p.className, p.textContent, p.children.length];
};
type Sent = { path: string; init: WriteInit };
// A write that records what was sent and answers it with `answer`, or holds it until `release`.
function writes(answer: () => Response = () => new Response("{}", { status: 200 })) {
  const sent: Sent[] = [];
  let release = () => {};
  let held = false;
  const write = (path: string, init: WriteInit) => {
    sent.push({ path, init });
    return held ? new Promise<Response>((done) => (release = () => done(answer()))) : answer();
  };
  return { sent, write, hold: () => void (held = true), release: () => release() };
}
// Until the page has read `n` times, and drawn the last.
const reread = async (b: Board, n: number) => {
  await expect.poll(() => b.paths.length).toBe(n);
  await new Promise((done) => setTimeout(done, 20));
};
const header = (s: Sent, name: string) => (s.init.headers as Record<string, string>)[name];

test("the switches stand above the limits, under their heading", async () => {
  const b = openBoard(reads(), undefined, "/settings");
  await drawn(b);
  const section = b.board.querySelector("section.switches")!;
  const label = section.previousElementSibling!;
  expect([label.querySelector("h2")!.textContent, label.querySelector("span")!.textContent]).toEqual(["Switches", "takes effect at once · no deploy"]);
  expect(section.nextElementSibling!.querySelector("h2")!.textContent).toBe("Limits");
  expect([...section.querySelectorAll(".switch h3")].map((h) => h.textContent)).toEqual(["Reviews a change needs", "The doctor's door", "The factory"]);
});

test("the reviews a change needs: one, two, or a setting that is neither, with the present one pressed", async () => {
  const cases: [string[], string, string | null, string | null][] = [
    [["claude"], "The factory's own review only.", "true", "false"],
    [["claude", "instinct"], "The factory's own review, and Instinct's approval.", "false", "true"],
    [["instinct"], "Set to instinct alone, which is neither of these.", "false", "false"],
  ];
  for (const [seats, says, one, two] of cases) {
    const b = openBoard(with_({ seats }), undefined, "/settings");
    await drawn(b);
    expect(shownRow(b, "seats")).toEqual({
      title: "Reviews a change needs", when: "not changed in this log", says: [says],
      choices: [["One · factory's own", one], ["Two · plus Instinct", two]],
    });
  }
});

test("the doctor's door: open, closed by the owner, shut by its breaker with no time, and open but held", async () => {
  const cases: [[Over, Over, Over?], string | null, string[], string, string][] = [
    [[{ door: "open" }, { open: true, why: null, proposals_left: 2 }], "not changed in this log",
      ["The doctor may propose fixes for parked tickets.", "2 of 3 proposals left today"], "true", "false"],
    [[{ door: "owner" }, { open: false, why: "door-closed", proposals_left: 3 }], "not changed in this log",
      ["The doctor proposes nothing.", "3 of 3 proposals left today"], "false", "true"],
    [[{ door: "breaker" }, { open: false, why: "breaker", proposals_left: 1 }, { door: NOW - 2 * MIN }], null,
      ["The doctor proposes nothing.", "fixes in a row failed: only the owner can open it again", "1 of 3 proposals left today"], "false", "true"],
    [[{ door: "open" }, { open: false, why: "systemic", proposals_left: 0 }], "not changed in this log",
      ["The doctor may propose fixes for parked tickets.", "held while the factory is halted, main is red or builds keep failing", "0 of 3 proposals left today"], "true", "false"],
  ];
  for (const [args, when, says, open, closed] of cases) {
    const b = openBoard(with_(...args), undefined, "/settings");
    await drawn(b);
    expect(shownRow(b, "door")).toEqual({ title: "The doctor's door", when, says, choices: [["Open", open], ["Closed", closed]] });
  }
});

test("when a switch last changed: a time today, a day before, or not in this log", async () => {
  const b = openBoard(with_({ door: "owner" }, {}, { seats: NOW - 2 * 60 * MIN - 2 * MIN, door: Date.UTC(2026, 11, 21, 15) }), undefined, "/settings");
  await drawn(b);
  expect([shownRow(b, "seats").when, shownRow(b, "door").when]).toEqual(["changed 12:03 today", "changed 21 Dec"]);
  // Just after midnight in Toronto, a change of the evening before is of another day.
  const late = with_({}, {}, { seats: Date.UTC(2026, 11, 24, 4, 50) });
  late["/day"] = { ...late["/day"], window: { from: Date.UTC(2026, 11, 24, 5, 10) - 86400000, to: Date.UTC(2026, 11, 24, 5, 10) } };
  const c = openBoard(late, undefined, "/settings");
  await drawn(c);
  expect(shownRow(c, "seats").when).toBe("changed 23 Dec");
});

test("each of the four presses sends nothing: it opens its line, whose button sends its one request; then the page reads again", async () => {
  const cases: [Reads, string, string, string, string, unknown][] = [
    [with_({ seats: ["claude", "instinct"] }), "seats:one", "Switch to one review? Changes will merge on the factory's own review alone.", "Switch to one", "/factory/seats", { seats: ["claude"] }],
    [with_({ seats: ["claude"] }), "seats:two", "Switch to two reviews? Every change will also wait for Instinct's approval.", "Switch to two", "/factory/seats", { seats: ["claude", "instinct"] }],
    [with_({ door: "owner" }), "door:open", "Open the door? The doctor may propose up to 3 fixes a day for parked tickets.", "Open the door", "/factory/door", { open: true }],
    [with_({ door: "open" }), "door:closed", "Close the door? The doctor will propose no fixes for parked tickets.", "Close the door", "/factory/door", { open: false }],
  ];
  for (const [r, key, question, go, path, body] of cases) {
    const w = writes();
    const b = openBoard(r, w.write, "/settings");
    await drawn(b);
    expect(line(b)).toBeNull();
    press(b, key);
    const title = key.startsWith("seats") ? "Reviews a change needs" : "The doctor's door";
    expect(line(b)).toEqual({ row: title, question, buttons: ["Cancel", go] });
    await new Promise((done) => setTimeout(done, 10));
    expect([w.sent.length, b.paths.length]).toEqual([0, 3]);
    press(b, `${key.split(":")[0]}:go`);
    await reread(b, 6);
    expect(w.sent.map((s) => [s.path, s.init.method, header(s, "content-type"), s.init.body])).toEqual([[path, "POST", "application/json", JSON.stringify(body)]]);
    expect(line(b)).toBeNull();
  }
});

test("a press on the present state does nothing; one line is open at a time", async () => {
  const b = openBoard(with_({ seats: ["claude"], door: "open" }), undefined, "/settings");
  await drawn(b);
  press(b, "seats:one");
  press(b, "door:open");
  expect(line(b)).toBeNull();
  press(b, "seats:two");
  expect(line(b)!.row).toBe("Reviews a change needs");
  press(b, "door:closed");
  expect(line(b)!.row).toBe("The doctor's door");
  press(b, "door:open"); // the present state: the line stays as it was
  expect(line(b)!.question).toMatch(/^Close the door\?/);
});

test("Cancel closes the line, sends nothing and gives the focus to the state asked for", async () => {
  const w = writes();
  const b = openBoard(with_({ door: "owner" }), w.write, "/settings");
  await drawn(b);
  press(b, "door:open");
  button(b, "door:cancel")!.focus();
  press(b, "door:cancel");
  expect(line(b)).toBeNull();
  expect(b.document.activeElement).toBe(button(b, "door:open"));
  await new Promise((done) => setTimeout(done, 10));
  expect([w.sent.length, b.paths.length]).toEqual([0, 3]);
});

test("a refresh with a line open keeps the line and the focus", async () => {
  const b = openBoard(with_({ seats: ["claude"] }), undefined, "/settings");
  await drawn(b);
  press(b, "seats:two");
  const go = button(b, "seats:go")!;
  go.focus();
  b.refresh();
  await reread(b, 6);
  await expect.poll(() => button(b, "seats:go") !== go).toBe(true);
  expect(line(b)!.question).toMatch(/^Switch to two reviews\?/);
  expect(b.document.activeElement).toBe(button(b, "seats:go"));
  // So with the focus on a state.
  button(b, "seats:one")!.focus();
  const one = button(b, "seats:one");
  b.refresh();
  await expect.poll(() => button(b, "seats:one") !== one).toBe(true);
  expect(b.document.activeElement).toBe(button(b, "seats:one"));
});

test("until the answer both buttons are disabled, a second click sends nothing and no other row asks; then the page reads again", async () => {
  const w = writes();
  w.hold();
  const b = openBoard(with_({ seats: ["claude"], door: "owner" }), w.write, "/settings");
  await drawn(b);
  press(b, "seats:two");
  press(b, "seats:go");
  await expect.poll(() => w.sent.length).toBe(1);
  expect([button(b, "seats:go")!.disabled, button(b, "seats:cancel")!.disabled]).toEqual([true, true]);
  button(b, "seats:go")!.disabled = false; // a click that reaches it anyway
  button(b, "seats:cancel")!.disabled = false;
  press(b, "seats:go");
  press(b, "seats:cancel");
  press(b, "door:open");
  expect(line(b)!.row).toBe("Reviews a change needs");
  await new Promise((done) => setTimeout(done, 10));
  expect([w.sent.length, b.paths.length]).toEqual([1, 3]);
  w.release();
  await reread(b, 6);
  expect(w.sent).toHaveLength(1);
  await expect.poll(() => b.document.activeElement === button(b, "seats:two")).toBe(true);
  expect(line(b)).toBeNull();
});

test("each command has its own new key", async () => {
  const w = writes();
  const b = openBoard(with_({ seats: ["claude"], door: "owner" }), w.write, "/settings");
  await drawn(b);
  press(b, "seats:two");
  press(b, "seats:go");
  await reread(b, 6);
  press(b, "door:open");
  press(b, "door:go");
  await reread(b, 9);
  press(b, "door:open");
  press(b, "door:go");
  await reread(b, 12);
  const keys = w.sent.map((s) => header(s, "idempotency-key"));
  expect(keys).toHaveLength(3);
  for (const k of keys) expect(k).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(new Set(keys).size).toBe(3);
});

test("a refusal says why under its row in coral, markup as text; it stays until a read shows the state asked for", async () => {
  const refusals: [Record<string, unknown>, string][] = [
    [{ why: "merging" }, "Not changed: a change is being merged; try again in a minute"],
    [{ why: "no-key" }, "Not changed: no key is registered for Instinct"],
    [{ why: "systemic" }, "Not changed: systemic"],
    [{ why: "<b>bold</b>" }, "Not changed: <b>bold</b>"],
  ];
  for (const [body, words] of refusals) {
    const r = with_({ seats: ["claude"] });
    const w = writes(() => new Response(JSON.stringify(body), { status: 409 }));
    const b = openBoard(r, w.write, "/settings");
    await drawn(b);
    press(b, "seats:two");
    press(b, "seats:go");
    await reread(b, 6);
    expect(refusalOf(b, "seats")).toEqual(["undone bad", words, 0]);
    expect(refusalOf(b, "door")).toBeNull();
    expect(line(b)).toBeNull();
    // A read that shows the state as it was keeps it; one that shows the state asked for ends it.
    b.refresh();
    await reread(b, 9);
    expect(refusalOf(b, "seats")).toEqual(["undone bad", words, 0]);
    r["/factory"].factory.seats = ["claude", "instinct"];
    b.refresh();
    await reread(b, 12);
    expect(refusalOf(b, "seats")).toBeNull();
  }
});

test("`already` is no refusal: the page reads again and says nothing", async () => {
  for (const [key, body] of [["door:closed", { seq: 4, rejected: "not-enabled", why: "already" }], ["seats:two", { why: "already" }]] as const) {
    const w = writes(() => new Response(JSON.stringify(body), { status: 409 }));
    const b = openBoard(with_({ seats: ["claude"], door: "open" }), w.write, "/settings");
    await drawn(b);
    press(b, key);
    press(b, `${key.split(":")[0]}:go`);
    await reread(b, 6);
    expect(b.board.querySelector(".undone")).toBeNull();
  }
});

test("the states and the line's buttons are 44 px high", () => {
  expect(BOARD_STYLE).toMatch(/\.choice, \.cancel \{[^}]*min-height: 44px;/);
  expect(BOARD_STYLE).toMatch(/\.go \{[^}]*min-height: 44px;/);
});

// T306: the factory's row, halted after a question and resumed at once.
const factoryRow = (b: Board) => {
  const s = switchOf(b, "factory");
  return {
    title: s.querySelector("h3")!.textContent,
    when: s.querySelector(".when")?.textContent ?? null,
    says: [...s.querySelectorAll(".says")].map((p) => p.textContent),
    buttons: [...s.querySelector(".choices")!.querySelectorAll("button")].map((x) => [x.textContent, x.className, x.getAttribute("data-key")]),
  };
};
const HALT = ["Halt…", "halt", "factory:halted"], RESUME = ["Resume", "go", "factory:running"];

test("the factory: running since it was resumed or not resumed in this log; halted by the owner, or by the factory with its reason", async () => {
  const running = ["Running. New work starts as runners are free."], halted = ["Halted. Running jobs finish; nothing new starts."];
  const cases: [Reads, string, string[], string[]][] = [
    [with_({}, {}, { resumed: NOW - 2 * 60 * MIN - 38 * MIN }), "running since 11:27 today", running, HALT],
    [with_({}, {}, { resumed: Date.UTC(2026, 11, 21, 15) }), "running since 21 Dec", running, HALT],
    [with_({}), "not resumed in this log", running, HALT],
    [with_({ halted: true, halt_reason: "owner", halt_seq: 9 }, {}, { halted: NOW - 42 * MIN, resumed: NOW - 3 * 60 * MIN }), "halted 13:23 today by you", halted, RESUME],
    [with_({ halted: true, halt_reason: "baseline", halt_seq: 9 }, {}, { halted: NOW - 2 * MIN }), "halted 14:03 today by the factory: baseline", halted, RESUME],
    [with_({ halted: true, halt_reason: "invariant", halt_seq: 9 }, {}, { halted: Date.UTC(2026, 11, 22, 15) }), "halted 22 Dec by the factory: invariant", halted, RESUME],
  ];
  for (const [r, when, says, button] of cases) {
    const b = openBoard(r, undefined, "/settings");
    await drawn(b);
    expect(factoryRow(b)).toEqual({ title: "The factory", when, says, buttons: [button] });
    expect(switchOf(b, "factory").querySelector(".choice")).toBeNull();
  }
});

test("Halt… asks first and Cancel sends nothing; the line's button halts once for two clicks, disabling both rows' buttons until the answer", async () => {
  const w = writes();
  const b = openBoard(with_({}), w.write, "/settings");
  await drawn(b);
  press(b, "factory:halted");
  expect(line(b)).toEqual({ row: "The factory", question: "Halt the factory? Running jobs finish; nothing new starts until you resume.", buttons: ["Cancel", "Halt the factory"] });
  await new Promise((done) => setTimeout(done, 10));
  expect([w.sent.length, b.paths.length]).toEqual([0, 3]);
  button(b, "factory:cancel")!.focus();
  press(b, "factory:cancel");
  expect(line(b)).toBeNull();
  expect(b.document.activeElement).toBe(button(b, "factory:halted"));
  await new Promise((done) => setTimeout(done, 10));
  expect([w.sent.length, b.paths.length]).toEqual([0, 3]);
  // Asked again, and sent.
  w.hold();
  press(b, "factory:halted");
  press(b, "factory:go");
  await expect.poll(() => w.sent.length).toBe(1);
  expect([button(b, "factory:go")!.disabled, button(b, "factory:cancel")!.disabled, button(b, "factory:halted")!.disabled]).toEqual([true, true, true]);
  button(b, "factory:go")!.disabled = false; // a click that reaches it anyway
  press(b, "factory:go");
  await new Promise((done) => setTimeout(done, 10));
  expect([w.sent.length, b.paths.length]).toEqual([1, 3]);
  w.release();
  await reread(b, 6);
  expect(w.sent.map((s) => [s.path, s.init.method, header(s, "content-type"), s.init.body])).toEqual([["/factory/halt", "POST", "application/json", "{}"]]);
  expect(header(w.sent[0]!, "idempotency-key")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(line(b)).toBeNull();
});

test("the only coral buttons are Halt… and the line's Halt the factory; a halted factory has none", async () => {
  const b = openBoard(with_({}), undefined, "/settings");
  await drawn(b);
  press(b, "seats:two");
  expect(b.board.querySelectorAll(".halt")).toHaveLength(1);
  press(b, "factory:halted");
  expect([...b.board.querySelectorAll(".halt")].map((x) => [x.tagName, x.className, x.textContent]))
    .toEqual([["BUTTON", "halt", "Halt…"], ["BUTTON", "go halt", "Halt the factory"]]);
  expect(b.board.querySelectorAll(".bad button, button.bad")).toHaveLength(0);
  const c = openBoard(with_({ halted: true, halt_reason: "owner" }), undefined, "/settings");
  await drawn(c);
  expect(c.board.querySelectorAll(".halt")).toHaveLength(0);
});

test("the coral buttons: a coral edge and words, a coral ground on the line's; both 44 px high", () => {
  expect(BOARD_STYLE).toMatch(/\n\.halt \{[^}]*min-height: 44px;/);
  expect(BOARD_STYLE).toMatch(/\n\.halt \{[^}]*border: 1px solid var\(--coral\);[^}]*color: var\(--coral\);/);
  expect(BOARD_STYLE).toMatch(/\n\.go\.halt \{[^}]*min-height: 44px;[^}]*background: var\(--coral\);/);
});

test("Resume sends at once, once for two clicks, disabled until the answer; then the page reads again and the new button has the focus", async () => {
  const w = writes();
  w.hold();
  const r = with_({ halted: true, halt_reason: "baseline" });
  const b = openBoard(r, w.write, "/settings");
  await drawn(b);
  button(b, "factory:running")!.focus();
  press(b, "factory:running");
  expect(line(b)).toBeNull();
  await expect.poll(() => w.sent.length).toBe(1);
  expect(button(b, "factory:running")!.disabled).toBe(true);
  button(b, "factory:running")!.disabled = false; // a click that reaches it anyway
  press(b, "factory:running");
  await new Promise((done) => setTimeout(done, 10));
  expect([w.sent.length, b.paths.length]).toEqual([1, 3]);
  r["/factory"].factory.halted = false;
  (r["/factory"].factory as Over).halt_reason = null;
  w.release();
  await reread(b, 6);
  expect(w.sent.map((s) => [s.path, s.init.method, header(s, "content-type"), s.init.body])).toEqual([["/factory/resume", "POST", "application/json", "{}"]]);
  expect(factoryRow(b).buttons).toEqual([HALT]);
  expect(button(b, "factory:halted")!.disabled).toBe(false);
  await expect.poll(() => b.document.activeElement === button(b, "factory:halted")).toBe(true);
});

test("a refused resume says why under its row; the next press forgets it, and a read that shows the factory running ends it", async () => {
  let answer = new Response(JSON.stringify({ why: "merging" }), { status: 409 });
  const w = writes(() => answer);
  const r = with_({ halted: true, halt_reason: "owner" });
  const b = openBoard(r, w.write, "/settings");
  await drawn(b);
  press(b, "factory:running");
  await reread(b, 6);
  expect(refusalOf(b, "factory")).toEqual(["undone bad", "Not changed: a change is being merged; try again in a minute", 0]);
  expect([refusalOf(b, "seats"), refusalOf(b, "door")]).toEqual([null, null]);
  // Pressed again, it goes while the command is out, and comes back with a new refusal.
  answer = new Response(JSON.stringify({ why: "<b>no</b>" }), { status: 409 });
  w.hold();
  press(b, "factory:running");
  await expect.poll(() => w.sent.length).toBe(2);
  expect(refusalOf(b, "factory")).toBeNull();
  w.release();
  await reread(b, 9);
  expect(refusalOf(b, "factory")).toEqual(["undone bad", "Not changed: <b>no</b>", 0]);
  r["/factory"].factory.halted = false;
  b.refresh();
  await reread(b, 12);
  expect(refusalOf(b, "factory")).toBeNull();
});
