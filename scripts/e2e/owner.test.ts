// A scenario's wait ends at once, with the park reason, when its ticket can move only if the owner acts (#207).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { Owner } from "./owner.ts";

const parked = { id: 17, phase: "parked", park_reason: "budget-env", waiting: { on: "owner:approve", detail: "budget-env" } };
const inCi = { id: 18, phase: "ci", park_reason: null, waiting: { on: "github:ci", detail: null } };
const server = createServer((req, res) => {
  const t = req.url === "/tickets/17" ? parked : inCi;
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ticket: t, events: [] }));
});
let o: Owner;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  o = new Owner(() => `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t");
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

test("waiting for a phase a parked ticket cannot reach ends at once, naming the park reason", async () => {
  const start = Date.now();
  await expect(o.phase(17, "merged", 3 * 60 * 60 * 1000)).rejects.toThrow(
    "T17: not merged, and only the owner can move it: phase parked (parked: budget-env), waiting on owner:approve budget-env",
  );
  expect(Date.now() - start).toBeLessThan(5_000);
});

test("the owner about to act waits; a ticket the factory is moving waits its patience out", async () => {
  await expect(o.phase(17, "merged", 600, true)).rejects.toThrow(/^T17: not merged after 600 ms/);
  await expect(o.phase(18, "merged", 600)).rejects.toThrow(/^T18: not merged after 600 ms: phase ci, waiting on github:ci/);
});
