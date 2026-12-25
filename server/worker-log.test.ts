// What the Worker prints in workerd when a request throws (server/log.ts): one entry, with the
// method, the path and the frames, and never the request's credential or a ticket's text. A
// refusal prints nothing. The clock starts in 2100, so no alarm fires and prints its own.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, test } from "vitest";
import { RUNNER_PROTOCOL } from "../core/types.ts";
import { parseLeaseGrant } from "../runner/replies.ts";
import { OWNER_TOKEN, keyPair, ownerAuth } from "./test/access.ts";
import { ENV } from "./test/world.ts";
import { WORKERD_CONFIG_HASH, startWorker } from "./test/workerd.ts";

const NOW = 4_102_444_800_000;
const CREDENTIAL = "runner-log-test-credential";
const TITLE = "Title-of-the-logged-ticket";
const BODY = "Body-of-the-logged-ticket";
const tmp = mkdtempSync(join(tmpdir(), "worker-log-test-"));
let mf: Miniflare;
let stderr = "";

async function send(method: string, path: string, token: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) };
  const res = await mf.dispatchFetch(`http://factory${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : text };
}
const count = (text: string, part: string) => text.split(part).length - 1;
// The first line of each entry server/log.ts printed; workerd's own lines on the stream are not entries.
const entries = () => stderr.match(/^(?:[A-Z]+ \/\S*|worker|object|secrets|start|alarm|background|export): .*/gm) ?? [];

beforeAll(async () => {
  const { jwk } = await keyPair("k1");
  mf = startWorker({ now: NOW, auth: await ownerAuth(async () => [jwk]), keys: [jwk], tmp, stderr: (t) => void (stderr += t) });
});

afterAll(async () => {
  await mf.dispose();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

test("a request that throws prints one entry, with its path and frames and no credential or ticket text; a refusal prints none", { timeout: 30_000 }, async () => {
  const hash = createHash("sha256").update(CREDENTIAL).digest("hex");
  expect((await send("POST", "/runners", OWNER_TOKEN, { name: "mac-1", token_hash: hash }, "add")).status).toBe(200);
  expect((await send("POST", "/tickets", OWNER_TOKEN, { title: TITLE, body: BODY }, "create")).status).toBe(200);
  const { spec_hash } = (await send("GET", "/tickets/1", OWNER_TOKEN)).body.ticket;
  expect((await send("POST", "/tickets/1/approve", OWNER_TOKEN, { spec_hash }, "approve")).status).toBe(200);
  await mf.dispatchFetch("http://factory/test/submit", {
    method: "POST", body: JSON.stringify({ actor: "github", ticket_id: null, dedup: null, kind: "MainObserved", payload: { main_sha: "a".repeat(40), ci: "pass" } }),
  });
  const lease = await send("POST", "/runner/lease", CREDENTIAL, { limited: false, config_hash: WORKERD_CONFIG_HASH, protocol: RUNNER_PROTOCOL });
  const g = parseLeaseGrant(lease.body, ENV.config);

  // A push comes with a reading of its PR, and the stand-in's observePr rejects.
  const result = { pushed: "c".repeat(40), pr_number: 5, failed_step: null, note: null, usage: null, leak: false };
  expect((await send("POST", "/runner/report", CREDENTIAL, { job: g.job, token: g.token, result })).status).toBe(500);
  await expect.poll(() => entries().length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(entries()).toEqual(["POST /runner/report: Error: not called here"]);
  expect(count(stderr, "not called here")).toBe(1);
  expect(stderr).toMatch(/^ {4}at /m);
  for (const secret of [CREDENTIAL, TITLE, BODY]) expect(stderr).not.toContain(secret);

  // A refusal adds no entry: a stranger (401), no such call (404), an approval of another spec (409).
  // The same report again throws again: its entry comes after any theirs would have, on the one stream.
  expect((await send("POST", "/runner/heartbeat", "a-stranger", { job: g.job, token: g.token })).status).toBe(401);
  expect((await send("POST", "/runner/nothing", CREDENTIAL, {})).status).toBe(404);
  expect((await send("POST", "/tickets/1/approve", OWNER_TOKEN, { spec_hash: "0".repeat(64) }, "approve-other")).status).toBe(409);
  expect((await send("POST", "/runner/report", CREDENTIAL, { job: g.job, token: g.token, result })).status).toBe(500);
  await expect.poll(() => entries().length, { timeout: 10_000 }).toBeGreaterThan(1);
  expect(entries()).toEqual(["POST /runner/report: Error: not called here", "POST /runner/report: Error: not called here"]);
});
