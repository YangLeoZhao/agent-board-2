// HttpServer's reading of the server's status codes: 200 is an answer, 204 is
// "no work" for a lease, and anything else is no answer, whatever its body.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, onTestFinished, test } from "vitest";
import { HttpServer } from "./server.ts";

async function serving(status: number, body?: object): Promise<HttpServer> {
  const server = createServer((_, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  onTestFinished(() => void server.close());
  return new HttpServer(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "c");
}

test("a 204 to a lease request is no work", async () => {
  expect(await (await serving(204)).lease({ limited: false })).toBeNull();
});

test("a 500 is no answer, even with a body that reads as one", async () => {
  const s = await serving(500, { accepted: true, live: true, github: null });
  await expect(s.report({ job: 1, token: 1, result: { pushed: null, pr_number: null, failed_step: "model", note: null, usage: null } }))
    .rejects.toThrow(/server report: 500/);
  await expect(s.heartbeat({ job: 1, token: 1 })).rejects.toThrow(/server heartbeat: 500/);
});
