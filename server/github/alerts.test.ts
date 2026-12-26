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
  user?: { login: string; type: string };
  comments: string[];
  pull_request?: object;
}

class MockIssuesServer {
  server!: Server;
  url = "";
  issues: MockIssue[] = [];
  nextNumber = 10;
  paginateOpenIssues = false;
  goneIssues = new Set<number>(); // answer 410 Gone for these issue numbers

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
      const issue: MockIssue = {
        number: this.nextNumber++,
        title: b.title,
        body: b.body,
        state: "open",
        user: { login: "agent-board-reviewer[bot]", type: "Bot" },
        comments: [],
      };
      this.issues.push(issue);
      return send(201, { number: issue.number, title: issue.title, state: issue.state, user: issue.user });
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
      if (this.goneIssues.has(num)) return send(410, { message: "gone" });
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

async function makeAlerts(botLogin = "agent-board-reviewer[bot]") {
  const mock = new MockIssuesServer();
  await mock.start();
  servers.push(mock);
  const auth = new AppAuth(
    { appId: "2", installationId: "20", privateKeyPem: PEM },
    { api: mock.url, clock: { now: () => 1_700_000_000_000 } },
  );
  const alerts = new GitHubAlerts({
    auth,
    repo: "owner/alerts",
    mention: "YangLeoZhao",
    botLogin,
  });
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

  test("a config-mismatch alert shows every field its fault carries, and still no unlisted one (#216)", () => {
    const detail = {
      runner: 1, job: 2, reason: "protocol-mismatch", runner_protocol: 1, server_protocol: 2, runner_version: "a".repeat(40), server_commit: "b".repeat(40),
      runner_config_hash: "c".repeat(64), server_config_hash: "d".repeat(64), job_config_hash: "e".repeat(64),
    };
    const body = formatFaultBody(sampleFault({ class: "config-mismatch", subject: "R1", detail: { ...detail, unlisted: "UNLISTED" } }), "");
    for (const [k, v] of Object.entries(detail)) expect(body).toContain(`- ${k}: \`${v}\``);
    expect(body).not.toContain("UNLISTED");
  });

  test("a no-review alert names the seat, the oldest job's ticket and how many wait, and what the owner can do (T206)", () => {
    const f = sampleFault({ class: "no-review", subject: "review:instinct", detail: { seat: "instinct", job: 12, ticket: 7, waiting: 3 } });
    const body = formatFaultBody(f, "");
    expect(alertTitle(f)).toBe("ALERT: no-review review:instinct");
    for (const line of ["- subject: `review:instinct`", "- ticket: `7`", "- job: `12`", "- waiting: `3`"]) expect(body).toContain(line);
    expect(body).toContain("the seat instinct has not answered for 20 minutes. When this alarm was raised, 3 reviews waited, the oldest job J12 for T7. Nothing parks");
    expect(body).toContain("stop requiring the seat instinct, which lets the waiting tickets go on at once");
  });

  test("only model-account faults include fenced code-block note; mentions, links, HTML, and backticks stay inert (M1)", () => {
    const parkedBody = formatFaultBody(
      sampleFault({ detail: { ticket: 1, reason: "budget-work", note: "SECRET MODEL OUTPUT" } }),
      "@YangLeoZhao",
    );
    expect(parkedBody).not.toContain("SECRET MODEL OUTPUT");

    const hostile = "@octocat see #1 and owner/repo#2 [x](https://evil.example) <img src=x> ```\nbreakout";
    const acctBody = formatFaultBody(
      sampleFault({
        class: "model-account",
        subject: "R1",
        detail: { runner: 1, note: hostile },
      }),
      "@YangLeoZhao",
    );
    expect(acctBody).toContain("Model account note (quoted):");
    // Note with triple backticks must be enclosed in a 4-backtick fence so markup stays inert.
    expect(acctBody).toContain(`\`\`\`\`text\n${hostile}\n\`\`\`\``);
  });

  test("ignores matching-title issues opened by non-bot/stranger or other Bot accounts (M2)", async () => {
    const { alerts, mock } = await makeAlerts("agent-board-reviewer[bot]");
    mock.issues.push(
      {
        number: 50,
        title: "ALERT: parked T1",
        body: "spoof",
        state: "open",
        user: { login: "stranger", type: "User" },
        comments: [],
      },
      {
        number: 51,
        title: "ALERT: parked T1",
        body: "other bot",
        state: "open",
        user: { login: "dependabot[bot]", type: "Bot" },
        comments: [],
      },
    );

    const f = sampleFault();
    const res = await alerts.notify(f);
    expect(res.issue_number).toBe(10);
    expect(mock.issues.find((i) => i.number === 50)!.comments).toHaveLength(0);
    expect(mock.issues.find((i) => i.number === 51)!.comments).toHaveLength(0);
  });

  test("repeat comments, resolve comments + closes, resolved-without-issue and double-resolve are no-ops, and 404 isClosed returns true (S2, S9)", async () => {
    const { alerts, mock } = await makeAlerts();
    const f = sampleFault();
    const { issue_number } = await alerts.notify(f);
    expect(issue_number).not.toBeNull();
    expect(await alerts.isClosed(issue_number!)).toBe(false);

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
    expect(await alerts.isClosed(issue_number!)).toBe(true);

    // Second resolve on an already-closed issue is a no-op (no duplicate comment).
    await alerts.notify({ ...f, issue_number, resolved_seq: 9 });
    expect(issue.comments).toHaveLength(2);

    // Resolving a fault that never opened an issue is a no-op (opens nothing, pings no one).
    const countBefore = mock.issues.length;
    const noop = await alerts.notify(sampleFault({ id: 2, subject: "T2", resolved_seq: 11, issue_number: null }));
    expect(noop).toEqual({ issue_number: null });
    expect(mock.issues).toHaveLength(countBefore);

    // Deleted/missing alert issue (404) is treated as closed so the sweep stops retrying.
    expect(await alerts.isClosed(9999)).toBe(true);
  });

  test("isClosed returns true when GitHub answers 410 for the issue", async () => {
    const { alerts, mock } = await makeAlerts();
    const { issue_number } = await alerts.notify(sampleFault());
    expect(await alerts.isClosed(issue_number!)).toBe(false);
    mock.goneIssues.add(issue_number!);
    expect(await alerts.isClosed(issue_number!)).toBe(true);
  });

  test("end-to-end: parking opens one alert, repeats at 15 min, stops on GitHub issue close within 60s, and unacked resolution closes its own issue (S7)", async () => {
    const MIN = 60_000;
    const w = await new World().start();
    const t = await w.create();
    await w.approve(t);
    await w.lease(t);
    // Exhaust the work budget (a model failure is BuildFail) so the ticket genuinely parks and raises a `parked` fault.
    const builds = w.factory.x.env.config.budgets.max_work + 1;
    for (let i = 0; i < builds; i++) {
      const j = Object.values(w.state.jobs).find((x) => x.state === "leased")!;
      await w.send(
        "JobReported",
        {
          job: j.id,
          token: j.token!,
          runner: j.runner_id!,
          result: { pushed: null, pr_number: null, failed_step: "model", note: "nope", usage: null, leak: false },
          observation: null,
          diff: null,
        },
        `runner:${j.runner_id}`,
      );
      if (w.state.tickets[t]!.phase !== "parked") await w.lease(t);
    }
    expect(w.state.tickets[t]!.phase).toBe("parked");
    await w.alarm();

    const parkedFault = Object.values(w.state.faults).find((x) => x.class === "parked")!;
    expect(parkedFault.issue_number).not.toBeNull();
    expect(w.alerts.sent.filter((s) => s.fault.id === parkedFault.id)).toHaveLength(1);

    // 15 minutes later: repeat alert fires.
    w.clock.advance(15 * MIN);
    await w.alarm();
    expect(w.alerts.sent.filter((s) => s.fault.id === parkedFault.id)).toHaveLength(2);

    // Owner closes the GitHub alert issue. Within 60s sweep, FaultAcked is recorded and repeats stop.
    w.alerts.issues.get(`ALERT: parked T${t}`)!.open = false;
    w.clock.advance(60_000);
    await w.alarm();
    expect(w.state.faults[parkedFault.id]!.acked_seq).not.toBeNull();

    // 60 minutes later: no more repeat alerts because it was acknowledged.
    w.clock.advance(60 * MIN);
    await w.alarm();
    expect(w.alerts.sent.filter((s) => s.fault.id === parkedFault.id)).toHaveLength(2);

    // Separate unacknowledged fault: when its condition ends, the DO sends the resolution Notify
    // and closes the still-open alert issue itself.
    await w.send("Halted", { reason: "baseline", note: null });
    await w.alarm();
    const haltedFault = Object.values(w.state.faults).find((x) => x.class === "halted")!;
    expect(w.alerts.issues.get("ALERT: halted factory")!.open).toBe(true);
    await w.send("Resumed", {});
    await w.alarm();
    expect(w.state.faults[haltedFault.id]!.resolved_seq).not.toBeNull();
    expect(w.alerts.issues.get("ALERT: halted factory")!.open).toBe(false);
    expect(w.alerts.sent.some((s) => s.fault.id === haltedFault.id && s.fault.resolved_seq !== null)).toBe(true);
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

  test("rejects blank or undefined botLogin with a named error, and formats export-failed error detail (#145)", async () => {
    const auth = new AppAuth(
      { appId: "2", installationId: "20", privateKeyPem: PEM },
      { api: "http://127.0.0.1:1", clock: { now: () => 1_700_000_000_000 } },
    );
    for (const bad of ["", "   ", undefined as unknown as string]) {
      expect(
        () => new GitHubAlerts({ auth, repo: "owner/alerts", mention: "@YangLeoZhao", botLogin: bad }),
      ).toThrow("GitHubAlertsConfig.botLogin must be non-empty");
    }
    const body = formatFaultBody(
      sampleFault({ class: "export-failed", subject: "factory", detail: { error: "r2 timeout" } }),
      "@YangLeoZhao",
    );
    expect(body).toContain("- class: `export-failed`");
    expect(body).toContain("- error: `r2 timeout`");
  });
});

test("openAlerts (an import's read, server/import.ts): only the open ALERT issues this App opened", async () => {
  const { alerts, mock } = await makeAlerts("agent-board-reviewer[bot]");
  const bot = { login: "agent-board-reviewer[bot]", type: "Bot" };
  mock.issues.push(
    { number: 20, title: "ALERT: stuck T3", body: "", state: "open", user: bot, comments: [] },
    { number: 21, title: "ALERT: stuck T4", body: "", state: "closed", user: bot, comments: [] },
    { number: 22, title: "ALERT: stuck T5", body: "", state: "open", user: { login: "stranger", type: "User" }, comments: [] },
    { number: 23, title: "a note", body: "", state: "open", user: bot, comments: [] },
    { number: 24, title: "ALERT: factory down", body: "", state: "open", user: bot, comments: [] }, // the watchdog's: no fault adopts it
  );
  expect(await alerts.openAlerts()).toEqual([{ number: 20, title: "ALERT: stuck T3" }]);
});
