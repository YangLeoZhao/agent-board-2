// A server on 127.0.0.1 whose answer never ends: `never` sends nothing, `half`
// sends its headers, `content-length: 999` and one `{`, then nothing more. While
// the test runs, garbage is collected every 200 ms: on Node 22 a fetch with
// `redirect: "error"` loses its time limit's signal to the collector (T374), and
// without the collector the fault does not show in a short test.

import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { onTestFinished } from "vitest";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

// Its URL; the server and the collecting end with the test.
export async function stalling(how: "never" | "half"): Promise<string> {
  const sockets = new Set<Socket>();
  const http = createServer((_req, res) => {
    if (how === "half") {
      res.writeHead(200, { "content-type": "application/json", "content-length": "999" });
      res.write("{");
    }
  });
  http.on("connection", (s) => (sockets.add(s), s.on("close", () => sockets.delete(s))));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  const collecting = setInterval(gc, 200);
  onTestFinished(() => {
    clearInterval(collecting);
    for (const s of sockets) s.destroy();
    http.close();
  });
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}
