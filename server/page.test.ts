// The status page in a real browser (Chromium, through playwright-core) against the
// Worker of wrangler.toml's `main` in workerd, through miniflare. The test stands where
// Cloudflare Access stands: it adds the owner's Access token to every request the
// browser makes. Each command button is pressed twice at once, and the server's answer is
// held while the page is checked: one command is sent, and nothing shows as done.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import type { Browser, BrowserContext, Locator, Page, Request } from "playwright-core";
import { afterAll, beforeEach, expect, onTestFinished, test as vitest, vi } from "vitest";
import { specHash } from "../core/step.ts";
import { holdsToken } from "../runner/account.ts";
import { fp, sha } from "../core/test/fixture.ts";
import { tempDir } from "../core/test/temp.ts";
import type { Config } from "../core/types.ts";
import { CLAIMS, OWNER_TOKEN, keyPair, ownerAuth, sign } from "./test/access.ts";
import { ciSet, launchBrowser } from "./test/browser.ts";
import { ROOT, startWorker } from "./test/workerd.ts";
import { ENV, gate } from "./test/world.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const NOW = 4_102_444_800_000; // 2100: the object's alarm never fires during the test

// Miniflare's directories and the browser's profile go in one of ours, which afterAll removes.
const tmp = mkdtempSync(join(tmpdir(), "page-test-"));
const inTmp = async <V>(fn: () => Promise<V>): Promise<V> => {
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    return await fn();
  } finally {
    if (outer === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = outer;
  }
};

// Without a browser the page's tests are skipped, with the reason as the skip's name, except
// in CI, where that fails (server/test/browser.ts).
const launched = await inTmp(() => launchBrowser()).catch((e: unknown) => {
  rmSync(tmp, { recursive: true, force: true }); // afterAll never runs: the file fails here
  throw e;
});
const browser = typeof launched === "string" ? null : launched;
const test = browser === null ? vitest.skip : vitest;
if (typeof launched === "string") vitest.skip(launched, () => undefined);

const { privateKey, jwk } = await keyPair("k1");
const jwt = await sign(privateKey, { alg: "RS256", kid: "k1" }, { ...CLAIMS, iat: NOW / 1000, nbf: NOW / 1000 - 1, exp: NOW / 1000 + 3600 });
const auth = await ownerAuth(async () => [jwk]);

// Each test has a factory of its own: a new Worker, a new Durable Object.
let mf: Miniflare;
let origin: string;
async function factory(config?: Config): Promise<void> {
  const own = startWorker({ now: NOW, auth, keys: [jwk], tmp, listen: true, ...(config === undefined ? {} : { config }) });
  mf = own;
  onTestFinished(() => own.dispose());
  origin = (await own.ready).origin;
}
beforeEach(() => factory());

let keyNo = 0;
// The owner's command line, beside the page: to set up a ticket, or change it underneath.
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await mf.dispatchFetch(`http://factory${path}`, {
    method, headers: { authorization: `Bearer ${OWNER_TOKEN}`, "idempotency-key": `api-${++keyNo}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return res.json();
}
const submit = (event: object) => mf.dispatchFetch("http://factory/test/submit", { method: "POST", body: JSON.stringify(event) });
const logged = async (kind: string): Promise<any[]> => (await api("GET", "/events")).events.filter((e: { kind: string }) => e.kind === kind);

async function ticket(title = "Add a thing", body = "Make it so."): Promise<number> {
  return (await api("POST", "/tickets", { title, body })).ticket;
}

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

interface Opened {
  page: Page;
  commands: Request[]; // every request the page made that was not a read
  errors: string[];
}

async function open(options: { signedIn?: boolean; width?: number } = {}): Promise<Opened> {
  const context: BrowserContext = await browser!.newContext({
    viewport: { width: options.width ?? 1000, height: 800 },
    extraHTTPHeaders: options.signedIn === false ? {} : { "cf-access-jwt-assertion": jwt },
  });
  context.setDefaultTimeout(5_000); // a page that never draws fails fast
  onTestFinished(() => context.close());
  const page = await context.newPage();
  const commands: Request[] = [];
  const errors: string[] = [];
  page.on("request", (r) => {
    if (r.headers().authorization !== undefined) errors.push(`a request carried a credential: ${r.url()}`);
    if (r.method() !== "GET") commands.push(r);
  });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => void (m.type() === "error" && errors.push(m.text())));
  await page.goto(`${origin}/work`);
  if (options.signedIn !== false) await page.locator("#tickets").waitFor({ state: "attached" });
  return { page, commands, errors };
}

const card = (page: Page, id: number): Locator => page.locator(`li.ticket[data-ticket="${id}"]`);
const answer = (page: Page) => page.locator("#answer").textContent();

// Presses `button` twice at once, with the server's answer to `path` held until the page
// has been checked by `meanwhile`. Returns the commands the page sent.
async function pressTwice(o: Opened, button: Locator, path: string, meanwhile: () => Promise<void>): Promise<Request[]> {
  const held = gate();
  const answered: number[] = [];
  await o.page.route(`${origin}${path}`, async (route) => {
    const res = await route.fetch(); // the server has taken the command...
    answered.push(res.status());
    await held.promise; // ...and the page has not heard
    await route.fulfill({ response: res });
  });
  const before = o.commands.length;
  await button.click({ clickCount: 2 });
  await expect.poll(() => answered.length).toBe(1);
  await new Promise((r) => setTimeout(r, 100)); // time for a second command, were one coming
  expect(await answer(o.page)).toMatch(/^Sending: /);
  await meanwhile();
  held.open();
  await expect.poll(() => answer(o.page)).toMatch(/^Done: /);
  return o.commands.slice(before);
}

test("the page and its script are served with a strict policy, and hold no credential", async () => {
  const html = await fetch(`${origin}/work`);
  expect(html.status).toBe(200);
  expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
  const style = /<style>([^<]*)<\/style>/.exec(readFileSync(join(ROOT, "server/page/index.html"), "utf8"))![1]!;
  expect(html.headers.get("content-security-policy")).toBe([
    "default-src 'none'", "script-src 'self'", "connect-src 'self'", `style-src 'sha256-${createHash("sha256").update(style).digest("base64")}'`,
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'",
  ].join("; "));
  for (const [h, v] of [["cache-control", "no-store"], ["x-content-type-options", "nosniff"], ["referrer-policy", "no-referrer"]]) {
    expect(html.headers.get(h!)).toBe(v);
  }
  const js = await fetch(`${origin}/page.js`);
  expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  const source = (await html.text()) + (await js.text());
  expect(source).not.toMatch(/authorization|bearer|cf-access|token|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\son[a-z]+=/i);
  expect((await fetch(`${origin}/tickets`)).status).toBe(401); // the data stays behind the owner's door

  const o = await open({ signedIn: false });
  await expect.poll(() => o.page.locator("#main").textContent()).toBe("Could not read the factory: not signed in");
});

test("approve sends one command with the hash of the text shown, and shows nothing as done before the answer", async () => {
  const id = await ticket("Approve me", "line one\nline two");
  const o = await open();
  const c = card(o.page, id);
  expect(await c.locator(".phase").textContent()).toBe("idle");
  expect(await c.locator(".waiting").textContent()).toBe("owner:approve");
  const shown = { title: (await c.locator(".title").textContent())!, body: (await c.locator(".body").textContent())! };
  const sent = await pressTwice(o, c.locator('[data-command^="approve"]'), `/tickets/${id}/approve`, async () => {
    expect(await c.locator(".phase").textContent()).toBe("idle");
  });
  expect(sent.map((r) => [r.method(), new URL(r.url()).pathname])).toEqual([["POST", `/tickets/${id}/approve`]]);
  expect(JSON.parse(sent[0]!.postData()!)).toEqual({ spec_hash: specHash(shown.title, shown.body) });
  expect((await logged("Approved")).filter((e) => e.ticket_id === id)).toMatchObject([{ rejected: null }]);
  await expect.poll(() => c.locator(".phase").textContent()).toBe("build");
  expect(await c.locator(".waiting").textContent()).toBe("runner:none-online");
  expect(await c.locator(".events").textContent()).toContain("Approved by owner:");
  expect(o.errors).toEqual([]);
});

test("stop sends one command, and the page shows the ticket held", async () => {
  const id = await ticket();
  await api("POST", `/tickets/${id}/approve`, { spec_hash: (await api("GET", `/tickets/${id}`)).ticket.spec_hash });
  const o = await open();
  const c = card(o.page, id);
  expect(await c.locator(".phase").textContent()).toBe("build");
  const sent = await pressTwice(o, c.locator('[data-command^="stop"]'), `/tickets/${id}/stop`, async () => {
    expect(await c.locator(".phase").textContent()).toBe("build");
  });
  expect(sent).toHaveLength(1);
  expect((await logged("Stopped")).filter((e) => e.ticket_id === id)).toMatchObject([{ rejected: null }]);
  await expect.poll(() => c.locator(".phase").textContent()).toBe("hold");
  expect(await c.locator(".waiting").textContent()).toBe("owner:approve (stopped)");
  expect(o.errors).toEqual([]);
});

test("halt and resume each send one command, and the page shows the factory halted, then running", async () => {
  const id = await ticket();
  await api("POST", `/tickets/${id}/approve`, { spec_hash: (await api("GET", `/tickets/${id}`)).ticket.spec_hash });
  const o = await open();
  const state = o.page.locator("#factory .state");
  expect(await state.textContent()).toBe("Running");
  const halted = await pressTwice(o, o.page.locator('[data-command="halt"]'), "/factory/halt", async () => {
    expect(await state.textContent()).toBe("Running");
  });
  expect(halted).toHaveLength(1);
  await expect.poll(() => state.textContent()).toBe("Halted: owner");
  expect(await card(o.page, id).locator(".waiting").textContent()).toBe("owner:resume (owner)");

  const resumed = await pressTwice(o, o.page.locator('[data-command="resume"]'), "/factory/resume", async () => {
    expect(await state.textContent()).toBe("Halted: owner");
  });
  expect(resumed).toHaveLength(1);
  await expect.poll(() => state.textContent()).toBe("Running");
  expect([(await logged("Halted")).length, (await logged("Resumed")).length]).toEqual([1, 1]);
  expect(o.errors).toEqual([]);
});

test("while a command is out, Refresh and every command button are disabled: no second command can go", async () => {
  await ticket();
  const o = await open();
  const state = o.page.locator("#factory .state");
  const sent = await pressTwice(o, o.page.locator('[data-command="halt"]'), "/factory/halt", async () => {
    expect(await o.page.locator("#refresh").isDisabled()).toBe(true);
    await o.page.locator("#refresh").click({ force: true }); // a press on it does nothing
    await new Promise((r) => setTimeout(r, 200));
    expect(await o.page.locator("button.command").evaluateAll((bs) => bs.map((b) => (b as { disabled: boolean }).disabled))).toEqual([true, true]);
    await o.page.locator("button.command").first().click({ force: true });
    expect(await state.textContent()).toBe("Running");
  });
  expect(sent.map((r) => new URL(r.url()).pathname)).toEqual(["/factory/halt"]);
  await expect.poll(() => state.textContent()).toBe("Halted: owner");
  expect(await o.page.locator("#refresh").isDisabled()).toBe(false);
  expect(await o.page.locator('[data-command="resume"]').isDisabled()).toBe(false);
  expect(o.errors).toEqual([]);
});

test("buttons drawn while a command is out are drawn disabled", async () => {
  await ticket();
  const o = await open();
  const read = gate();
  await o.page.route(`${origin}/tickets`, async (route) => (await read.promise, route.continue()));
  await o.page.locator("#refresh").click(); // a read is out, and held
  const sent = await pressTwice(o, o.page.locator('[data-command="halt"]'), "/factory/halt", async () => {
    await o.page.locator("#factory").evaluate((e) => void ((e as { dataset: Record<string, string> }).dataset.old = "yes"));
    read.open(); // the read answers while the command is out: the page is drawn again
    await expect.poll(() => o.page.locator("#factory[data-old]").count()).toBe(0);
    expect(await o.page.locator("button.command").evaluateAll((bs) => bs.map((b) => (b as { disabled: boolean }).disabled))).toEqual([true, true]);
  });
  expect(sent.map((r) => new URL(r.url()).pathname)).toEqual(["/factory/halt"]);
  expect(o.errors).toEqual([]);
});

test("acknowledge sends one command, and the page shows the fault acknowledged", async () => {
  await submit({ actor: "timer", ticket_id: null, dedup: null, kind: "FaultRaised", payload: { class: "effect-failed", subject: "effect:99", detail: {} } });
  const fault = (await api("GET", "/faults")).faults.find((f: { subject: string }) => f.subject === "effect:99");
  const o = await open();
  const item = o.page.locator(`li.fault[data-fault="${fault.id}"]`);
  const sent = await pressTwice(o, item.locator("button"), `/faults/${fault.id}/ack`, async () => {
    expect(await item.textContent()).not.toContain("acknowledged");
  });
  expect(sent).toHaveLength(1);
  await expect.poll(() => item.textContent()).toContain("(acknowledged)");
  expect(await item.locator("button").count()).toBe(0);
  expect(o.errors).toEqual([]);
});

test("a model-account fault note containing markup is shown as plain text (#117)", async () => {
  const raw = `<img src=x onerror="window.__xss=1"><b>Resets at 19:00 UTC</b>`;
  await submit({ actor: "timer", ticket_id: null, dedup: null, kind: "FaultRaised", payload: { class: "model-account", subject: "R1", detail: { runner: 1, note: raw } } });
  const fault = (await api("GET", "/faults")).faults.find((f: { class: string; subject: string }) => f.class === "model-account" && f.subject === "R1");
  const o = await open();
  const item = o.page.locator(`li.fault[data-fault="${fault.id}"]`);
  const note = item.locator(".note");
  expect((await note.textContent())?.trim()).toBe(raw);
  expect(await item.locator("img, b, script").count()).toBe(0);
  expect(await o.page.evaluate(() => (globalThis as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
  expect(o.errors).toEqual([]);
});

test("a token-leak fault says which ticket, job and runner, that nothing was sent, and to rotate the token, and holds no form of it (#116)", async () => {
  await submit({ actor: "runner:1", ticket_id: null, dedup: null, kind: "FaultRaised", payload: { class: "token-leak", subject: "J7", detail: { job: 7, ticket: 3, runner: 1 } } });
  const fault = (await api("GET", "/faults")).faults.find((f: { class: string }) => f.class === "token-leak");
  const o = await open();
  const item = o.page.locator(`li.fault[data-fault="${fault.id}"]`);
  expect((await item.locator(".action").textContent())?.trim())
    .toBe(`Runner R1 found the model token in what job J7 produced for ticket T3. Nothing was pushed or sent. Ticket T3 is parked (token-leak) and runner R1 is paused from new leases until acknowledged (if it is the only runner, other tickets' jobs wait in the queue until then). Recover: rotate the token on runner R1, then run \`scripts/factory ack ${fault.id}\`.`);
  expect(holdsToken(await o.page.content(), "sk-ant-oat01-fake-token-for-tests-only")).toBe(false);
  expect(o.errors).toEqual([]);
});

// The ticket approved, its build leased and reported as a push to PR `pr`, as World.push (server/test/world.ts) does.
async function withPr(id: number, pr: number): Promise<void> {
  await api("POST", `/tickets/${id}/approve`, { spec_hash: (await api("GET", `/tickets/${id}`)).ticket.spec_hash });
  const ev = (actor: string, kind: string, payload: object) => submit({ actor, ticket_id: null, dedup: null, kind, payload });
  await ev("owner:leo", "RunnerRegistered", { name: "r1", token_hash: "a".repeat(64) });
  await ev("github", "MainObserved", { main_sha: sha("m0"), ci: "pass" });
  const t = (await api("GET", `/tickets/${id}`)).ticket;
  const token = (await api("GET", "/factory")).factory.next_token;
  await ev("runner:1", "LeaseGranted", { job: t.job_id, runner: 1, token, head_at_lease: null, main_sha: sha("m0") });
  const head = sha(`head-${id}`);
  const observation = {
    pr_number: pr, state: "open", merged: false, merge_sha: null, base_ref: ENV.config.repo.main, head_ref: t.branch, head_sha: head,
    main_sha: sha("m0"), behind_by: 0, diff_fp: fp(head), files: [], owner_lane: false, owner_review: null, ci: { sha: head, state: "pending", runs: [] },
  };
  await ev("runner:1", "JobReported", {
    job: t.job_id, token, runner: 1, result: { pushed: head, pr_number: pr, failed_step: null, note: null, usage: null }, observation, diff: null,
  });
}

test("a ticket shows its budgets and a link to its pull request", async () => {
  const id = await ticket();
  await withPr(id, 77);
  const o = await open();
  const c = card(o.page, id);
  expect(await c.locator(".phase").textContent()).toBe("ci");
  expect(await c.locator(".budgets").textContent()).toBe(`rework 0/${ENV.config.budgets.max_work}, retries 0/${ENV.config.budgets.max_env} · PR #77`);
  expect(await c.locator(".budgets a").getAttribute("href")).toBe(`https://github.com/${ENV.config.repo.name}/pull/77`);
  expect(o.errors).toEqual([]);
});

test("a repository that is not owner/name gets no link: the PR is plain text", async () => {
  for (const name of ["javascript:a/b", "javascript:window.owned=1//a/b", "evil.example/x/y", "a/b\" onmouseover=\"x"]) {
    await factory({ ...ENV.config, repo: { ...ENV.config.repo, name } } as Config);
    await withPr(await ticket(), 77);
    const o = await open();
    expect(await o.page.locator(".budgets").textContent()).toMatch(/· PR #77$/);
    expect(await o.page.locator(".budgets a").count()).toBe(0);
    expect(await o.page.evaluate("window.owned")).toBeUndefined();
  }
});

test("approving after the text changed underneath shows the refusal and the new text", async () => {
  const id = await ticket("The old text", "old body");
  const o = await open();
  const c = card(o.page, id);
  expect(await c.locator(".title").textContent()).toBe("The old text");
  const { version } = (await api("GET", `/tickets/${id}`)).ticket;
  await api("PUT", `/tickets/${id}`, { version, title: "The new text", body: "new body" });
  await c.locator('[data-command^="approve"]').click();
  await expect.poll(() => answer(o.page)).toMatch(/^Refused: /);
  const approved = (await logged("Approved")).filter((e) => e.ticket_id === id);
  expect(approved).toHaveLength(1);
  expect(approved[0].payload.spec_hash).toBe(specHash("The old text", "old body"));
  expect(await answer(o.page)).toBe(`Refused: approve T${id}. rejected: ${approved[0].rejected}; why: hash.`);
  await expect.poll(() => c.locator(".title").textContent()).toBe("The new text");
  expect(await c.locator(".body").textContent()).toBe("new body");
  expect(await c.locator(".phase").textContent()).toBe("idle");
  // Approved again, it approves the new text: the hash sent is the one read with what is shown now.
  await c.locator('[data-command^="approve"]').click();
  await expect.poll(() => answer(o.page)).toMatch(/^Done: /);
  expect(JSON.parse(o.commands.at(-1)!.postData()!)).toEqual({ spec_hash: specHash("The new text", "new body") });
  await expect.poll(() => c.locator(".phase").textContent()).toBe("build");
  expect(o.errors).toEqual(["Failed to load resource: the server responded with a status of 409 (Conflict)"]); // the browser's own log of the 409
});

test("a ticket with more than 500 events shows its newest events on the status page (#100)", async () => {
  const id = await ticket("Many events", "body");
  for (let i = 1; i <= 510; i++) {
    await api("PUT", `/tickets/${id}`, { version: i, title: `Edit ${i}`, body: "body" });
  }
  const read = await api("GET", `/tickets/${id}`);
  expect(read.has_older_events).toBe(true);
  expect(read.events).toHaveLength(500);
  const newestSeq = read.events.at(-1).seq;

  const o = await open();
  const c = card(o.page, id);
  const lines = await c.locator(".events li").allTextContents();
  expect(lines.length).toBeGreaterThan(0);
  // Newest event is shown first on the status page, not events 491..500.
  expect(lines[0]).toContain(`#${newestSeq} `);
  expect(o.errors).toEqual([]);
});

test("text from the server is shown as text: markup in a ticket is never run or drawn", async () => {
  const title = `<img src=x onerror="window.owned=1"><b id="bold">bold</b>`;
  const body = `</pre><script>window.owned=2</script><a id="link" href="javascript:window.owned=3">x</a>`;
  const id = await ticket(title, body);
  const o = await open();
  const c = card(o.page, id);
  expect(await c.locator(".title").textContent()).toBe(title);
  expect(await c.locator(".body").textContent()).toBe(body);
  expect(await o.page.locator("img, script:not([src]), #bold, #link").count()).toBe(0);
  expect(await o.page.evaluate("window.owned")).toBeUndefined();
  expect(o.errors).toEqual([]);
});

test("at a phone's width nothing overflows sideways, and every button can be pressed", async () => {
  const id = await ticket(`A long title ${"without-any-break-".repeat(12)}`, `${"x".repeat(400)}\n${"word ".repeat(80)}`);
  await submit({ actor: "timer", ticket_id: null, dedup: null, kind: "FaultRaised", payload: { class: "effect-failed", subject: "effect:phone", detail: {} } });
  const o = await open({ width: 390 });
  await card(o.page, id).waitFor();
  // No element reaches past the viewport's right edge, and none scrolls sideways inside itself.
  const wide = `[...document.querySelectorAll("body *")]
    .filter((e) => e.getBoundingClientRect().right > innerWidth || e.scrollWidth > e.clientWidth + 1).map((e) => e.tagName)`;
  expect(await o.page.evaluate(`[document.documentElement.scrollWidth, innerWidth, ${wide}]`)).toEqual([390, 390, []]);
  const buttons = await o.page.locator("button").all();
  expect(buttons.length).toBeGreaterThan(3);
  for (const b of buttons) {
    await b.scrollIntoViewIfNeeded();
    const box = (await b.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await b.click({ trial: true }); // visible, enabled, and the topmost element at its centre
  }
  const shot = process.env.PAGE_SCREENSHOT;
  await o.page.screenshot({ path: shot ?? join(tempDir("page-"), "phone.png"), fullPage: true });
  expect(o.errors).toEqual([]);
});

vitest("which browser: the bundled one if it is there and launches, else Chrome if it is there; none fails in CI and skips elsewhere", async () => {
  const fake = {} as Browser;
  let said: string[] = [];
  let tried: unknown[] = [];
  // For each browser: true, it launches; false, it is there but will not start; null, it is not there.
  // `pathless`: a system with no path for Chrome.
  const finder = (ci: boolean, bundled: boolean | null, chrome: boolean | null, pathless = false) => {
    said = [];
    tried = [];
    const at: Record<string, boolean | null> = { "/b/chrome": bundled, "/c/chrome": chrome };
    return {
      ci, bundled: "/b/chrome", chrome: pathless ? undefined : "/c/chrome", has: (p: string) => (at[p] ?? null) !== null, say: (l: string) => void said.push(l),
      launch: async (o: { channel?: string }) => {
        tried.push(o);
        if (o.channel === "chrome" ? chrome : bundled) return fake;
        throw new Error(`${o.channel ?? "bundled"} would not start\nmore`);
      },
    };
  };
  expect([await launchBrowser(finder(true, true, true)), tried]).toEqual([fake, [{}]]);
  expect([await launchBrowser(finder(true, null, true)), tried]).toEqual([fake, [{ channel: "chrome" }]]);
  // There but will not launch: Chrome is tried next.
  expect([await launchBrowser(finder(true, false, true)), tried]).toEqual([fake, [{}, { channel: "chrome" }]]);
  expect([await launchBrowser(finder(false, false, true)), said]).toEqual([fake, []]);
  // Neither launches: each attempt is named. CI fails; elsewhere the reason is the skip.
  const no = "no browser for the status page's test.";
  const both = `${no} playwright-core's Chromium at /b/chrome: bundled would not start; the machine's Google Chrome at /c/chrome: chrome would not start`;
  await expect(launchBrowser(finder(true, false, false))).rejects.toThrow(both);
  expect([tried, said]).toEqual([[{}, { channel: "chrome" }], []]);
  await expect(launchBrowser(finder(true, null, false))).rejects.toThrow(
    `${no} playwright-core's Chromium at /b/chrome: not installed; the machine's Google Chrome at /c/chrome: chrome would not start`);
  expect(await launchBrowser(finder(false, false, false))).toBe(both);
  expect(said).toEqual([`SKIPPED server/page.test.ts: ${both}`]);
  // Neither there: nothing is launched, so playwright-core leaves no profile behind.
  const none = `${no} playwright-core's Chromium at /b/chrome: not installed; the machine's Google Chrome at /c/chrome: not installed`;
  await expect(launchBrowser(finder(true, null, null))).rejects.toThrow(none);
  expect(tried).toEqual([]);
  expect(await launchBrowser(finder(false, null, null))).toBe(none);
  expect([tried, said]).toEqual([[], [`SKIPPED server/page.test.ts: ${none}`]]);
  // A system with no path for Chrome: it is not looked for at another's, nor launched.
  const nowhere = `${no} playwright-core's Chromium at /b/chrome: not installed; the machine's Google Chrome: not installed`;
  await expect(launchBrowser(finder(true, null, true, true))).rejects.toThrow(nowhere);
  expect(tried).toEqual([]);
  expect(await launchBrowser(finder(false, null, true, true))).toBe(nowhere);
  expect(tried).toEqual([]);
});

vitest("CI counts as set unless it is missing, empty, 0 or false", () => {
  expect([undefined, "", "0", "false", "FALSE", "true", "1", "yes"].map(ciSet)).toEqual([false, false, false, false, false, true, true, true]);
});

test("the status page shows the server commit and each runner's commit (#203)", async () => {
  const serverCommit = "a1b2c3d4e5" + "0".repeat(30);
  const runnerCommit = "f9e8d7c6b5" + "1".repeat(30);
  const own = startWorker({ now: NOW, auth, keys: [jwk], tmp, listen: true, commit: serverCommit });
  mf = own;
  onTestFinished(() => own.dispose());
  origin = (await own.ready).origin;

  const cred = "page-runner-cred";
  const hash = createHash("sha256").update(cred).digest("hex");
  await api("POST", "/runners", { name: "mac-1", token_hash: hash });
  await fetch(`${origin}/runner/lease`, {
    method: "POST",
    headers: { authorization: `Bearer ${cred}`, "content-type": "application/json" },
    body: JSON.stringify({ limited: true, config_hash: "c".repeat(64), version: runnerCommit, protocol: 2 }),
  });

  const { page } = await open();
  const text = await page.locator("#factory").innerText();
  expect(text).toContain(`commit ${serverCommit.slice(0, 10)}`);
  expect(text).toContain(`R1 mac-1 (${runnerCommit.slice(0, 10)})`);
});
