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

// A server that never answers would otherwise hold the runner. The server
// holds a lease request up to 25 s.
type Timeouts = Readonly<Record<"lease" | "heartbeat" | "report", number>>;
export const SERVER_TIMEOUTS_MS: Timeouts = { lease: 40_000, heartbeat: 20_000, report: 30_000 };

export class HttpServer implements Server {
  private readonly url: string;
  private readonly credential: string;
  private readonly config: Config; // a grant is checked against it

  private readonly timeoutsMs: Timeouts;

  constructor(url: string, credential: string, config: Config, timeoutsMs = SERVER_TIMEOUTS_MS) {
    this.url = url;
    this.credential = credential;
    this.config = config;
    this.timeoutsMs = timeoutsMs;
  }

  async lease(req: LeaseRequest): Promise<LeaseGrant | null> {
    const res = await this.post("lease", req, this.timeoutsMs.lease);
    return res.status === 204 ? null : parseLeaseGrant(await res.json(), this.config);
  }

  async heartbeat(req: HeartbeatRequest): Promise<HeartbeatReply> {
    return parseHeartbeatReply(await (await this.post("heartbeat", req, this.timeoutsMs.heartbeat)).json());
  }

  async report(req: ReportRequest): Promise<ReportReply> {
    return parseReportReply(await (await this.post("report", req, this.timeoutsMs.report)).json());
  }

  private async post(path: string, body: object, timeoutMs: number): Promise<Response> {
    const res = await fetch(`${this.url}/runner/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.credential}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200 && res.status !== 204) {
      let detail = "";
      if (res.status === 409) {
        try {
          const b = (await res.json()) as { error?: unknown; runner_config_hash?: unknown; server_config_hash?: unknown };
          if (typeof b.runner_config_hash === "string" && typeof b.server_config_hash === "string") {
            detail = ` (${typeof b.error === "string" ? b.error : "conflict"}: runner=${b.runner_config_hash} server=${b.server_config_hash})`;
          }
        } catch {
          // Non-JSON 409 body: fall back to status code only.
        }
      }
      throw new Error(`server ${path}: ${res.status}${detail}`);
    }
    return res;
  }
}
