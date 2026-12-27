// The runner's side of the protocol of server/runner-api.ts, and of the checkers'
// door (server/door-api.ts). The server never calls a runner. A thrown error is "no answer": the caller asks again.

import type {
  Answers, Config, HeartbeatReply, HeartbeatRequest, LeaseGrant, LeaseRequest, ProposalId, ReportReply, ReportRequest,
} from "../core/types.ts";
import { parseAnswerReply, parseHeartbeatReply, parseLeaseGrant, parseProposals, parseReportReply, type OpenProposal } from "./replies.ts";

export interface Server {
  lease(req: LeaseRequest): Promise<LeaseGrant | null>; // null: no work (204)
  heartbeat(req: HeartbeatRequest): Promise<HeartbeatReply>;
  report(req: ReportRequest): Promise<ReportReply>;
}

// The doctor's proposals, for a runner that may check them (check.ts).
export interface Checker {
  proposals(): Promise<OpenProposal[]>; // the ones this runner may still answer
  answer(id: ProposalId, key: string, answers: Answers): Promise<"pass" | "veto">; // the same key again is the same answer
}

// A server that never answers would otherwise hold the runner. The server
// holds a lease request up to 25 s.
type Timeouts = Readonly<Record<"lease" | "heartbeat" | "report", number>>;
export const SERVER_TIMEOUTS_MS: Timeouts = { lease: 40_000, heartbeat: 20_000, report: 30_000 };

// The server's own words, for a log line: one line of at most REASON_MAX characters, whatever the answer holds.
export const REASON_MAX = 300;
const oneLine = (s: string): string => s.slice(0, REASON_MAX).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");

export class ServerHttpError extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(path: string, status: number, text: string) {
    const reason = oneLine(text);
    super(`server ${path}: ${status}${reason === "" ? "" : ` (${reason})`}`);
    this.name = "ServerHttpError";
    this.status = status;
    this.reason = reason;
  }
}

// Refused for what it says or when it comes: the same request again gets the same answer.
export const isFinal = (e: unknown): e is ServerHttpError =>
  e instanceof ServerHttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;

// A 200's body. The parser's own error would quote it.
async function jsonOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new SyntaxError("the answer is not JSON");
  }
}

export class HttpServer implements Server, Checker {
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
    return res.status === 204 ? null : parseLeaseGrant(await jsonOf(res), this.config);
  }

  async heartbeat(req: HeartbeatRequest): Promise<HeartbeatReply> {
    return parseHeartbeatReply(await jsonOf(await this.post("heartbeat", req, this.timeoutsMs.heartbeat)));
  }

  async report(req: ReportRequest): Promise<ReportReply> {
    return parseReportReply(await jsonOf(await this.post("report", req, this.timeoutsMs.report)));
  }

  async proposals(): Promise<OpenProposal[]> {
    return parseProposals(await jsonOf(await this.call("GET", "checker/proposals", this.timeoutsMs.heartbeat)));
  }

  async answer(id: ProposalId, key: string, answers: Answers): Promise<"pass" | "veto"> {
    const res = await this.call("POST", `checker/proposals/${id}/answer`, this.timeoutsMs.report, answers, { "idempotency-key": key });
    return parseAnswerReply(await jsonOf(res));
  }

  private post(call: string, body: object, timeoutMs: number): Promise<Response> {
    return this.call("POST", `runner/${call}`, timeoutMs, body, {}, call);
  }

  private async call(method: string, path: string, timeoutMs: number, body?: object, headers: Record<string, string> = {}, name = path): Promise<Response> {
    const res = await fetch(`${this.url}/${path}`, {
      method,
      // An answer goes to this server or nowhere: a redirect is a 3xx, refused below. Not "error": on
      // Node 22 an answer that stalls after its headers then outlives the signal and hangs for ever (T374).
      redirect: path.startsWith("checker/") ? "manual" : "follow",
      headers: { authorization: `Bearer ${this.credential}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200 && res.status !== 204) {
      let reason = "";
      try {
        const raw = await res.text();
        try {
          const b = JSON.parse(raw) as {
            error?: unknown;
            runner_config_hash?: unknown;
            server_config_hash?: unknown;
            runner_protocol?: unknown;
            server_protocol?: unknown;
          };
          const conflict = typeof b.error === "string" ? b.error : "conflict";
          if (res.status === 409 && typeof b.runner_config_hash === "string" && typeof b.server_config_hash === "string") {
            reason = `${conflict}: runner=${b.runner_config_hash} server=${b.server_config_hash}`;
          } else if (res.status === 409 && typeof b.server_protocol === "number") {
            reason = `${conflict}: runner=${b.runner_protocol ?? "unknown"} server=${b.server_protocol}`;
          } else if (typeof b.error === "string") {
            reason = b.error;
          }
        } catch {
          // Non-JSON error body: fall back to status code only.
        }
      } catch {
        // Unreadable error body: fall back to status code only.
      }
      throw new ServerHttpError(name, res.status, reason);
    }
    return res;
  }
}
