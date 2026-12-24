import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { World } from "../test/world.ts";
import { handleWebhook, signWebhook } from "./webhook.ts";

const SECRET = "test-webhook-secret-123";
const REPO = "o/r";

function webhookReq(
  event: string,
  body: unknown,
  opts?: { secret?: string; sig?: string | null; method?: string; raw?: string; headers?: Record<string, string> },
): Request {
  const text = opts?.raw ?? JSON.stringify(body);
  const headers: Record<string, string> = { "content-type": "application/json", ...opts?.headers };
  if (event !== "") headers["x-github-event"] = event;
  const sig = opts?.sig !== undefined ? opts.sig : signWebhook(text, opts?.secret ?? SECRET);
  if (sig !== null) headers["x-hub-signature-256"] = sig;
  const method = opts?.method ?? "POST";
  const init: RequestInit = { method, headers };
  if (method !== "GET") init.body = text;
  return new Request("http://factory/github/webhook", init);
}

describe("GitHub webhook intake", () => {
  test("rejects bad, missing, or wrong-algorithm signatures with 401 and mutates nothing", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const before = { ...w.ticket(t) };
    const eventsBefore = w.events().length;

    const cfg = { secret: SECRET, repoFullName: REPO, db: w.db, clock: w.clock };
    const prPayload = { repository: { full_name: REPO }, pull_request: { number: before.pr_number, head: { sha: before.head_sha } } };
    const raw = JSON.stringify(prPayload);
    const validSha256Hex = createHmac("sha256", SECRET).update(raw).digest("hex");

    expect((await handleWebhook(webhookReq("pull_request", prPayload, { secret: "wrong" }), cfg)).status).toBe(401);
    expect((await handleWebhook(webhookReq("pull_request", prPayload, { sig: null }), cfg)).status).toBe(401);
    expect((await handleWebhook(webhookReq("pull_request", prPayload, { sig: "sha256=nothex" }), cfg)).status).toBe(401);
    // Valid sha256 MAC with wrong algorithm prefix must still be rejected.
    expect((await handleWebhook(webhookReq("pull_request", prPayload, { raw, sig: `md5=${validSha256Hex}` }), cfg)).status).toBe(401);

    expect(w.ticket(t)).toEqual(before);
    expect(w.events()).toHaveLength(eventsBefore);
  });

  test("verifies signature over raw bytes (pretty-printed JSON whose raw bytes differ from JSON.stringify)", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const cfg = { secret: SECRET, repoFullName: REPO, db: w.db, clock: w.clock };
    const prettyRaw = JSON.stringify({ repository: { full_name: REPO }, pull_request: { number: w.ticket(t).pr_number } }, null, 2);
    w.clock.advance(1_000);
    const res = await handleWebhook(webhookReq("pull_request", null, { raw: prettyRaw }), cfg);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, matched: 1 });
  });

  test("rejects oversized bodies with 413 (both declared content-length and streamed)", async () => {
    const w = await new World().start();
    const cfg = { secret: SECRET, repoFullName: REPO, db: w.db, clock: w.clock, maxBodyBytes: 64 };
    const big = JSON.stringify({ pad: "x".repeat(100) });

    const withCl = webhookReq("push", null, { raw: big, headers: { "content-length": String(big.length) } });
    expect((await handleWebhook(withCl, cfg)).status).toBe(413);

    const streamed = new Request("http://factory/github/webhook", {
      method: "POST",
      headers: { "x-github-event": "push", "x-hub-signature-256": signWebhook(big, SECRET) },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(big.slice(0, 40)));
          c.enqueue(new TextEncoder().encode(big.slice(40)));
          c.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    expect((await handleWebhook(streamed, cfg)).status).toBe(413);
  });

  test("takes a body of exactly maxBodyBytes (read and declared) and rejects it one byte lower", async () => {
    const w = await new World().start();
    let mainPushes = 0;
    const raw = JSON.stringify({ repository: { full_name: REPO }, ref: "refs/heads/main", head_commit: { message: "café" } });
    const limit = new TextEncoder().encode(raw).byteLength;
    expect(limit).toBeGreaterThan(raw.length);
    const cfg = { secret: SECRET, repoFullName: REPO, db: w.db, clock: w.clock, maxBodyBytes: limit, onMainPush: () => mainPushes++ };

    // 1. No content-length: the limit rests on the bytes read.
    const read = webhookReq("push", null, { raw });
    expect(read.headers.get("content-length")).toBeNull();
    const readRes = await handleWebhook(read, cfg);
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual({ ok: true, matched: 0 });
    expect(mainPushes).toBe(1);

    // 2. content-length declared as exactly the limit.
    const declared = webhookReq("push", null, { raw, headers: { "content-length": String(limit) } });
    const declaredRes = await handleWebhook(declared, cfg);
    expect(declaredRes.status).toBe(200);
    expect(await declaredRes.json()).toEqual({ ok: true, matched: 0 });
    expect(mainPushes).toBe(2);

    // One byte lower, the same delivery is refused: the limit above is the true edge.
    const under = await handleWebhook(webhookReq("push", null, { raw }), { ...cfg, maxBodyBytes: limit - 1 });
    expect(under.status).toBe(413);
    expect(mainPushes).toBe(2);
  });

  test("ignores deliveries for other repositories with 202, unknown events, and closed PRs", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const cfg = { secret: SECRET, repoFullName: REPO, db: w.db, clock: w.clock };
    w.clock.advance(2_000);
    const before = { ...w.ticket(t) };

    // Wrong repository
    const otherRepo = await handleWebhook(
      webhookReq("pull_request", { repository: { full_name: "someone/else" }, pull_request: { number: before.pr_number } }),
      cfg,
    );
    expect(otherRepo.status).toBe(202);
    expect(w.ticket(t).observe_due).toBe(before.observe_due);

    // Unknown event carrying pull_request
    const unknownEv = await handleWebhook(
      webhookReq("pull_request_review_comment", { repository: { full_name: REPO }, pull_request: { number: before.pr_number } }),
      cfg,
    );
    expect(unknownEv.status).toBe(200);
    expect(await unknownEv.json()).toEqual({ ok: true, matched: 0 });
    expect(w.ticket(t).observe_due).toBe(before.observe_due);

    // Closed PR is not matched (`pr = 'open'` filter)
    w.db.exec("UPDATE tickets SET pr = 'closed' WHERE id = ?", [t]);
    const closedRes = await handleWebhook(
      webhookReq("pull_request", { repository: { full_name: REPO }, pull_request: { number: before.pr_number } }),
      cfg,
    );
    expect(closedRes.status).toBe(200);
    expect(await closedRes.json()).toEqual({ ok: true, matched: 0 });

    // Closed PR is not matched by head commit either (`pr = 'open' AND head_sha = ?`)
    const dueCalls: number[][] = [];
    const closedShaRes = await handleWebhook(
      webhookReq("status", { repository: { full_name: REPO }, state: "success", sha: before.head_sha }),
      { ...cfg, onTicketDue: (ids: readonly number[]) => dueCalls.push([...ids]) },
    );
    expect(closedShaRes.status).toBe(200);
    expect(await closedShaRes.json()).toEqual({ ok: true, matched: 0 });
    expect(dueCalls).toEqual([]);
  });

  test("rejects non-POST with 405, malformed payloads with 400, and catches DB throws as 500", async () => {
    const w = await new World().start();
    const cfg = { secret: SECRET, repoFullName: REPO, db: w.db, clock: w.clock };
    expect((await handleWebhook(webhookReq("push", {}, { method: "GET" }), cfg)).status).toBe(405);
    expect((await handleWebhook(webhookReq("", {}), cfg)).status).toBe(400);
    expect((await handleWebhook(webhookReq("push", null, { raw: "{" }), cfg)).status).toBe(400);
    expect((await handleWebhook(webhookReq("push", [1, 2]), cfg)).status).toBe(400);

    const brokenDb = {
      exec() { throw new Error("disk full"); },
      iterate() { throw new Error("disk full"); },
      transaction<T>(fn: () => T): T { return fn(); },
    };
    const errRes = await handleWebhook(
      webhookReq("pull_request", { repository: { full_name: REPO }, pull_request: { number: 1 } }),
      { ...cfg, db: brokenDb },
    );
    expect(errRes.status).toBe(500);
  });

  test("valid pull_request, check_run, check_suite, and status deliveries write nothing and never call step: they name the ticket to read", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);

    const dueCalls: number[][] = [];
    const cfg = {
      secret: SECRET,
      repoFullName: REPO,
      db: w.db,
      clock: w.clock,
      onTicketDue: (ids: readonly number[]) => dueCalls.push([...ids]),
    };

    const cases: [string, unknown][] = [
      ["pull_request", { repository: { full_name: REPO }, action: "synchronize", pull_request: { number: w.ticket(t).pr_number, state: "closed", merged: true, head: { sha: "f".repeat(40) } } }],
      ["pull_request_review", { repository: { full_name: REPO }, pull_request: { number: w.ticket(t).pr_number } }],
      ["check_run", { repository: { full_name: REPO }, check_run: { conclusion: "success", head_sha: w.ticket(t).head_sha, pull_requests: [] } }],
      ["check_suite", { repository: { full_name: REPO }, check_suite: { conclusion: "failure", head_sha: "e".repeat(40), pull_requests: [{ number: w.ticket(t).pr_number }] } }],
      ["status", { repository: { full_name: REPO }, state: "success", sha: w.ticket(t).head_sha }],
    ];

    for (const [event, payload] of cases) {
      w.clock.advance(5_000);
      const before = { ...w.ticket(t) };
      const eventsBefore = w.events().length;
      const res = await handleWebhook(webhookReq(event, payload), cfg);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, matched: 1 });

      expect(w.ticket(t)).toEqual(before);
      expect(w.events()).toHaveLength(eventsBefore);
    }
    expect(dueCalls).toEqual(cases.map(() => [t]));
  });

  test("push to default branch triggers onMainPush and issues triggers onIssues", async () => {
    const w = await new World().start();
    let mainPushes = 0;
    let issues = 0;
    const cfg = {
      secret: SECRET,
      repoFullName: REPO,
      db: w.db,
      clock: w.clock,
      onMainPush: () => mainPushes++,
      onIssues: () => issues++,
    };

    expect((await handleWebhook(webhookReq("push", { repository: { full_name: REPO }, ref: "refs/heads/other" }), cfg)).status).toBe(200);
    expect(mainPushes).toBe(0);

    expect((await handleWebhook(webhookReq("push", { repository: { full_name: REPO }, ref: "refs/heads/main" }), cfg)).status).toBe(200);
    expect(mainPushes).toBe(1);

    expect((await handleWebhook(webhookReq("issues", { repository: { full_name: REPO }, action: "closed", issue: { number: 9 } }), cfg)).status).toBe(200);
    expect(issues).toBe(1);
  });

  test("alerts.repo issues deliveries reach onIssues, non-issues from alerts.repo or missing repository are ignored (202), and content-length pre-check rejects before reading body (#115)", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const prNum = w.ticket(t).pr_number!;

    let issues = 0;
    let mainPushes = 0;
    let ticketDues = 0;
    const ALERTS_REPO = "owner/agent-board-2";
    const cfg = {
      secret: SECRET,
      repoFullName: REPO,
      alertsRepoFullName: ALERTS_REPO,
      db: w.db,
      clock: w.clock,
      onTicketDue: () => ticketDues++,
      onMainPush: () => mainPushes++,
      onIssues: () => issues++,
    };

    // Signed `issues` delivery for alerts.repo reaches onIssues without touching tickets.
    const rAlerts = await handleWebhook(webhookReq("issues", { repository: { full_name: ALERTS_REPO }, action: "closed", issue: { number: 12 } }), cfg);
    expect(rAlerts.status).toBe(200);
    expect(issues).toBe(1);
    expect(ticketDues).toBe(0);

    // Non-`issues` delivery from alerts.repo is ignored (202) and does not touch tickets or main push.
    const rAlertsPr = await handleWebhook(webhookReq("pull_request", { repository: { full_name: ALERTS_REPO }, pull_request: { number: prNum } }), cfg);
    expect(rAlertsPr.status).toBe(202);
    const rAlertsPush = await handleWebhook(webhookReq("push", { repository: { full_name: ALERTS_REPO }, ref: "refs/heads/main" }), cfg);
    expect(rAlertsPush.status).toBe(202);
    expect(mainPushes).toBe(0);
    expect(ticketDues).toBe(0);

    // Delivery from an unrelated repository is ignored (202).
    expect((await handleWebhook(webhookReq("issues", { repository: { full_name: "other/repo" }, action: "closed" }), cfg)).status).toBe(202);
    expect(issues).toBe(1);

    // Delivery missing `repository` is ignored (202) and changes nothing.
    expect((await handleWebhook(webhookReq("issues", { action: "closed" }), cfg)).status).toBe(202);
    expect((await handleWebhook(webhookReq("pull_request", { pull_request: { number: prNum } }), cfg)).status).toBe(202);
    expect(issues).toBe(1);
    expect(ticketDues).toBe(0);

    // Content-Length pre-check returns 413 even when the actual body (68 B) is under maxBodyBytes (128 B).
    const smallBody = JSON.stringify({ repository: { full_name: ALERTS_REPO }, action: "closed" });
    const req = new Request("http://factory/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "129",
        "x-github-event": "issues",
        "x-hub-signature-256": signWebhook(smallBody, SECRET),
      },
      body: smallBody,
    });
    expect((await handleWebhook(req, { ...cfg, maxBodyBytes: 128 })).status).toBe(413);
  });
});
