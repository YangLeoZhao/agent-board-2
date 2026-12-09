import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { AppAuth } from "./github/auth.ts";
import healthWorker, { checkHealth, DEFAULT_STALE_MS, HEALTH_ALERT_TITLE } from "./health-worker.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

interface MockIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  closed_at?: string | null;
  user: { login: string; type: string };
  comments: string[];
}

class MockGitHub {
  server!: Server;
  url = "";
  issues: MockIssue[] = [];
  nextNumber = 1;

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
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "POST" && /\/app\/installations\/\d+\/access_tokens/.test(url)) {
      return send(201, { token: "ghs_health_token", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (req.method === "GET" && url.startsWith("/repos/owner/alerts/issues?")) {
      const wantState = url.includes("state=closed") ? "closed" : "open";
      return send(200, this.issues.filter((i) => i.state === wantState));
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
      return send(201, { number: issue.number, title: issue.title });
    }
    const cMatch = /^\/repos\/owner\/alerts\/issues\/(\d+)\/comments$/.exec(url);
    if (req.method === "POST" && cMatch) {
      const issue = this.issues.find((i) => i.number === Number(cMatch[1]))!;
      issue.comments.push((body as { body: string }).body);
      return send(201, { id: issue.comments.length });
    }
    const iMatch = /^\/repos\/owner\/alerts\/issues\/(\d+)$/.exec(url);
    if (req.method === "PATCH" && iMatch) {
      const issue = this.issues.find((i) => i.number === Number(iMatch[1]))!;
      issue.state = (body as { state: "open" | "closed" }).state;
      return send(200, { number: issue.number, state: issue.state });
    }
    return send(404, { message: `unhandled ${req.method} ${url}` });
  }
}

const servers: MockGitHub[] = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
});

async function setup() {
  const gh = new MockGitHub();
  await gh.start();
  servers.push(gh);
  let now = 1_700_000_000_000;
  const auth = new AppAuth(
    { appId: "2", installationId: "20", privateKeyPem: PEM },
    { api: gh.url, clock: { now: () => now } },
  );
  return { gh, auth, getNow: () => now, advance: (ms: number) => { now += ms; } };
}

describe("health-worker (issue #24)", () => {
  test("shares ONLY server/github/auth.ts with the server and nothing else", () => {
    const src = readFileSync(new URL("./health-worker.ts", import.meta.url), "utf8");
    const imports = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    expect(imports).toEqual(["./github/auth.ts"]);
    expect(typeof healthWorker.scheduled).toBe("function");
  });

  test("fresh tick_at opens nothing; stale tick_at opens ALERT: factory down ONCE; recovery closes it", async () => {
    const { gh, auth, getNow, advance } = await setup();
    let tickAt = getNow();
    const fakeFetch = async () => Response.json({ tick_at: tickAt });

    // Fresh: <= 5 min old -> ok, no issue opened.
    const r1 = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(r1).toEqual({ status: "up", action: "ok", issue_number: null });
    expect(gh.issues).toHaveLength(0);

    // Alarm stops; 5m 1s later -> opens ALERT: factory down once.
    advance(DEFAULT_STALE_MS + 1_000);
    const r2 = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(r2.status).toBe("down");
    expect(r2.action).toBe("opened");
    expect(r2.issue_number).toBe(1);
    expect(gh.issues).toHaveLength(1);
    expect(gh.issues[0]!.title).toBe(HEALTH_ALERT_TITLE);
    expect(gh.issues[0]!.body).toContain("@YangLeoZhao");

    // 5 minutes later, still down -> keeps the ONE issue open, opens no second.
    advance(DEFAULT_STALE_MS);
    const r3 = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(r3.status).toBe("down");
    expect(r3.action).toBe("already-open");
    expect(r3.issue_number).toBe(1);
    expect(gh.issues).toHaveLength(1);

    // Factory recovers (tick_at is fresh again) -> comments and closes the issue.
    tickAt = getNow() - 10_000;
    const r4 = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(r4).toEqual({ status: "up", action: "closed", issue_number: 1 });
    expect(gh.issues[0]!.state).toBe("closed");
    expect(gh.issues[0]!.comments).toHaveLength(1);
  });

  test("HTTP 500 or network failure on /healthz opens ALERT: factory down", async () => {
    const { gh, auth, getNow } = await setup();
    const r = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => new Response("boom", { status: 500 }),
    });
    expect(r.status).toBe("down");
    expect(r.action).toBe("opened");
    expect(gh.issues[0]!.body).toContain("HTTP 500");
  });

  test("ignores matching-title issues opened by non-bot/unverified authors", async () => {
    const { gh, auth, getNow } = await setup();
    // Third-party user opens a spoofed issue with the exact alert title.
    gh.issues.push({
      number: 99,
      title: HEALTH_ALERT_TITLE,
      body: "spoof",
      state: "open",
      user: { login: "stranger", type: "User" },
      comments: [],
    });

    // When factory is down, checkHealth still opens its own alert instead of being suppressed.
    const down = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => new Response("down", { status: 503 }),
    });
    expect(down.action).toBe("opened");
    expect(down.issue_number).toBe(1);

    // When factory recovers, only the bot's own alert (#1) is closed; #99 is untouched.
    const up = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => new Response(JSON.stringify({ tick_at: getNow() }), { status: 200 }),
    });
    expect(up).toEqual({ status: "up", action: "closed", issue_number: 1 });
    expect(gh.issues.find((i) => i.number === 99)!.state).toBe("open");
    expect(gh.issues.find((i) => i.number === 1)!.state).toBe("closed");
  });

  test("forwards Cloudflare Access service-token headers to /healthz when configured", async () => {
    const { auth, getNow } = await setup();
    let seenHeaders: Record<string, string> | undefined;
    const r = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      accessHeaders: { clientId: "cid-123", clientSecret: "csec-456" },
      auth,
      now: getNow,
      fetchFn: async (_url, init) => {
        seenHeaders = init?.headers as Record<string, string>;
        return Response.json({ tick_at: getNow() });
      },
    });
    expect(r).toEqual({ status: "up", action: "ok", issue_number: null });
    expect(seenHeaders).toEqual({
      "CF-Access-Client-Id": "cid-123",
      "CF-Access-Client-Secret": "csec-456",
    });
  });

  test("missing tick_at in /healthz is reported down (N5), and closing ALERT: factory down during a stale-tick outage does not reopen every 5 min (S4)", async () => {
    const { gh, auth, getNow, advance } = await setup();
    const missing = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => Response.json({}),
    });
    expect(missing.status).toBe("down");
    expect(missing.action).toBe("opened");
    expect(missing.reason).toContain("missing numeric tick_at");

    // Reset issues for S4: stale tick_at opens one issue, owner closes it -> stays acked while tick_at is unchanged.
    gh.issues = [];
    const staleTick = getNow() - DEFAULT_STALE_MS - 60_000;
    const first = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => Response.json({ tick_at: staleTick }),
    });
    expect(first.action).toBe("opened");
    // Owner closes the issue to acknowledge the outage.
    gh.issues[0]!.state = "closed";
    gh.issues[0]!.closed_at = new Date(getNow()).toISOString();

    advance(5 * 60_000);
    const second = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => Response.json({ tick_at: staleTick }),
    });
    expect(second.status).toBe("down");
    expect(second.action).toBe("acked");
    expect(gh.issues).toHaveLength(1);

    // Recovery closure (closed_at <= tick_at + staleMs) must NOT suppress a new outage if the alarm stops right after recovery.
    gh.issues = [
      {
        number: 1,
        title: HEALTH_ALERT_TITLE,
        body: "prior outage",
        state: "closed",
        closed_at: new Date(staleTick + 60_000).toISOString(),
        user: { login: "agent-board-reviewer[bot]", type: "Bot" },
        comments: [],
      },
    ];
    const afterRecovery = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => Response.json({ tick_at: staleTick }),
    });
    expect(afterRecovery.status).toBe("down");
    expect(afterRecovery.action).toBe("opened");
    expect(gh.issues).toHaveLength(2);
  });
});
