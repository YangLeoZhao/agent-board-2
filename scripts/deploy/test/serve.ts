// The stand-in for the platform (server/test/platform.ts) behind a local address, for a script run as the owner runs
// it: each request goes to the platform's Worker. `dead`: the Worker answers nothing but a 500. (The platform's
// `down` is its history out of reach, not the Worker.)
import { createServer, type IncomingMessage } from "node:http";
import type { Platform } from "../../../server/test/platform.ts";

export interface Served {
  readonly url: string;
  dead: boolean;
  close(): Promise<void>;
}

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

export async function serve(platform: Platform): Promise<Served> {
  const served = { dead: false } as { dead: boolean; url: string; close(): Promise<void> };
  const server = createServer(async (req, res) => {
    try {
      const body = await bodyOf(req);
      if (served.dead) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("internal error");
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const answer = await platform.fetch(new Request(`http://factory${req.url ?? "/"}`, {
        method: req.method ?? "GET", headers, ...(req.method === "GET" || req.method === "HEAD" ? {} : { body }),
      }));
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  served.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  served.close = () => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return served;
}
