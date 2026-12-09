// The runner's side of the protocol of server/runner-api.ts. The server never calls a
// runner. A thrown error is "no answer": the caller asks again.

import type {
  Config, HeartbeatReply, HeartbeatRequest, LeaseGrant, LeaseRequest, ReportReply, ReportRequest,
} from "../core/types.ts";
import { parseHeartbeatReply, parseLeaseGrant, parseReportReply } from "./replies.ts";

export interface Server {
  lease(req: LeaseRequest): Promise<LeaseGrant | null>; // null: no work (204)
  heartbeat(req: HeartbeatRequest): Promise<HeartbeatReply>;
  report(req: ReportRequest): Promise<ReportReply>;
}

export class HttpServer implements Server {
  private readonly url: string;
  private readonly credential: string;
  private readonly config: Config; // a grant is checked against it

  constructor(url: string, credential: string, config: Config) {
    this.url = url;
    this.credential = credential;
    this.config = config;
  }

  async lease(req: LeaseRequest): Promise<LeaseGrant | null> {
    const res = await this.post("lease", req, 40_000); // the server waits up to 25 s
    return res.status === 204 ? null : parseLeaseGrant(await res.json(), this.config);
  }

  async heartbeat(req: HeartbeatRequest): Promise<HeartbeatReply> {
    return parseHeartbeatReply(await (await this.post("heartbeat", req, 20_000)).json());
  }

  async report(req: ReportRequest): Promise<ReportReply> {
    return parseReportReply(await (await this.post("report", req, 30_000)).json());
  }

  private async post(path: string, body: object, timeoutMs: number): Promise<Response> {
    const res = await fetch(`${this.url}/runner/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.credential}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200 && res.status !== 204) throw new Error(`server ${path}: ${res.status}`);
    return res;
  }
}
