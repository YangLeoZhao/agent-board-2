// The status page in a real browser (Chromium, through playwright-core) against a live
// simulation world from server/sim/world.ts (issue #123). No second fake: every API call
// goes to the simulation's real owner() door while the world steps underneath.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { afterAll, expect, onTestFinished, test as vitest, vi } from "vitest";
import { runSeed, type SimStepHandle } from "./sim/world.ts";
import { launchBrowser } from "./test/browser.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const HTML = readFileSync(new URL("./page/index.html", import.meta.url), "utf8");
const SCRIPT = readFileSync(new URL("./page/page.js", import.meta.url), "utf8");
const STYLE = /<style>([^<]*)<\/style>/.exec(HTML)![1]!;
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");
const CSP = [
  "default-src 'none'", "script-src 'self'", "connect-src 'self'", `style-src 'sha256-${STYLE_HASH}'`,
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'",
].join("; ");

const tmp = mkdtempSync(join(tmpdir(), "page-sim-test-"));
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

const launched = await inTmp(() => launchBrowser()).catch((e: unknown) => {
  rmSync(tmp, { recursive: true, force: true });
  throw e;
});
const browser = typeof launched === "string" ? null : launched;
const test = browser === null ? vitest.skip : vitest;
// With every test skipped, afterAll never runs: nothing needs the directory, so it goes now.
if (browser === null) rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
if (typeof launched === "string") vitest.skip(launched, () => undefined);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

async function startSimProxy(getHandle: () => SimStepHandle): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": CSP,
        });
        res.end(HTML);
        return;
      }
      if (req.method === "GET" && url.pathname === "/page.js") {
        res.writeHead(200, {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-type": "text/javascript; charset=utf-8",
        });
        res.end(SCRIPT);
        return;
      }
      const handle = getHandle();
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      }
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
      const webReq = new Request(`http://sim${url.pathname}${url.search}`, {
        method: req.method ?? "GET",
        headers,
        ...(body === undefined || body.length === 0 ? {} : { body: new Uint8Array(body) }),
      });
      const webRes = await handle.ownerFetch(webReq);
      const outHeaders: Record<string, string> = {};
      webRes.headers.forEach((v, k) => { outHeaders[k] = v; });
      res.writeHead(webRes.status, outHeaders);
      res.end(Buffer.from(await webRes.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(e));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

interface Snapshot {
  factoryState: string;
  factoryMeta: string;
  faults: { id: string; acked: boolean }[];
  tickets: { id: string; title: string; phase: string; waiting: string; events: string[] }[];
}

async function apiSnapshot(handle: SimStepHandle): Promise<Snapshot> {
  const get = async (path: string) => {
    const res = await handle.ownerFetch(
      new Request(`http://sim${path}`, { headers: { authorization: `Bearer ${handle.ownerToken}` } }),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };
  const [factoryRes, faultsRes, listRes] = await Promise.all([get("/factory"), get("/faults"), get("/tickets")]);
  const details = await Promise.all((listRes.tickets as { id: number }[]).map((t) => get(`/tickets/${t.id}`)));
  const f = factoryRes.factory;
  const openFaults = (faultsRes.faults as { id: number; resolved_seq: number | null; acked_seq: number | null }[])
    .filter((x) => x.resolved_seq === null);
  return {
    factoryState: f.halted ? `Halted: ${f.halt_reason}` : "Running",
    factoryMeta: `main ${f.main_sha === null ? "unknown" : f.main_sha.slice(0, 10)}, baseline ${f.baseline}, commit ${typeof factoryRes.commit === "string" ? factoryRes.commit.slice(0, 10) : "unknown"}`,
    faults: openFaults.map((x) => ({ id: String(x.id), acked: x.acked_seq !== null })),
    tickets: details.map((r) => {
      const t = r.ticket;
      const w = t.waiting;
      const events = (r.events as { seq: number; kind: string; actor: string; actions: string[]; rejected: string | null }[])
        .slice(-5)
        .reverse()
        .map((e) => `#${e.seq} ${e.kind} by ${e.actor}: ${e.rejected === null ? (e.actions.length === 0 ? "no actions" : e.actions.join(", ")) : `rejected (${e.rejected})`}`);
      return {
        id: String(t.id),
        title: t.title,
        phase: t.phase,
        waiting: w.detail === null ? w.on : `${w.on} (${w.detail})`,
        events,
      };
    }),
  };
}

async function pageSnapshot(page: Page): Promise<Snapshot> {
  const factoryState = (await page.locator("#factory .state").textContent()) ?? "";
  const factoryMeta = (await page.locator("#factory .muted").textContent()) ?? "";
  const faultLocs = page.locator("#faults li.fault");
  const faultCount = await faultLocs.count();
  const faults: Snapshot["faults"] = [];
  for (let i = 0; i < faultCount; i++) {
    const li = faultLocs.nth(i);
    faults.push({
      id: (await li.getAttribute("data-fault")) ?? "",
      acked: ((await li.textContent()) ?? "").includes("(acknowledged)"),
    });
  }
  const ticketLocs = page.locator("#tickets li.ticket");
  const ticketCount = await ticketLocs.count();
  const tickets: Snapshot["tickets"] = [];
  for (let i = 0; i < ticketCount; i++) {
    const li = ticketLocs.nth(i);
    tickets.push({
      id: (await li.getAttribute("data-ticket")) ?? "",
      title: (await li.locator(".title").textContent()) ?? "",
      phase: (await li.locator(".phase").textContent()) ?? "",
      waiting: (await li.locator(".waiting").textContent()) ?? "",
      events: await li.locator(".events li").allTextContents(),
    });
  }
  return { factoryState, factoryMeta, faults, tickets };
}

// Everything the page drew in #main, plus each command button it offers.
async function drawn(p: Page): Promise<string> {
  const text = await p.locator("#main").innerText();
  const commands: string[] = [];
  for (const b of await p.locator("button.command").all()) commands.push((await b.getAttribute("data-command")) ?? "");
  return `${text}\n${commands.join("|")}`;
}

test("status page stays equal to the owner API across a moving simulation world (#123)", async () => {
  let activeHandle!: SimStepHandle;
  const proxy = await startSimProxy(() => activeHandle);
  onTestFinished(() => proxy.close());

  const seeds = [1, 7, 42];
  const checkpoints = new Set([20, 40, 60]);
  let sawPhaseChange = false;
  let sawFault = false;
  let sawDone = false;
  let sawRefused = false;

  for (const seed of seeds) {
    let context: BrowserContext | undefined;
    let page: Page | undefined;
    const errors: string[] = [];
    let prevPhases = new Map<string, string>();
    let stepError: unknown;

    try {
      await runSeed(seed, {
        steps: 60,
        onStep: (step, handle) => onStep(step, handle).catch((e: unknown) => {
          stepError ??= e;
          throw e;
        }),
      });
      expect(errors).toEqual([]);
    } catch (e) {
      // runSeed reports an onStep failure as a sim invariant; surface the page's own assertion instead.
      throw stepError ?? e;
    } finally {
      await context?.close();
    }

    async function onStep(step: number, handle: SimStepHandle): Promise<void> {
      activeHandle = handle;

      if (step === 0) {
        context = await browser!.newContext({
          viewport: { width: 1000, height: 800 },
          extraHTTPHeaders: { authorization: `Bearer ${handle.ownerToken}` },
        });
        context.setDefaultTimeout(5_000);
        page = await context.newPage();
        page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
        page.on("console", (m) => {
          if (m.type() === "error" && !m.text().includes("409 (Conflict)")) errors.push(`console: ${m.text()}`);
        });
        await page.goto(`${proxy.origin}/`, { waitUntil: "networkidle" });
        await page.locator("#tickets li.ticket").first().waitFor();
        const expected = await apiSnapshot(handle);
        expect(await pageSnapshot(page)).toEqual(expected);
        prevPhases = new Map(expected.tickets.map((t) => [t.id, t.phase]));
        return;
      }

      if (!checkpoints.has(step) || page === undefined) return;

      // The world has moved underneath while the page still holds the previous checkpoint's DOM.
      const beforeCmd = await apiSnapshot(handle);
      for (const t of beforeCmd.tickets) {
        const old = prevPhases.get(t.id);
        if (old !== undefined && old !== t.phase) sawPhaseChange = true;
      }
      if (beforeCmd.faults.length > 0) sawFault = true;

      // Pick a command button currently rendered on the stale page.
      // Until a refusal has been seen, prefer a button whose state moved underneath
      // (halt/resume refuse as not-enabled; a stop on a settled ticket may still be accepted).
      const btnLocs = page.locator("button.command");
      const btnCount = await btnLocs.count();
      expect(btnCount).toBeGreaterThan(0);
      const buttons: { index: number; command: string }[] = [];
      for (let i = 0; i < btnCount; i++) {
        buttons.push({ index: i, command: (await btnLocs.nth(i).getAttribute("data-command")) ?? "" });
      }

      let chosen = buttons[0]!;
      if (!sawRefused) {
        const liveTicketPhase = new Map(beforeCmd.tickets.map((t) => [t.id, t.phase]));
        const liveHalted = beforeCmd.factoryState.startsWith("Halted:");
        const stale = buttons.find((b) => {
          if (b.command === "halt" && liveHalted) return true;
          if (b.command === "resume" && !liveHalted) return true;
          const mStop = /^stop T(\d+)$/.exec(b.command);
          if (mStop !== null) {
            const ph = liveTicketPhase.get(mStop[1]!);
            return ph === "idle" || ph === "parked" || ph === "merged" || ph === undefined;
          }
          return false;
        });
        if (stale !== undefined) chosen = stale;
      }

      // Click the command button, wait for the command + full re-read to finish.
      await btnLocs.nth(chosen.index).click();
      await page.locator('body[data-sending="no"] #answer.done, body[data-sending="no"] #answer.refused').waitFor();

      const answerClass = await page.locator("#answer").getAttribute("class");
      if (answerClass === "done") sawDone = true;
      if (answerClass === "refused") sawRefused = true;

      // After re-reading, what the page shows must equal what the owner API answers right now.
      const afterCmd = await apiSnapshot(handle);
      expect(await pageSnapshot(page)).toEqual(afterCmd);
      // A fresh tab, with no world step in between, must draw the same page and offer the same commands.
      const fresh = await context!.newPage();
      await fresh.goto(`${proxy.origin}/`, { waitUntil: "networkidle" });
      await fresh.locator("#tickets li.ticket").first().waitFor();
      expect(await drawn(page)).toEqual(await drawn(fresh));
      await fresh.close();
      if (afterCmd.faults.length > 0) sawFault = true;
      prevPhases = new Map(afterCmd.tickets.map((t) => [t.id, t.phase]));
    }
  }

  expect(sawPhaseChange).toBe(true);
  expect(sawFault).toBe(true);
  expect(sawDone).toBe(true);
  expect(sawRefused).toBe(true);
});

// The Approve button's hash covers a ticket's lane, hard mark and lists (#337, #368, T354): the page draws all from the same read.
test("each ticket shows its lane, `hard` only when it is hard, and what it comes after and expects of main only when it does", async () => {
  let activeHandle!: SimStepHandle;
  const proxy = await startSimProxy(() => activeHandle);
  onTestFinished(() => proxy.close());
  let context: BrowserContext | undefined;
  let stepError: unknown;
  try {
    await runSeed(1, {
      steps: 0,
      onStep: (step, handle) => onStep(step, handle).catch((e: unknown) => {
        stepError ??= e;
        throw e;
      }),
    });
  } catch (e) {
    throw stepError ?? e;
  } finally {
    await context?.close();
  }

  async function onStep(step: number, handle: SimStepHandle): Promise<void> {
    if (step !== 0) return;
    activeHandle = handle;
    // An Idempotency-Key is 1 to 200 printable characters with no space (server/owner.ts): a counter, as the world's own commands use.
    let keySeq = 0;
    const cmd = async (path: string, body: object) => {
      const res = await handle.ownerFetch(new Request(`http://sim${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${handle.ownerToken}`, "content-type": "application/json", "idempotency-key": `lane-${++keySeq}` },
        body: JSON.stringify(body),
      }));
      expect(res.status).toBe(200);
      return (await res.json()) as { ticket?: number };
    };
    // A lane is open only while an enabled runner may build it.
    await cmd("/runners", { name: "devin-runner", token_hash: "a".repeat(64), can: ["build:devin"] });
    const hard = String((await cmd("/tickets", { title: "on devin", body: "hard one", lane: "devin", hard: true })).ticket);
    const plain = String((await cmd("/tickets", { title: "on factory", body: "plain one" })).ticket);
    const later = String((await cmd("/tickets", { title: "later", body: "comes last", after: [Number(plain), Number(hard)] })).ticket);
    const markup = `<img src=x onerror="document.body.dataset.owned='yes'">`;
    const expecting = String((await cmd("/tickets", { title: "expecting", body: "rests on main", expects: [{ path: "server/a.ts", text: markup }, { path: "b.ts" }] })).ticket);

    context = await browser!.newContext({ extraHTTPHeaders: { authorization: `Bearer ${handle.ownerToken}` } });
    context.setDefaultTimeout(5_000);
    const page = await context.newPage();
    await page.goto(`${proxy.origin}/`, { waitUntil: "networkidle" });
    const hardLi = page.locator(`#tickets li.ticket[data-ticket="${hard}"]`);
    const plainLi = page.locator(`#tickets li.ticket[data-ticket="${plain}"]`);
    await plainLi.waitFor();
    expect(await hardLi.locator(".lane").textContent()).toBe("lane devin");
    expect(await hardLi.locator(".hard").textContent()).toBe("hard");
    expect(await plainLi.locator(".lane").textContent()).toBe("lane factory");
    expect(await plainLi.locator(".hard").count()).toBe(0);
    expect(await page.locator(`#tickets li.ticket[data-ticket="${later}"] .after`).textContent()).toBe(`comes after T${hard}, T${plain}`);
    expect(await plainLi.locator(".after").count()).toBe(0);
    // Under the body, each as text: the markup in a text is drawn, never run.
    const expectingLi = page.locator(`#tickets li.ticket[data-ticket="${expecting}"]`);
    expect(await expectingLi.locator("pre.body + .expects-head").textContent()).toBe("Before it is built, main must hold:");
    expect(await expectingLi.locator(".expects-head + ul.expects > li").allTextContents()).toEqual([`"${markup}" in server/a.ts`, "the file b.ts"]);
    expect(await expectingLi.locator(".expects img").count()).toBe(0);
    expect(await page.locator("body").getAttribute("data-owned")).toBeNull();
    for (const li of [plainLi, hardLi]) expect([await li.locator(".expects-head").count(), await li.locator(".expects").count()]).toEqual([0, 0]);
  }
});
