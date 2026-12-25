import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AppAuth } from "./github/auth.ts";
import healthWorker, {
  checkHealth,
  DEFAULT_REPEAT_S,
  DEFAULT_STALE_MS,
  HEALTH_ALERT_LABEL,
  HEALTH_ALERT_TITLE,
  HEALTH_RECOVERED_LABEL,
} from "./health-worker.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

interface MockComment {
  id: number;
  body: string;
  created_at: string;
  user: { login: string };
}

interface MockIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  created_at: string;
  closed_at?: string | null;
  labels: string[];
  user: { login: string; type: string };
  comments: MockComment[];
}

class MockGitHub {
  server!: Server;
  url = "";
  issues: MockIssue[] = [];
  nextNumber = 1;
  requests: { method: string; url: string }[] = [];
  getNow: () => number = () => 1_700_000_000_000;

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
    this.requests.push({ method: req.method ?? "", url });
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "POST" && /\/app\/installations\/\d+\/access_tokens/.test(url)) {
      return send(201, { token: "ghs_health_token", expires_at: new Date(Date.now() + 3600_000).toISOString() });
    }
    if (req.method === "GET" && url.startsWith("/repos/owner/alerts/issues?")) {
      const parsed = new URL(url, "http://gh.test");
      const wantState = parsed.searchParams.get("state") ?? "open";
      const wantLabel = parsed.searchParams.get("labels");
      const direction = parsed.searchParams.get("direction");
      const perPage = Number(parsed.searchParams.get("per_page") ?? "100");
      let list = this.issues.filter((i) => i.state === wantState);
      if (wantLabel) {
        list = list.filter((i) => i.labels.includes(wantLabel));
      }
      if (direction === "desc") {
        list = [...list].sort((a, b) => b.number - a.number);
      }
      list = list.slice(0, perPage);
      return send(
        200,
        list.map((i) => ({
          number: i.number,
          title: i.title,
          body: i.body,
          state: i.state,
          created_at: i.created_at,
          closed_at: i.closed_at ?? null,
          labels: i.labels.map((name) => ({ name })),
          comments: i.comments.length,
          user: i.user,
        })),
      );
    }
    if (req.method === "POST" && url === "/repos/owner/alerts/issues") {
      const b = body as { title: string; body: string; labels?: string[] };
      const issue: MockIssue = {
        number: this.nextNumber++,
        title: b.title,
        body: b.body,
        state: "open",
        created_at: new Date(this.getNow()).toISOString(),
        labels: b.labels ?? [],
        user: { login: "agent-board-reviewer[bot]", type: "Bot" },
        comments: [],
      };
      this.issues.push(issue);
      return send(201, { number: issue.number, title: issue.title });
    }
    const cMatch = /^\/repos\/owner\/alerts\/issues\/(\d+)\/comments(?:\?.*)?$/.exec(url);
    if (req.method === "GET" && cMatch) {
      const issue = this.issues.find((i) => i.number === Number(cMatch[1]))!;
      return send(200, issue.comments);
    }
    if (req.method === "POST" && cMatch) {
      const issue = this.issues.find((i) => i.number === Number(cMatch[1]))!;
      const comment: MockComment = {
        id: issue.comments.length + 1,
        body: (body as { body: string }).body,
        created_at: new Date(this.getNow()).toISOString(),
        user: { login: "agent-board-reviewer[bot]" },
      };
      issue.comments.push(comment);
      return send(201, { id: comment.id });
    }
    const iMatch = /^\/repos\/owner\/alerts\/issues\/(\d+)$/.exec(url);
    if (req.method === "PATCH" && iMatch) {
      const issue = this.issues.find((i) => i.number === Number(iMatch[1]))!;
      const b = body as { state?: "open" | "closed"; labels?: string[] };
      if (b.state !== undefined) {
        issue.state = b.state;
        if (b.state === "closed") issue.closed_at = new Date(this.getNow()).toISOString();
      }
      if (b.labels !== undefined) issue.labels = [...b.labels];
      return send(200, { number: issue.number, state: issue.state, labels: issue.labels });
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
  gh.getNow = () => now;
  const auth = new AppAuth(
    { appId: "2", installationId: "20", privateKeyPem: PEM },
    { api: gh.url, clock: { now: () => now } },
  );
  return { gh, auth, getNow: () => now, advance: (ms: number) => { now += ms; } };
}

describe("health-worker (issue #24, #145)", () => {
  test("shares ONLY server/github/auth.ts, server/github/alert-helpers.ts and server/log.ts with the server", () => {
    const src = readFileSync(new URL("./health-worker.ts", import.meta.url), "utf8");
    const imports = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]).sort();
    expect(imports).toEqual(["./github/alert-helpers.ts", "./github/auth.ts", "./log.ts"]);
    for (const leaf of ["./github/alert-helpers.ts", "./log.ts"]) {
      const leafSrc = readFileSync(new URL(leaf, import.meta.url), "utf8");
      expect([...leafSrc.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1])).toEqual([]);
    }
    expect(typeof healthWorker.scheduled).toBe("function");
  });

  test("fresh tick_at opens nothing; stale tick_at opens ALERT: factory down ONCE; reminds at repeat interval; recovery closes it", async () => {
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

    // Alarm stops; at exactly 5m still up; 1s later -> opens ALERT: factory down once.
    advance(5 * 60_000);
    const rEdge = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(rEdge).toEqual({ status: "up", action: "ok", issue_number: null });
    advance(1_000);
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
    expect(gh.issues[0]!.labels).toEqual([HEALTH_ALERT_LABEL]);

    // 5 minutes later (< 15m repeat_s[0]) -> keeps the ONE issue open, no reminder yet.
    advance(5 * 60_000);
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
    expect(gh.issues[0]!.comments).toHaveLength(0);

    // 10 more minutes (15m total = DEFAULT_REPEAT_S[0]) -> posts reminder comment mentioning owner.
    advance(10 * 60_000);
    const rRemind1 = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(rRemind1.action).toBe("reminded");
    expect(gh.issues[0]!.comments).toHaveLength(1);
    expect(gh.issues[0]!.comments[0]!.body).toContain("@YangLeoZhao");

    // 5m later (20m total, < 60m = DEFAULT_REPEAT_S[1]) -> no second reminder yet.
    advance(5 * 60_000);
    const rWait = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(rWait.action).toBe("already-open");
    expect(gh.issues[0]!.comments).toHaveLength(1);

    // 40m later (60m total = DEFAULT_REPEAT_S[1]) -> posts hourly reminder.
    advance(40 * 60_000);
    expect(DEFAULT_REPEAT_S).toEqual([900, 3600]);
    const rRemind2 = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: fakeFetch,
    });
    expect(rRemind2.action).toBe("reminded");
    expect(gh.issues[0]!.comments).toHaveLength(2);

    // Factory recovers (tick_at is fresh again) -> comments, labels recovered, and closes the issue.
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
    expect(gh.issues[0]!.labels).toContain(HEALTH_RECOVERED_LABEL);
    expect(gh.issues[0]!.comments).toHaveLength(3);
  });

  test("owner close holds across unreachable/error outages until factory is seen healthy again, with per_page=1 closed lookup (#145)", async () => {
    const { gh, auth, getNow, advance } = await setup();
    const unreachable = async (): Promise<Response> => {
      throw new Error("ECONNREFUSED");
    };

    // Tick 1: unreachable -> opens issue #1.
    const r1 = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: unreachable,
    });
    expect(r1.action).toBe("opened");
    expect(gh.issues).toHaveLength(1);

    // Owner closes issue #1; factory stays unreachable for 3 more 5-minute ticks -> ends with ONE issue.
    for (let tick = 0; tick < 3; tick++) {
      for (const i of gh.issues) i.state = "closed";
      advance(5 * 60_000);
      const r = await checkHealth({
        factoryUrl: "https://factory.test",
        alertsRepo: "owner/alerts",
        mention: "@YangLeoZhao",
        botLogin: "agent-board-reviewer[bot]",
        auth,
        now: getNow,
        fetchFn: tick === 1 ? async () => new Response("boom", { status: 503 }) : unreachable,
      });
      expect(r.status).toBe("down");
      expect(r.action).toBe("acked");
      expect(r.issue_number).toBe(1);
    }
    expect(gh.issues).toHaveLength(1);

    // Every closed-issue lookup used per_page=1 (never paged through all closed issues).
    const closedReqs = gh.requests.filter((r) => r.method === "GET" && r.url.includes("state=closed"));
    expect(closedReqs.length).toBeGreaterThan(0);
    for (const req of closedReqs) {
      expect(req.url).toContain("per_page=1");
      expect(req.url).not.toContain("per_page=100");
    }

    // Factory recovers while issue #1 is already closed -> marks #1 recovered.
    advance(5 * 60_000);
    const up = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: async () => Response.json({ tick_at: getNow() }),
    });
    expect(up).toEqual({ status: "up", action: "ok", issue_number: null });
    expect(gh.issues[0]!.labels).toContain(HEALTH_RECOVERED_LABEL);

    // A NEW outage after recovery opens issue #2.
    advance(5 * 60_000);
    const nextOutage = await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: unreachable,
    });
    expect(nextOutage.action).toBe("opened");
    expect(nextOutage.issue_number).toBe(2);
    expect(gh.issues).toHaveLength(2);
  });

  test("ignores matching-title issues opened by strangers AND other bots like dependabot[bot] (#145)", async () => {
    const { gh, auth, getNow } = await setup();
    gh.issues.push(
      {
        number: 98,
        title: HEALTH_ALERT_TITLE,
        body: "spoof user",
        state: "open",
        created_at: new Date(getNow()).toISOString(),
        labels: [HEALTH_ALERT_LABEL],
        user: { login: "stranger", type: "User" },
        comments: [],
      },
      {
        number: 99,
        title: HEALTH_ALERT_TITLE,
        body: "spoof other bot",
        state: "open",
        created_at: new Date(getNow()).toISOString(),
        labels: [HEALTH_ALERT_LABEL],
        user: { login: "dependabot[bot]", type: "Bot" },
        comments: [],
      },
    );

    // When factory is down, checkHealth ignores both stranger and dependabot[bot] and opens its own alert (#1).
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

    // When factory recovers, only the bot's own alert (#1) is closed; #98 and #99 are untouched.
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
    expect(gh.issues.find((i) => i.number === 98)!.state).toBe("open");
    expect(gh.issues.find((i) => i.number === 99)!.state).toBe("open");
    expect(gh.issues.find((i) => i.number === 1)!.state).toBe("closed");
  });

  test("rejects blank or undefined botLogin in checkHealth and scheduled() passes REVIEWER_BOT_LOGIN through (#145)", async () => {
    const { auth, getNow } = await setup();
    for (const bad of ["", "   ", undefined as unknown as string]) {
      await expect(
        checkHealth({
          factoryUrl: "https://factory.test",
          alertsRepo: "owner/alerts",
          mention: "@YangLeoZhao",
          botLogin: bad,
          auth,
          now: getNow,
          fetchFn: async () => Response.json({ tick_at: getNow() }),
        }),
      ).rejects.toThrow("HealthCheckConfig.botLogin must be non-empty");
    }

    // scheduled() rejects when REVIEWER_BOT_LOGIN is unset.
    await expect(
      healthWorker.scheduled(
        { scheduledTime: getNow() },
        {
          FACTORY: { fetch: (u: string, i?: RequestInit) => globalThis.fetch(u, i) },
          ALERTS_REPO: "owner/alerts",
          ALERTS_MENTION: "@YangLeoZhao",
          REVIEWER_APP_ID: "2",
          REVIEWER_INSTALLATION_ID: "20",
          REVIEWER_APP_KEY: { get: async () => PEM },
          REVIEWER_BOT_LOGIN: undefined as unknown as string,
        },
      ),
    ).rejects.toThrow("HealthCheckConfig.botLogin must be non-empty");

    // scheduled() forwards REVIEWER_BOT_LOGIN to the GitHub issues creator= query.
    const seenUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(u);
      if (u.includes("/healthz")) return Response.json({ tick_at: getNow() });
      if (u.includes("/access_tokens")) return Response.json({ token: "ghs_tok", expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
      return Response.json([]);
    }) as typeof fetch;
    try {
      await healthWorker.scheduled(
        { scheduledTime: getNow() },
        {
          FACTORY: { fetch: (u: string, i?: RequestInit) => globalThis.fetch(u, i) },
          ALERTS_REPO: "owner/alerts",
          ALERTS_MENTION: "@YangLeoZhao",
          REVIEWER_APP_ID: "2",
          REVIEWER_INSTALLATION_ID: "20",
          REVIEWER_APP_KEY: { get: async () => PEM },
          REVIEWER_BOT_LOGIN: "custom-reviewer[bot]",
        },
      );
    } finally {
      globalThis.fetch = origFetch;
    }
    expect(seenUrls.some((u) => u.includes("creator=custom-reviewer%5Bbot%5D"))).toBe(true);
  });

  test("missing tick_at in /healthz is reported down", async () => {
    const { auth, getNow } = await setup();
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
  });

  test("recovery preserves owner-added triage labels on both open and acknowledged alerts", async () => {
    const { gh, auth, getNow, advance } = await setup();
    const down = async () => { throw new TypeError("down"); };
    const up = async () => Response.json({ tick_at: getNow() - 10_000 });

    // Open alert with extra triage label -> recovery closes and keeps the triage label.
    await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: down,
    });
    gh.issues[0]!.labels = [...gh.issues[0]!.labels, "p1", "infra"];
    advance(5 * 60_000);
    await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: up,
    });
    expect(gh.issues[0]!.labels).toEqual([HEALTH_ALERT_LABEL, "p1", "infra", HEALTH_RECOVERED_LABEL]);

    // Second outage, owner adds label + closes (acks) -> recovery preserves label while stamping factory-recovered.
    advance(5 * 60_000);
    await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: down,
    });
    gh.issues[1]!.labels = [...gh.issues[1]!.labels, "postmortem"];
    gh.issues[1]!.state = "closed";
    advance(5 * 60_000);
    await checkHealth({
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "@YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: up,
    });
    expect(gh.issues[1]!.labels).toEqual([HEALTH_ALERT_LABEL, "postmortem", HEALTH_RECOVERED_LABEL]);
  });

  test("only the bot's own comments delay the next reminder; an owner comment after the due time does not", async () => {
    const { gh, auth, getNow, advance } = await setup();
    const stale = async () => Response.json({ tick_at: getNow() - DEFAULT_STALE_MS - 1_000 });
    const cfg = {
      factoryUrl: "https://factory.test",
      alertsRepo: "owner/alerts",
      mention: "YangLeoZhao",
      botLogin: "agent-board-reviewer[bot]",
      auth,
      now: getNow,
      fetchFn: stale,
    };

    const opened = await checkHealth(cfg);
    expect(opened.action).toBe("opened");

    // Reminder fell due at DEFAULT_REPEAT_S[0]; the owner commented 30s after that.
    advance(DEFAULT_REPEAT_S[0]! * 1000 + 60_000);
    gh.issues[0]!.comments.push({
      id: 1,
      body: "looking",
      created_at: new Date(getNow() - 30_000).toISOString(),
      user: { login: "YangLeoZhao" },
    });

    const reminded = await checkHealth(cfg);
    expect(reminded.action).toBe("reminded");
    expect(gh.issues[0]!.comments).toHaveLength(2);
    expect(gh.issues[0]!.comments.at(-1)!.user.login).toBe("agent-board-reviewer[bot]");
  });
});

test("an exception in the scheduled handler is printed once and still thrown, and the next run still raises the alert", async () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const origFetch = globalThis.fetch;
  let listing = 500;
  const opened: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (u.includes("/access_tokens")) return Response.json({ token: "ghs_tok", expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
    if (method === "GET" && u.includes("/issues?")) return listing === 200 ? Response.json([]) : Response.json({ message: "Server Error" }, { status: listing });
    if (method === "POST" && u.endsWith("/repos/owner/alerts/issues")) {
      opened.push((JSON.parse(String(init!.body)) as { title: string }).title);
      return Response.json({ number: 1, title: HEALTH_ALERT_TITLE }, { status: 201 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  }) as typeof fetch;
  const run = () => healthWorker.scheduled(
    { scheduledTime: 1_700_000_000_000 },
    {
      FACTORY: { fetch: () => Promise.reject(new TypeError("factory unreachable")) },
      ALERTS_REPO: "owner/alerts",
      ALERTS_MENTION: "@YangLeoZhao",
      REVIEWER_APP_ID: "2",
      REVIEWER_INSTALLATION_ID: "20",
      REVIEWER_APP_KEY: { get: async () => PEM },
      REVIEWER_BOT_LOGIN: "agent-board-reviewer[bot]",
    },
  );
  try {
    const thrown = await run().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/^GitHub GET \/repos\/owner\/alerts\/issues\?.*: 500$/);
    expect(spy.mock.calls).toHaveLength(1);
    const entry = spy.mock.calls[0]![0] as string;
    expect(entry.split("\n")[0]).toBe("health: GitHubApiError: GitHub GET /repos/owner/alerts/issues 500");
    expect(entry).not.toContain(PEM.split("\n")[1]);
    expect(opened).toEqual([]);

    listing = 200;
    await run();
    expect(opened).toEqual([HEALTH_ALERT_TITLE]);
    expect(spy.mock.calls).toHaveLength(1);
  } finally {
    globalThis.fetch = origFetch;
    spy.mockRestore();
  }
});
