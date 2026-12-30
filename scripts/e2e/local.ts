// The local stack the scenarios run on in CI: the deployed Worker (server/worker.ts, bound
// as wrangler.toml binds it, as server/deploy.test.ts runs it) in workerd through miniflare,
// listening on a local port; the git-backed fake GitHub (fake-github.ts), which the
// Worker's calls to api.github.com reach and which sends it signed webhooks; and the
// real runner (runner/main.ts) as a process, with the local sandbox and the scripted
// agent (agent.ts). The factory's config is factory.deploy.json with that agent and
// short timers; the Worker bundles it and the runner reads it, so their hashes agree.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { signWebhook } from "../../server/github/webhook.ts";
import { parseToml, type Toml } from "../../server/test/toml.ts";
import { MAIN, ROOT, modules, type Module } from "../../server/test/workerd.ts";
import { FakeGitHub } from "./fake-github.ts";
import { Owner } from "./owner.ts";
import type { Plan, World } from "./world.ts";

const TOML = parseToml(readFileSync(join(ROOT, "wrangler.toml"), "utf8"));
const VARS = TOML.vars as Record<string, string>;
const AGENT = join(ROOT, "scripts/e2e/agent.ts");
const OWNER_TOKEN = "fake-owner-token";
const WEBHOOK_SECRET = "fake-webhook-secret";
const RUNNER_CREDENTIAL = "fake-runner-credential";
const REVIEWER_CREDENTIAL = "fake-second-credential";
const CLOCK_USES: Record<string, [from: string, to: (ahead: number) => string]> = {
  "server/prod/clock.ts": ["Date.now()", (ms) => `Date.now() + ${ms}`],
  "server/do.ts": ["ctx.storage.setAlarm(at)", (ms) => `ctx.storage.setAlarm(at - ${ms})`],
};
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const pem = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();

// factory.deploy.json with the scripted agent and timers in seconds, not minutes.
export function e2eConfig(): string {
  const c = JSON.parse(readFileSync(join(ROOT, "factory.deploy.json"), "utf8"));
  for (const k of ["build", "review"] as const) c.agent[k] = [AGENT, ...c.agent[k].slice(1)];
  c.agent.probe = [AGENT, ...c.agent.probe.slice(1)];
  c.agent.probe_s = 5;
  Object.assign(c.timers, { heartbeat_s: 1, lease_ttl_s: 4, ci_timeout_s: 60, sweep_active_s: 2, sweep_job_s: 2 });
  c.alerts.repo = c.repo.name; // the one repository the fake GitHub has: an alert to another would fail
  c.limits.build.wall_s = 120;
  c.limits.review.wall_s = 120;
  return `${JSON.stringify(c, null, 2)}\n`;
}

export class LocalStack implements World {
  readonly name = "local" as const;
  readonly patienceMs = 240_000;
  readonly owner: Owner;
  readonly gh: FakeGitHub;
  readonly dir: string;
  readonly configText = e2eConfig();
  private readonly keys = { BUILDER_APP_KEY: pem(), REVIEWER_APP_KEY: pem(), WEBHOOK_SECRET };
  private mf: Miniflare | null = null;
  private runner: ChildProcess | null = null;
  private second: ChildProcess | null = null; // the second runner, which only reviews
  reviewer = 0; // the second runner's id
  private ahead = 0; // how far the Worker's clock runs ahead of this machine's
  private port = 0;
  private serverAbort = new AbortController();
  private readonly deliveries = new Set<Promise<unknown>>();
  readonly lines: string[] = [];

  private constructor(gh: FakeGitHub, dir: string) {
    this.gh = gh;
    this.dir = dir;
    this.owner = new Owner(() => this.url, OWNER_TOKEN, (l) => this.log(l));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  log(line: string): void {
    this.lines.push(`${new Date().toISOString()} ${line}`);
  }

  static async start(): Promise<LocalStack> {
    const c = JSON.parse(readFileSync(join(ROOT, "factory.deploy.json"), "utf8"));
    const gh = await new FakeGitHub({
      repo: c.repo.name, owner: c.alerts.mention, checks: c.repo.required_checks,
      installations: { [VARS.BUILDER_INSTALLATION_ID!]: "factory-builder-ylz[bot]", [VARS.REVIEWER_INSTALLATION_ID!]: VARS.REVIEWER_BOT_LOGIN! },
    }).start();
    const s = new LocalStack(gh, mkdtempSync(join(tmpdir(), "e2e-local-")));
    gh.webhook = (event, payload) => s.deliver(event, payload);
    await s.startServer();
    const factory = join(s.dir, "factory");
    mkdirSync(factory);
    writeFileSync(join(factory, "factory.deploy.json"), s.configText);
    cpSync(join(ROOT, "prompts"), join(factory, "prompts"), { recursive: true });
    writeFileSync(join(s.dir, "credential"), `${RUNNER_CREDENTIAL}\n`, { mode: 0o600 });
    writeFileSync(join(s.dir, "model-token"), "fake-model-token\n", { mode: 0o600 });
    writeFileSync(join(s.dir, "runner.json"), JSON.stringify({
      server: s.url, credential_file: join(s.dir, "credential"), token_file: join(s.dir, "model-token"), work_dir: join(s.dir, "work"),
      github_api: gh.url, git_url: gh.gitUrl, factory_config: join(factory, "factory.deploy.json"),
    }));
    await s.owner.runnerAdd("local-1", sha256(RUNNER_CREDENTIAL));
    await s.startRunner();
    await s.startReviewer();
    return s;
  }

  // A signed delivery to the Worker, as GitHub sends one; a lost one is the sweep's to make up.
  // Both `fetch` and `r.text()` can reject with UND_ERR_SOCKET / AbortError when §6.8 stops
  // workerd mid-delivery (#231), so `.catch` sits after `r.text()` and the promise is tracked.
  private deliver(event: string, payload: Record<string, unknown>): void {
    const body = JSON.stringify(payload);
    const p = fetch(`${this.url}/github/webhook`, {
      method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": signWebhook(body, WEBHOOK_SECRET) },
      signal: this.serverAbort.signal,
    }).then((r) => r.text()).catch(() => undefined).finally(() => this.deliveries.delete(p));
    this.deliveries.add(p);
  }

  private async startServer(): Promise<void> {
    const signal = this.serverAbort.signal; // bound to this Miniflare instance so a disposed outbound continuation cannot read the next server's signal
    const list = (t: Toml, key: string) => (t[key] ?? []) as Record<string, string>[];
    const mods = modules(MAIN).map((m) => (m.path.endsWith("/factory.deploy.json") ? { ...m, contents: this.configText } : this.shifted(m)));
    const outer = process.env.TMPDIR;
    process.env.TMPDIR = this.dir;
    try {
      this.mf = new Miniflare({
        modules: mods, modulesRoot: ROOT, host: "127.0.0.1", port: this.port,
        compatibilityDate: TOML.compatibility_date as string, compatibilityFlags: TOML.compatibility_flags as string[],
        durableObjects: Object.fromEntries(list(TOML, "durable_objects.bindings").map((d) => [d.name!, { className: d.class_name!, useSQLite: true }])),
        durableObjectsPersist: join(this.dir, "do"),
        r2Buckets: list(TOML, "r2_buckets").map((b) => b.binding!), r2Persist: join(this.dir, "r2"),
        secretsStoreSecrets: Object.fromEntries(list(TOML, "secrets_store_secrets").map((b) => [b.binding!, { store_id: b.store_id!, secret_name: b.secret_name! }])),
        secretsStorePersist: join(this.dir, "secrets"),
        bindings: {
          ...VARS, ACCESS_ISSUER: "https://fake-team.cloudflareaccess.com", ACCESS_AUD: "fake-aud", OWNER_EMAIL: "owner@example.com", OWNER_TOKEN_HASH: sha256(OWNER_TOKEN),
        },
        // The Worker's calls to GitHub reach the fake; anything else is refused.
        outboundService: async (req: Request) => {
          const u = new URL(req.url);
          if (u.hostname !== "api.github.com") return new Response("no network here", { status: 599 });
          try {
            const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
            const headers = new Headers(req.headers);
            for (const h of ["host", "connection", "content-length", "transfer-encoding"]) headers.delete(h);
            return await fetch(`${this.gh.url}${u.pathname}${u.search}`, {
              method: req.method, headers, ...(body === undefined ? {} : { body }), signal,
            });
          } catch (e) {
            this.log(`outbound: ${req.method} ${u.pathname}: ${String(e)}`);
            return new Response("the fake did not answer", { status: 502 });
          }
        },
      });
      // The first start asks for port 0 and keeps the port Miniflare bound; a restart asks for that one again.
      this.port = Number((await this.mf.ready).port);
    } finally {
      if (outer === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = outer;
    }
    for (const [binding, value] of Object.entries(this.keys)) {
      const admin = (await this.mf.getSecretsStoreSecretAPI(binding))();
      try {
        await admin.create(value);
      } catch {
        // already there after a restart
      }
    }
    this.log("server: started");
  }

  // The Worker's two uses of the clock, moved ahead: what it reads, and when workerd, on this machine's time, wakes it.
  private shifted(m: Module): Module {
    const at = Object.entries(CLOCK_USES).find(([file]) => m.path === join(ROOT, file))?.[1];
    if (at === undefined || this.ahead === 0) return m;
    if (m.contents.split(at[0]).length !== 2) throw new Error(`${m.path} does not hold ${at[0]} once: the stack cannot set its clock`);
    return { ...m, contents: m.contents.replace(at[0], at[1](this.ahead)) };
  }

  body(words: string, plan: Plan): string {
    return `${words}\n\n\`\`\`e2e\n${JSON.stringify({ key: randomUUID(), ...plan })}\n\`\`\`\n`;
  }

  // A push to a pull request the owner approved lands between two of the factory's readings of it, not inside one.
  // A reading cut off is followed by a new one within the 2 s sweep: the limit is only for a factory that stopped reading.
  async push(branch: string, files: Record<string, string | null>, message: string): Promise<string> {
    const approved = this.gh.openPulls().find((p) => p.head === branch && this.gh.approvedByOwner(p.number));
    if (approved !== undefined) return this.gh.commitBetweenReadings(approved.number, branch, files, this.gh.opts.owner, message, this.patienceMs);
    return this.gh.commit(branch, files, this.gh.opts.owner, message);
  }
  async approvePr(pr: number, sha: string): Promise<void> {
    this.gh.approveAsOwner(pr, sha);
  }
  async updatePr(pr: number, head: string): Promise<void> {
    this.gh.updateFromMain(pr, head);
  }
  async parents(sha: string): Promise<string[]> {
    return this.gh.git(["rev-list", "--parents", "-n", "1", sha]).split(" ").slice(1);
  }
  async closePr(pr: number): Promise<void> {
    this.gh.closePr(pr);
  }
  async mergePr(pr: number, sha: string): Promise<string> {
    return this.gh.mergeAsPerson(pr, sha);
  }
  async mainSha(): Promise<string> {
    return this.gh.branchSha("main")!;
  }

  async startRunner(): Promise<void> {
    this.runner = this.spawnRunner("runner.json");
    this.log("runner: started");
  }

  // The second runner, with its own key and its own work directory, which may only review: the first builds
  // everything, so a review goes to another runner than the build's. It stays until the stack closes.
  private async startReviewer(): Promise<void> {
    writeFileSync(join(this.dir, "credential-2"), `${REVIEWER_CREDENTIAL}\n`, { mode: 0o600 });
    const first = JSON.parse(readFileSync(join(this.dir, "runner.json"), "utf8"));
    writeFileSync(join(this.dir, "runner-2.json"), JSON.stringify({ ...first, credential_file: join(this.dir, "credential-2"), work_dir: join(this.dir, "work-2") }));
    this.reviewer = await this.owner.runnerAdd("local-2", sha256(REVIEWER_CREDENTIAL), ["review"]);
    this.second = this.spawnRunner("runner-2.json");
    this.log("second runner: started");
  }

  // The Worker started again with its clock this much further ahead: a wait the factory measures, without waiting.
  async advance(ms: number): Promise<void> {
    this.ahead += ms;
    await this.restartServer();
  }

  private spawnRunner(settings: string): ChildProcess {
    const child = spawn(process.execPath, [join(ROOT, "scripts/e2e/run-runner.ts"), join(this.dir, settings)], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(this.dir, "home"), RUNNER_UNSAFE_LOCAL: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const out of [child.stdout!, child.stderr!]) out.on("data", (d: Buffer) => d.toString().split("\n").filter(Boolean).forEach((l) => this.log(l)));
    return child;
  }

  private async kill(child: ChildProcess | null): Promise<boolean> {
    if (child === null || child.exitCode !== null || child.signalCode !== null) return false;
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await exited;
    return true;
  }

  async killRunner(): Promise<void> {
    if (!(await this.kill(this.runner))) return;
    this.runner = null;
    this.log("runner: killed");
  }

  async restartServer(): Promise<void> {
    // §6.8 stops workerd while FakeGitHub is holding PUT /pulls/:n/merge on `mergeHold`
    // and after `squash` has fired `deliver()` webhook POSTs to `/github/webhook`.
    // Stopping workerd closes those sockets (UND_ERR_SOCKET on `fetch` or `r.text()`, #231):
    // abort both the outbound fetch and any in-flight webhook deliveries before dispose(),
    // wait for the deliveries to settle, then arm a fresh signal for the restarted server.
    this.serverAbort.abort();
    await this.mf?.dispose();
    await Promise.allSettled(this.deliveries);
    this.serverAbort = new AbortController();
    this.log("server: stopped");
    await this.startServer();
  }

  holdMergeAnswer(): { release(): void } {
    let release!: () => void;
    this.gh.mergeHold = new Promise<void>((r) => (release = r));
    return { release: () => ((this.gh.mergeHold = null), release()) };
  }

  async close(): Promise<void> {
    await this.killRunner();
    await this.kill(this.second);
    this.serverAbort.abort();
    try {
      await this.mf?.dispose(); // after a start that failed, it throws that start's error again
    } finally {
      await Promise.allSettled(this.deliveries);
      await this.gh.close();
      rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
