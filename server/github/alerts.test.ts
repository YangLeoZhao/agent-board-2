import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import type { FaultRow } from "../../core/types.ts";
import { AppAuth } from "./auth.ts";
import { GitHubAlerts, alertTitle, formatFaultBody } from "./alerts.ts";
import { World } from "../test/world.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

interface MockIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  comments: string[];
  pull_request?: object;
}

class MockIssuesServer {
  server!: Server;
  url = "";
  issues: MockIssue[] = [];
  nextNumber = 10;
  paginateOpenIssues = false;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const addr = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const url = req.url ?? "";
    const send = (status: number, data: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(data));
    };

    if (req.method === "POST" && /\/app\/installations\/\d+\/access_tokens/.test(url)) {
      return send(201, { token: "ghs_reviewer_token", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (req.method === "GET" && url.startsWith("/repos/owner/alerts/issues?")) {
      const open = this.issues.filter((i) => i.state === "open");
      if (this.paginateOpenIssues && open.length >= 2) {
        if (!url.includes("page=2")) {
          return send(200, [open[0]], { link: `<${this.url}/repos/owner/alerts/issues?state=open&page=2>; rel="next"` });
        }
        return send(200, open.slice(1));
      }
      return send(200, open);
    }
    if (req.method === "POST" && url === "/repos/owner/alerts/issues") {
      const b = body as { title: string; body: string };
      const issue: MockIssue = { number: this.nextNumber++, title: b.title, body: b.body, state: "open", comments: [] };
      this.issues.push(issue);
      return send(201, { number: issue.number, title: issue.title, state: issue.state });
    }
    const commentMatch = /^\/repos\/owner\/alerts\/issues\/(\d+)\/comments$/.exec(url);
    if (req.method === "POST" && commentMatch) {
      const num = Number(commentMatch[1]);
      const issue = this.issues.find((i) => i.number === num);
      if (!issue) return send(404, { message: "not found" });
      issue.comments.push((body as { body: string }).body);
      return send(201, { id: issue.comments.length });
    }
    const issueMatch = /^\/repos\/owner\/alerts\/issues\/(\d+)$/.exec(url);
    if (issueMatch) {
      const num = Number(issueMatch[1]);
      const issue = this.issues.find((i) => i.number === num);
      if (!issue) return send(404, { message: "not found" });
      if (req.method === "GET") return send(200, { number: issue.number, title: issue.title, state: issue.state });
      if (req.method === "PATCH") {
        issue.state = (body as { state: "open" | "closed" }).state;
        return send(200, { number: issue.number, title: issue.title, state: issue.state });
      }
    }
    return send(404, { message: `unhandled ${req.method} ${url}` });
  }
}

const servers: MockIssuesServer[] = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
});

async function makeAlerts() {
  const mock = new MockIssuesServer();
  await mock.start();
  servers.push(mock);
  const auth = new AppAuth(
    { appId: "2", installationId: "20", privateKeyPem: PEM },
    { api: mock.url, clock: { now: () => 1_700_000_000_000 } },
  );
  const alerts = new GitHubAlerts({ auth, repo: "owner/alerts", mention: "YangLeoZhao" });
  return { alerts, mock };
}

function sampleFault(overrides: Partial<FaultRow> = {}): FaultRow {
  return {
    id: 1,
    class: "parked",
    subject: "T1",
    detail: { ticket: 1, reason: "budget-work" },
    raised_seq: 5,
    acked_seq: null,
    resolved_seq: null,
    notified_at: null,
    notify_count: 0,
    issue_number: null,
    ...overrides,
  };
}

describe("GitHubAlerts (issue #24)", () => {
  test("two notify calls with issue_number=null open ONE issue and comment on the second (including across pagination)", async () => {
    const { alerts, mock } = await makeAlerts();
    mock.issues.push({ number: 1, title: "unrelated", body: "", state: "open", comments: [] });
    mock.paginateOpenIssues = true;

    const f = sampleFault();
    const first = await alerts.notify(f);
    expect(first.issue_number).toBe(10);
    expect(mock.issues.filter((i) => i.title === alertTitle(f))).toHaveLength(1);
    expect(mock.issues[1]!.body).toContain("@YangLeoZhao");
    expect(mock.issues[1]!.body).toContain("budget-work");

    // Simulate restart before issue_number was persisted: second notify still has issue_number=null.
    const second = await alerts.notify(f);
    expect(second.issue_number).toBe(10);
    expect(mock.issues.filter((i) => i.title === alertTitle(f))).toHaveLength(1);
    expect(mock.issues[1]!.comments).toHaveLength(1);
    expect(mock.issues[1]!.comments[0]).toContain("@YangLeoZhao");
  });

  test("only model-account faults include quoted note text; other faults exclude untrusted free text", () => {
    const parkedBody = formatFaultBody(
      sampleFault({ detail: { ticket: 1, reason: "budget-work", note: "SECRET MODEL OUTPUT" } }),
      "@YangLeoZhao",
    );
    expect(parkedBody).not.toContain("SECRET MODEL OUTPUT");

    const acctBody = formatFaultBody(
      sampleFault({
        class: "model-account",
        subject: "R1",
        detail: { runner: 1, note: "Rate limit hit\nResets 19:00 UTC" },
      }),
      "@YangLeoZhao",
    );
    expect(acctBody).toContain("Model account note (quoted):");
    expect(acctBody).toContain("> Rate limit hit\n> Resets 19:00 UTC");
  });

  test("repeat comments, resolve comments + closes, and isClosed reads only open/closed state", async () => {
    const { alerts, mock } = await makeAlerts();
    const f = sampleFault();
    const { issue_number } = await alerts.notify(f);
    expect(await alerts.isClosed(issue_number)).toBe(false);

    // Repeat alert comments on existing issue.
    await alerts.notify({ ...f, issue_number, notify_count: 1 });
    const issue = mock.issues.find((i) => i.number === issue_number)!;
    expect(issue.comments).toHaveLength(1);
    expect(issue.state).toBe("open");

    // Resolve comments and closes the issue.
    await alerts.notify({ ...f, issue_number, resolved_seq: 9 });
    expect(issue.comments).toHaveLength(2);
    expect(issue.comments[1]).toContain("Resolved at event `#9`");
    expect(issue.state).toBe("closed");
    expect(await alerts.isClosed(issue_number)).toBe(true);
  });

  test("end-to-end: parking opens one alert, repeats at 15 min, stops on GitHub issue close within 60s, and resolution closes its own issue", async () => {
    const MIN = 60_000;
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    await w.push(t);

    // Halt the factory (baseline) to raise a fault, then repeat, ack via GitHub issue close, and resume.
    await w.send("Halted", { reason: "baseline", note: null });
    await w.alarm();
    const f = Object.values(w.state.faults)[0]!;
    expect(f.class).toBe("halted");
    expect(f.issue_number).toBe(100);
    expect(w.alerts.sent.filter((s) => s.fault.id === f.id)).toHaveLength(1);

    // 15 minutes later: repeat alert fires.
    w.clock.advance(15 * MIN);
    await w.alarm();
    expect(w.alerts.sent.filter((s) => s.fault.id === f.id)).toHaveLength(2);

    // Owner closes the GitHub alert issue. Within 60s sweep, FaultAcked is recorded and repeats stop.
    w.alerts.issues.get("ALERT: halted factory")!.open = false;
    w.clock.advance(60_000);
    await w.alarm();
    expect(w.state.faults[f.id]!.acked_seq).not.toBeNull();

    // 60 minutes later: no more repeat alerts because it was acknowledged.
    w.clock.advance(60 * MIN);
    await w.alarm();
    expect(w.alerts.sent.filter((s) => s.fault.id === f.id)).toHaveLength(2);

    // Now resume: condition ends and resolution closes the issue.
    await w.send("Resumed", {});
    await w.alarm();
    expect(w.state.faults[f.id]!.resolved_seq).not.toBeNull();
    expect(w.alerts.issues.get("ALERT: halted factory")!.open).toBe(false);
  });

  test("checkAlertsNow records FaultAcked immediately without waiting for the 60s sweep", async () => {
    const w = await new World().start();
    await w.send("Halted", { reason: "baseline", note: null });
    await w.alarm();
    const f = Object.values(w.state.faults)[0]!;
    w.alerts.issues.get("ALERT: halted factory")!.open = false;

    w.factory.checkAlertsNow();
    await w.factory.settled();
    expect(w.state.faults[f.id]!.acked_seq).not.toBeNull();
  });
});
