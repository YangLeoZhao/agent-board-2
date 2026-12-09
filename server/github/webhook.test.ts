import { describe, expect, test } from "vitest";
import { World } from "../test/world.ts";
import { handleWebhook, signWebhook } from "./webhook.ts";

const SECRET = "test-webhook-secret-123";

function webhookReq(event: string, body: unknown, opts?: { secret?: string; sig?: string | null; method?: string; raw?: string }): Request {
  const text = opts?.raw ?? JSON.stringify(body);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (event !== "") headers["x-github-event"] = event;
  const sig = opts?.sig !== undefined ? opts.sig : signWebhook(text, opts?.secret ?? SECRET);
  if (sig !== null) headers["x-hub-signature-256"] = sig;
  const method = opts?.method ?? "POST";
  const init: RequestInit = { method, headers };
  if (method !== "GET") init.body = text;
  return new Request("http://factory/github/webhook", init);
}

describe("GitHub webhook intake", () => {
  test("rejects bad, missing, or malformed signatures with 401 and mutates nothing", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);
    const before = { ...w.ticket(t) };
    const eventsBefore = w.events().length;

    const cfg = { secret: SECRET, db: w.db, clock: w.clock };
    const prPayload = { pull_request: { number: before.pr_number, head: { sha: before.head_sha } } };

    expect((await handleWebhook(webhookReq("pull_request", prPayload, { secret: "wrong" }), cfg)).status).toBe(401);
    expect((await handleWebhook(webhookReq("pull_request", prPayload, { sig: null }), cfg)).status).toBe(401);
    expect((await handleWebhook(webhookReq("pull_request", prPayload, { sig: "sha256=nothex" }), cfg)).status).toBe(401);
    expect((await handleWebhook(webhookReq("pull_request", prPayload, { sig: "md5=" + "0".repeat(64) }), cfg)).status).toBe(401);

    expect(w.ticket(t)).toEqual(before);
    expect(w.events()).toHaveLength(eventsBefore);
  });

  test("rejects non-POST with 405 and malformed payloads with 400", async () => {
    const w = await new World().start();
    const cfg = { secret: SECRET, db: w.db, clock: w.clock };
    expect((await handleWebhook(webhookReq("push", {}, { method: "GET" }), cfg)).status).toBe(405);
    expect((await handleWebhook(webhookReq("", {}), cfg)).status).toBe(400);
    expect((await handleWebhook(webhookReq("push", null, { raw: "{" }), cfg)).status).toBe(400);
    expect((await handleWebhook(webhookReq("push", [1, 2]), cfg)).status).toBe(400);
  });

  test("valid pull_request, check_run, check_suite, and status deliveries change ONLY observe_due and never call step", async () => {
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);

    const dueCalls: number[][] = [];
    const cfg = {
      secret: SECRET,
      db: w.db,
      clock: w.clock,
      onTicketDue: (ids: readonly number[]) => dueCalls.push([...ids]),
    };

    const cases: [string, unknown][] = [
      ["pull_request", { action: "synchronize", pull_request: { number: w.ticket(t).pr_number, state: "closed", merged: true, head: { sha: "f".repeat(40) } } }],
      ["pull_request_review", { pull_request: { number: w.ticket(t).pr_number } }],
      ["check_run", { check_run: { conclusion: "success", head_sha: w.ticket(t).head_sha, pull_requests: [] } }],
      ["check_suite", { check_suite: { conclusion: "failure", head_sha: "e".repeat(40), pull_requests: [{ number: w.ticket(t).pr_number }] } }],
      ["status", { state: "success", sha: w.ticket(t).head_sha }],
    ];

    for (const [event, payload] of cases) {
      w.clock.advance(5_000);
      const before = { ...w.ticket(t) };
      const eventsBefore = w.events().length;
      const res = await handleWebhook(webhookReq(event, payload), cfg);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, matched: 1 });

      const after = w.ticket(t);
      expect(after.observe_due).toBe(w.clock.now());
      // Every column other than observe_due is untouched; zero events emitted.
      expect({ ...after, observe_due: before.observe_due }).toEqual(before);
      expect(w.events()).toHaveLength(eventsBefore);
    }
    expect(dueCalls).toHaveLength(cases.length);
  });

  test("push to default branch triggers onMainPush and issues triggers onIssues", async () => {
    const w = await new World().start();
    let mainPushes = 0;
    let issues = 0;
    const cfg = {
      secret: SECRET,
      db: w.db,
      clock: w.clock,
      onMainPush: () => mainPushes++,
      onIssues: () => issues++,
    };

    expect((await handleWebhook(webhookReq("push", { ref: "refs/heads/other" }), cfg)).status).toBe(200);
    expect(mainPushes).toBe(0);

    expect((await handleWebhook(webhookReq("push", { ref: "refs/heads/main" }), cfg)).status).toBe(200);
    expect(mainPushes).toBe(1);

    expect((await handleWebhook(webhookReq("issues", { action: "closed", issue: { number: 9 } }), cfg)).status).toBe(200);
    expect(issues).toBe(1);
  });
});
