// The owner's page (server/page/board.html) in a real browser, served by the Worker under its real content
// policy, with its three reads answered here: what happy-dom cannot check, layout and the policy.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, onTestFinished, test as vitest, vi } from "vitest";
import { ownerAuth } from "./test/access.ts";
import { launchBrowser } from "./test/browser.ts";
import { startWorker } from "./test/workerd.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const tmp = mkdtempSync(join(tmpdir(), "board-test-"));
const browser = await launchBrowser();
const test = typeof browser === "string" ? vitest.skip : vitest;
if (typeof browser === "string") rmSync(tmp, { recursive: true, force: true }); // every test skipped: afterAll never runs
afterAll(async () => {
  if (typeof browser !== "string") await browser.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const MIN = 60_000, HOUR = 60 * MIN, TO = Date.UTC(2026, 11, 24, 2, 7), FROM = TO - 24 * HOUR;
const runner = (id: number, since: number) => ({
  id, name: `a-runner-with-a-long-name-${id}`, can: ["build:factory", "review"], enabled: true, limited: false, online: true, last_seen_at: TO,
  since, builds: 1, reviews: 1, failed: 1, build_ms: 45 * MIN, review_ms: 2 * MIN,
});
const job = (id: number, runner: number, kind: string, start: number, end: number | null, outcome: string) => ({ job: id, runner, kind, ticket: 100 + id, pr: 300 + id, start, end, outcome });
const ticket = (id: number, phase: string, on: string, detail: string | null = null, title = `A ticket of the backlog, number ${id}`) =>
  ({ id, title, phase, waiting: { on, detail } });
const READS: Record<string, unknown> = {
  "/day": {
    window: { from: FROM, to: TO }, merges_by_hour: [0, 0, ...Array(22).fill(2)],
    // The third, the outside reviewer of `reviewers`: it never heartbeats and has no job.
    runners: [runner(1, FROM), runner(2, TO - 4 * HOUR), {
      id: 3, name: "an-outside-reviewer-with-a-long-name", can: ["check"], enabled: true, limited: false, online: false, last_seen_at: null,
      since: FROM, builds: 0, reviews: 0, failed: 0, build_ms: 0, review_ms: 0,
    }],
    jobs: [job(1, 1, "build", FROM - MIN, FROM + MIN, "ok"), job(2, 1, "build", FROM + 5 * HOUR, FROM + 5 * HOUR + 45 * MIN, "timeout"),
      job(3, 1, "review", FROM + 12 * HOUR, FROM + 12 * HOUR + 2 * MIN, "ok"), job(4, 1, "build", TO - 6 * MIN, null, "running"), job(5, 2, "review", TO - 2 * MIN, TO - MIN, "ok"),
      // The second runner's readout says this one: a reason of about 80 characters, one long word among them.
      { ...job(6, 2, "build", TO - 3 * HOUR, TO - 3 * HOUR + 10 * MIN, "failed"), failed_step: "push", reason: "GitHub PUT /repos/an-owner/a-repository-with-a-long-name/pulls/306/merge: 405" }],
    // One or more in every group, among them the build of job 4, long titles with a word of 60, and twelve ready.
    tickets: [
      ticket(90, "parked", "owner:approve", "workflow-change"), ticket(91, "hold", "owner:approve", "edited"), ticket(92, "owner", "owner:github-review"),
      ticket(93, "review", "runner:model-limit"), ticket(94, "build", "runner:none-online"),
      ticket(95, "ci", "owner:resume", "baseline", `Let ${"a".repeat(60)} hold a title of about one hundred and twenty characters`),
      ticket(96, "queued", "merge-slot"), ticket(97, "owner", "owner:github-review", null, `Let ${"b".repeat(60)} hold a title in the owner's review of about one hundred characters`),
      ticket(104, "build", "job:running"),
      ...Array.from({ length: 12 }, (_, i) => ticket(110 + i, "idle", "owner:approve")),
    ],
    // A reviewer with a long name, and seven reviews: a title with a word of 60, findings with a path of 80 and a word of 90.
    reviewers: [{ id: 3, name: "an-outside-reviewer-with-a-long-name", enabled: true, asked_at: TO - 5 * MIN }],
    reviews: Array.from({ length: 7 }, (_, i) => ({
      job: 40 + i, ticket: 130 + i, title: i === 0 ? `Let ${"c".repeat(60)} hold a reviewed title of about one hundred characters` : `A reviewed ticket, number ${130 + i}`,
      pr: i === 1 ? null : 400 + i, since: TO - (i + 1) * HOUR, gone: i === 3 ? "moved" : null,
      answers: i > 2 ? [] : [{
        runner: 3, verdict: i === 1 ? "approve" : "changes", at: TO - (i + 1) * HOUR + 12 * MIN, late: i === 2, moved: false,
        findings: i === 1 ? [] : [
          { path: `src/${"d".repeat(76)}`, line: 1234, text: `This ${"e".repeat(90)} breaks the parser when the input is long.` },
          { path: null, line: null, text: "A finding with no path." },
        ],
      }],
    })),
  },
  "/factory": {
    factory: {
      halted: false, halt_reason: null, main_sha: "a".repeat(40), main_seen_at: TO - HOUR, baseline: "green", baseline_sha: "a".repeat(40), tick_at: TO - 10 * MIN,
      seats: ["claude"], door: "breaker",
    },
    repo: "owner/name", commit: "b".repeat(40), door: { open: false, why: "breaker", proposals_a_day: 3, proposals_left: 0, checking: 2, building: 1 },
    limits: { build_s: 2700, review_s: 1200, max_files: 60, max_bytes: 400000, max_work: 2, max_env: 2, stuck_s: 3600, no_runner_s: 630, outside_s: 1200 },
    switched: { seats: TO - 3 * HOUR, door: null, proposals: TO - 2 * HOUR, resumed: null, halted: null },
  },
  "/faults": { faults: [{ class: "stuck", subject: "T73" }] },
};

test.each([[320, "dark"], [390, "dark"], [390, "light"], [1280, "dark"]] as const)("at %i px, %s: nothing overflows, the policy refuses nothing, a tap reads the nearest job, and a press of pause sends its PUT", async (width, colorScheme) => {
  if (typeof browser === "string") return;
  const mf = startWorker({ now: TO, auth: await ownerAuth(async () => []), keys: [], tmp, listen: true });
  onTestFinished(() => mf.dispose());
  const { origin } = await mf.ready;
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, timezoneId: "America/Toronto" });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  await page.addInitScript(`document.addEventListener("securitypolicyviolation", (e) => (window.violations ??= []).push(e.violatedDirective))`);
  for (const [path, body] of Object.entries(READS)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ json: body }));
  // T286: the first runner's pause is refused with a reason of about 120 characters, one word of 90 among them.
  const puts: (string | null)[][] = [];
  const reason = `a reason with ${"f".repeat(90)} in it, long enough to wrap`;
  await page.route((u) => u.pathname === "/runners/1", (r) => {
    const req = r.request();
    puts.push([req.method(), req.headers()["content-type"] ?? null, req.headers()["idempotency-key"] ?? null, req.postData()]);
    return r.fulfill({ status: 409, json: { seq: 1, rejected: "invalid", why: reason } });
  });
  await page.goto(`${origin}/`);
  await page.locator(".health").waitFor();
  const wide = `[...document.querySelectorAll("body *")].filter((e) => !e.closest(".timeline") && e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.className)`;
  expect(await page.evaluate(`[document.documentElement.scrollWidth, ${wide}]`)).toEqual([width, []]);
  expect(await page.evaluate(`document.fonts.ready.then((f) => [...f].map((x) => x.status))`)).toEqual(["loaded", "loaded", "loaded"]);
  await page.locator(".timeline").first().scrollIntoViewIfNeeded();
  const box = (await page.locator(".timeline").first().boundingBox())!;
  expect(box.height).toBe(width >= 900 ? 50 : 42);
  for (const m of await page.locator(".timeline .mark").all()) expect((await m.boundingBox())!.width).toBeGreaterThanOrEqual(3);
  await page.mouse.click(box.x + box.width * 0.53, box.y + box.height - 6); // the lower lane, 40 minutes from the review
  expect(await page.locator(".readout").first().textContent()).toBe("REVIEW · T103 · PR #303 · 09:07–09:09 · 2m · reviewed");
  // The outside reviewer's card: a changes mark is as tall as a failed job's, an approve one as a review's.
  const third = page.locator("article.card").nth(2);
  const heights = async (cls: string) => Promise.all((await third.locator(`.timeline .mark.${cls}`).all()).map(async (m) => (await m.boundingBox())!.height));
  expect(await heights("changes")).toEqual(width >= 900 ? [42, 42] : [34, 34]);
  expect(await heights("approve")).toEqual(width >= 900 ? [16] : [13]);
  await third.locator(".timeline").scrollIntoViewIfNeeded();
  const own = (await third.locator(".timeline").boundingBox())!;
  await page.mouse.click(own.x + own.width * (1326 / 1440), own.y + own.height / 4);
  expect(await third.locator(".readout").textContent()).toBe("REVIEW · T131 · 19:07–19:19 · 12m · approve");
  expect(errors).toEqual([]);
  // T286: the first card's button is tall enough to tap; a press sends the PUT, and its reason wraps at every width.
  const pause = page.locator("article.card").first().locator("button.pause");
  expect(await page.locator("button.pause").count()).toBe(2);
  await pause.scrollIntoViewIfNeeded();
  expect((await pause.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await pause.click();
  await page.locator(".undone").waitFor();
  expect(puts).toEqual([["PUT", "application/json", expect.stringMatching(/^[0-9a-f-]{36}$/), '{"paused":true}']]);
  expect(await page.locator(".undone").textContent()).toBe(`Not paused: ${reason}`);
  expect(await page.evaluate(`[document.documentElement.scrollWidth, ${wide}]`)).toEqual([width, []]);
  expect(await page.evaluate(`window.violations ?? []`)).toEqual([]);
  // The browser logs the refusal it was given as a failed load: that alone.
  expect(errors.filter((e) => !e.includes("status of 409"))).toEqual([]);
});

// T303: the card at the top while the owner's pauses hold work back, with two runners of 59-letter names.
test.each([[320, "light"], [1280, "dark"]] as const)("at %i px, %s: the card of pauses holding work back, with two names of 59 letters: nothing overflows, each button at least 44 px high", async (width, colorScheme) => {
  if (typeof browser === "string") return;
  const mf = startWorker({ now: TO, auth: await ownerAuth(async () => []), keys: [], tmp, listen: true });
  onTestFinished(() => mf.dispose());
  const { origin } = await mf.ready;
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, timezoneId: "America/Toronto" });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  const day = READS["/day"] as { runners: Record<string, unknown>[] };
  const names = ["l".repeat(59), "d".repeat(59)];
  const runners = day.runners.map((r, i) => (i < 2 ? { ...r, name: names[i], paused_since: TO - HOUR, tickets_waiting: 2 } : r));
  const pauses = {
    consequences: [
      { what: "The factory stands still.", why: `No reviewer is left: no change that still needs a review can merge until ${names[0]} or ${names[1]} is unpaused.` },
      { what: "Nothing is built in the lane factory.", why: `No runner is left for it until ${names[0]} or ${names[1]} is unpaused.` },
    ],
    runners: [{ id: 1, name: names[0] }, { id: 2, name: names[1] }],
    waiting: `3 tickets wait on ${names[0]} or ${names[1]}.`,
  };
  const reads = { ...READS, "/day": { ...day, runners, pauses } };
  for (const [path, body] of Object.entries(reads)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ json: body }));
  await page.goto(`${origin}/`);
  await page.locator(".health").waitFor();
  await page.evaluate(`document.fonts.ready`);
  const go = page.locator("section.needs.held button.go");
  expect(await go.allTextContents()).toEqual(names.map((n) => `unpause ${n}`));
  const wide = `[...document.querySelectorAll("body *")].filter((e) => !e.closest(".timeline") && e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.className)`;
  expect(await page.evaluate(`[document.documentElement.scrollWidth, ${wide}]`)).toEqual([width, []]);
  // Each button is tall enough to tap and stays inside the card.
  const card = (await page.locator("section.needs.held").boundingBox())!;
  for (const b of await go.all()) {
    const box = (await b.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
  }
  expect(errors).toEqual([]);
});

// T219: a ticket's number with a pull request is a link where the plain number was, and the policy lets it be.
test("a number's link stands where a plain number would: the same left edge, baseline, size and colour; the policy refuses nothing", async () => {
  if (typeof browser === "string") return;
  const mf = startWorker({ now: TO, auth: await ownerAuth(async () => []), keys: [], tmp, listen: true });
  onTestFinished(() => mf.dispose());
  const { origin } = await mf.ready;
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, colorScheme: "dark", timezoneId: "America/Toronto" });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  await page.addInitScript(`document.addEventListener("securitypolicyviolation", (e) => (window.violations ??= []).push(e.violatedDirective))`);
  const day = READS["/day"] as { tickets: { id: number }[] };
  // In progress: 95 with a pull request, then 96 without, each a ticket in CI or in line with a short title.
  const tickets = day.tickets.map((t) => t.id === 95 ? { ...t, title: "Linked", pr: 489 } : t.id === 96 ? { ...t, title: "Plain", pr: null } : { ...t, pr: null });
  const reads = { ...READS, "/day": { ...day, tickets } };
  for (const [path, body] of Object.entries(reads)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ json: body }));
  await page.goto(`${origin}/`);
  await page.locator(".health").waitFor();
  await page.evaluate(`document.fonts.ready`);
  const link = page.locator("section.work a.id");
  expect(await link.count()).toBe(1);
  expect(await link.evaluate((a: any) => [a.textContent, a.href, a.target, a.rel])).toEqual(["T95", "https://github.com/owner/name/pull/489", "_blank", "noreferrer noopener"]);
  // Each row's number: its left edge, its top and bottom against its title's (whose first line it shares a baseline
  // with), and its font, colour and decoration.
  const measure = `(id) => { const n = [...document.querySelectorAll("section.work .item")].find((e) => e.firstElementChild.textContent === id);
    const a = n.firstElementChild.getBoundingClientRect(), t = n.children[1].getBoundingClientRect(), s = getComputedStyle(n.firstElementChild);
    return [n.firstElementChild.tagName, a.left, a.top - t.top, a.height, s.fontFamily, s.fontSize, s.color, s.textDecorationLine]; }`;
  const [linked, plain] = [await page.evaluate(`(${measure})("T95")`), await page.evaluate(`(${measure})("T96")`)] as unknown[][];
  expect(linked![0]).toBe("A");
  expect(plain![0]).toBe("SPAN");
  expect(linked!.slice(1)).toEqual(plain!.slice(1));
  expect(plain![7]).toBe("none");
  await link.hover();
  expect(await page.evaluate(`getComputedStyle(document.querySelector("section.work a.id")).textDecorationLine`)).toBe("underline");
  expect(await page.evaluate(`window.violations ?? []`)).toEqual([]);
  expect(errors).toEqual([]);
});

// T304: the settings page, reached from the homepage's link, at the narrowest width and the widest.
test.each([[320, "light"], [1280, "dark"]] as const)("at %i px, %s: a tap on settings opens the settings page; nothing overflows, the policy refuses nothing, the links are 44 px high", async (width, colorScheme) => {
  if (typeof browser === "string") return;
  const mf = startWorker({ now: TO, auth: await ownerAuth(async () => []), keys: [], tmp, listen: true });
  onTestFinished(() => mf.dispose());
  const { origin } = await mf.ready;
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, timezoneId: "America/Toronto" });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  await page.addInitScript(`document.addEventListener("securitypolicyviolation", (e) => (window.violations ??= []).push(e.violatedDirective))`);
  for (const [path, body] of Object.entries(READS)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ json: body }));
  await page.goto(`${origin}/`);
  await page.locator(".health").waitFor();
  await page.evaluate(`document.fonts.ready`);
  const link = page.locator(".bar a");
  expect(await link.evaluate((a: any) => [a.textContent, a.getAttribute("href")])).toEqual(["settings", "/settings"]);
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await link.click();
  await page.locator("section.limits").waitFor();
  await page.evaluate(`document.fonts.ready`);
  expect([new URL(page.url()).pathname, await page.title(), await page.locator("h1").textContent()]).toEqual(["/settings", "Settings", "Settings"]);
  expect(await page.locator("section.limits .limit").count()).toBe(7);
  const back = page.locator(".bar a");
  expect(await back.evaluate((a: any) => [a.textContent, a.getAttribute("href")])).toEqual(["factory", "/"]);
  expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const wide = `[...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.className)`;
  expect(await page.evaluate(`[document.documentElement.scrollWidth, ${wide}]`)).toEqual([width, []]);
  // The headings of the switches and the limits each stay on one line beside its note.
  expect(await page.locator(".label h2").count()).toBe(2);
  for (const h of await page.locator(".label h2").all()) expect((await h.boundingBox())!.height).toBeLessThan(20);
  expect(await page.evaluate(`window.violations ?? []`)).toEqual([]);
  expect(errors).toEqual([]);
});

// T305: the settings page's switches with a line open under the first, at the narrowest width and the widest.
test.each([[320, "light"], [1280, "dark"]] as const)("at %i px, %s: with a switch's line open nothing overflows, and every button is at least 44 px high", async (width, colorScheme) => {
  if (typeof browser === "string") return;
  const mf = startWorker({ now: TO, auth: await ownerAuth(async () => []), keys: [], tmp, listen: true });
  onTestFinished(() => mf.dispose());
  const { origin } = await mf.ready;
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, timezoneId: "America/Toronto" });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  await page.addInitScript(`document.addEventListener("securitypolicyviolation", (e) => (window.violations ??= []).push(e.violatedDirective))`);
  for (const [path, body] of Object.entries(READS)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ json: body }));
  await page.goto(`${origin}/settings`);
  await page.locator("section.switches").waitFor();
  await page.evaluate(`document.fonts.ready`);
  await page.locator('[data-key="seats:two"]').click();
  await page.locator(".ask").waitFor();
  expect(await page.locator(".ask button").allTextContents()).toEqual(["Cancel", "Switch to two"]);
  const wide = `[...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.className)`;
  expect(await page.evaluate(`[document.documentElement.scrollWidth, ${wide}]`)).toEqual([width, []]);
  const buttons = await page.locator("section.switches button").all();
  expect(buttons).toHaveLength(9);
  for (const b of buttons) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(`window.violations ?? []`)).toEqual([]);
  expect(errors).toEqual([]);
});

// T306: the settings page with the factory's line open under its row, at the narrowest width and the widest.
test.each([[320, "light"], [1280, "dark"]] as const)("at %i px, %s: with the factory's line open nothing overflows, and every button is at least 44 px high", async (width, colorScheme) => {
  if (typeof browser === "string") return;
  const mf = startWorker({ now: TO, auth: await ownerAuth(async () => []), keys: [], tmp, listen: true });
  onTestFinished(() => mf.dispose());
  const { origin } = await mf.ready;
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, timezoneId: "America/Toronto" });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  await page.addInitScript(`document.addEventListener("securitypolicyviolation", (e) => (window.violations ??= []).push(e.violatedDirective))`);
  for (const [path, body] of Object.entries(READS)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ json: body }));
  await page.goto(`${origin}/settings`);
  await page.locator("section.switches").waitFor();
  await page.evaluate(`document.fonts.ready`);
  await page.locator('[data-key="factory:halted"]').click();
  await page.locator(".ask").waitFor();
  expect(await page.locator(".ask button").allTextContents()).toEqual(["Cancel", "Halt the factory"]);
  const wide = `[...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.className)`;
  expect(await page.evaluate(`[document.documentElement.scrollWidth, ${wide}]`)).toEqual([width, []]);
  const buttons = await page.locator("section.switches button").all();
  expect(buttons).toHaveLength(9);
  for (const b of buttons) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.locator("section.switches .halt").allTextContents()).toEqual(["Halt…", "Halt the factory"]);
  expect(await page.evaluate(`window.violations ?? []`)).toEqual([]);
  expect(errors).toEqual([]);
});

// T372: the door's number, + pressed from the keyboard to its end and once more, at the narrowest width and the widest.
test.each([[320, "light"], [1280, "dark"]] as const)("at %i px, %s: + pressed from the keyboard to 12 and once more keeps the focus; nothing overflows, every button at least 44 px high and wide", async (width, colorScheme) => {
  if (typeof browser === "string") return;
  const mf = startWorker({ now: TO, auth: await ownerAuth(async () => []), keys: [], tmp, listen: true });
  onTestFinished(() => mf.dispose());
  const { origin } = await mf.ready;
  const context = await browser.newContext({ viewport: { width, height: 800 }, colorScheme, timezoneId: "America/Toronto" });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  await page.addInitScript(`document.addEventListener("securitypolicyviolation", (e) => (window.violations ??= []).push(e.violatedDirective))`);
  const writes: string[] = [];
  await page.route((u) => u.pathname === "/factory/door", (r) => (writes.push(r.request().postData() ?? ""), r.fulfill({ json: {} })));
  for (const [path, body] of Object.entries(READS)) await page.route((u) => u.pathname === path, (r) => r.fulfill({ json: body }));
  await page.goto(`${origin}/settings`);
  await page.locator("section.switches").waitFor();
  await page.evaluate(`document.fonts.ready`);
  await page.locator('[data-key="proposals:more"]').focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press(i % 2 === 0 ? "Enter" : "Space");
  const focused = `[document.activeElement.getAttribute("data-key"), document.activeElement.getAttribute("aria-disabled")]`;
  expect(await page.evaluate(focused)).toEqual(["proposals:more", "true"]);
  expect(await page.locator(".steps span").textContent()).toBe("12 a day");
  expect(await page.locator(".ask p").allTextContents())
    .toEqual(["Let the doctor make 12 proposals a day?", "Each runner that checks them spends about 40m a day on it, at worst 3h 24m."]);
  expect(await page.locator(".ask button").allTextContents()).toEqual(["Cancel", "Make it 12"]);
  const wide = `[...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.className)`;
  expect(await page.evaluate(`[document.documentElement.scrollWidth, ${wide}]`)).toEqual([width, []]);
  const buttons = await page.locator("section.switches button").all();
  expect(buttons).toHaveLength(9);
  for (const b of buttons) {
    const box = (await b.boundingBox())!;
    expect([box.height, box.width].every((x) => x >= 44)).toBe(true);
  }
  expect(writes).toEqual([]);
  expect(await page.evaluate(`window.violations ?? []`)).toEqual([]);
  expect(errors).toEqual([]);
});
