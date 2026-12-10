// Separate scheduled health-check Worker (design §3.12, issue #24).
// Shares ONLY GitHub App sign-in (`server/github/auth.ts`) and pure alert
// helpers (`server/github/alert-helpers.ts`) with the factory server. Runs
// every 5 minutes, reads `GET /healthz` (`factory.tick_at`), keeps one
// `ALERT: factory down` issue open while `tick_at` is more than 5 minutes old
// (or `/healthz` fails), reminds on the normal repeat schedule, honors owner
// close until the factory is seen healthy again, and closes it on recovery.
import { isOwnIssue, normalizeMention, splitRepo, type GitHubIssue } from "./github/alert-helpers.ts";
import { AppAuth } from "./github/auth.ts";

export type FetchFn = typeof fetch;

export const HEALTH_ALERT_TITLE = "ALERT: factory down";
export const HEALTH_ALERT_LABEL = "factory-down";
export const HEALTH_RECOVERED_LABEL = "factory-recovered";
export const DEFAULT_STALE_MS = 5 * 60 * 1000;
export const DEFAULT_REPEAT_S: readonly number[] = [900, 3600];
const REQUEST_TIMEOUT_MS = 60_000;

export interface HealthCheckConfig {
  readonly factoryUrl: string; // e.g. "https://factory.example.com"
  readonly alertsRepo: string; // "owner/repo"
  readonly mention: string;
  readonly botLogin: string; // reviewer App bot login (e.g. "agent-board-reviewer[bot]")
  readonly auth: AppAuth;
  readonly now: () => number;
  readonly staleMs?: number;
  readonly repeatS?: readonly number[];
  readonly accessHeaders?: { readonly clientId: string; readonly clientSecret: string };
  readonly fetchFn?: FetchFn;
}

export interface HealthCheckResult {
  readonly status: "up" | "down";
  readonly action: "ok" | "opened" | "already-open" | "reminded" | "acked" | "closed";
  readonly issue_number: number | null;
  readonly reason?: string;
}

interface GitHubComment {
  readonly created_at?: string;
  readonly user?: { readonly login?: string } | null;
}

function labelNames(issue: GitHubIssue): string[] {
  return (issue.labels ?? []).flatMap((l) => {
    const name = typeof l === "string" ? l : l.name;
    return typeof name === "string" && name !== "" ? [name] : [];
  });
}

function hasLabel(issue: GitHubIssue, name: string): boolean {
  return labelNames(issue).includes(name);
}

function withRecoveredLabels(issue: GitHubIssue): string[] {
  return Array.from(new Set([...labelNames(issue), HEALTH_ALERT_LABEL, HEALTH_RECOVERED_LABEL]));
}

function nextRepeatAt(raisedAt: number, lastNotifiedAt: number, repeatS: readonly number[]): number {
  const last = repeatS[repeatS.length - 1]!;
  const sent = Math.max(0, (lastNotifiedAt - raisedAt) / 1000);
  const next = sent < last ? Math.min(...repeatS.filter((r) => r > sent)) : last * (Math.floor(sent / last) + 1);
  return raisedAt + next * 1000;
}

async function probeFactory(
  factoryUrl: string,
  now: number,
  staleMs: number,
  fetchFn: FetchFn,
  accessHeaders?: { readonly clientId: string; readonly clientSecret: string },
): Promise<{ ok: true; tickAt: number } | { ok: false; reason: string; tickAt: number | null }> {
  const url = `${factoryUrl.replace(/\/+$/, "")}/healthz`;
  let res: Response;
  try {
    const headers: Record<string, string> = {};
    if (accessHeaders !== undefined) {
      headers["CF-Access-Client-Id"] = accessHeaders.clientId;
      headers["CF-Access-Client-Secret"] = accessHeaders.clientSecret;
    }
    res = await fetchFn(url, {
      method: "GET",
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, reason: `healthz unreachable: ${err instanceof Error ? err.message : String(err)}`, tickAt: null };
  }
  if (!res.ok) {
    return { ok: false, reason: `healthz returned HTTP ${res.status}`, tickAt: null };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: "healthz returned invalid JSON", tickAt: null };
  }
  const tickAt = (body as { tick_at?: unknown } | null)?.tick_at;
  if (typeof tickAt !== "number" || !Number.isFinite(tickAt)) {
    return { ok: false, reason: "healthz missing numeric tick_at", tickAt: null };
  }
  const ageMs = now - tickAt;
  if (ageMs > staleMs) {
    return { ok: false, reason: `tick_at is ${Math.floor(ageMs / 1000)}s old (limit ${Math.floor(staleMs / 1000)}s)`, tickAt };
  }
  return { ok: true, tickAt };
}

export async function checkHealth(cfg: HealthCheckConfig): Promise<HealthCheckResult> {
  const [owner, repo] = splitRepo(cfg.alertsRepo, "alertsRepo");
  const repoPath = (suffix: string) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
  const staleMs = cfg.staleMs ?? DEFAULT_STALE_MS;
  const repeatS = cfg.repeatS ?? DEFAULT_REPEAT_S;
  const fetchFn = cfg.fetchFn ?? fetch;
  const now = cfg.now();
  if (typeof cfg.botLogin !== "string" || cfg.botLogin.trim() === "") {
    throw new Error("HealthCheckConfig.botLogin must be non-empty");
  }
  const creator = `&creator=${encodeURIComponent(cfg.botLogin)}`;
  const label = `&labels=${encodeURIComponent(HEALTH_ALERT_LABEL)}`;

  const probe = await probeFactory(cfg.factoryUrl, now, staleMs, fetchFn, cfg.accessHeaders);
  const openRaw = await cfg.auth.call<unknown>(
    "GET",
    repoPath(`/issues?state=open${label}${creator}&per_page=10`),
    undefined,
    [200],
  );
  const openIssues = Array.isArray(openRaw) ? (openRaw as GitHubIssue[]) : [];
  const existing = openIssues.find((i) => isOwnIssue(i, HEALTH_ALERT_TITLE, cfg.botLogin));

  const latestClosed = async (): Promise<GitHubIssue | undefined> => {
    const raw = await cfg.auth.call<unknown>(
      "GET",
      repoPath(`/issues?state=closed${label}${creator}&sort=created&direction=desc&per_page=1`),
      undefined,
      [200],
    );
    const closed = Array.isArray(raw) ? (raw as GitHubIssue[]) : [];
    return closed.find((i) => isOwnIssue(i, HEALTH_ALERT_TITLE, cfg.botLogin));
  };

  if (!probe.ok) {
    if (existing !== undefined) {
      const raisedAt = typeof existing.created_at === "string" ? Date.parse(existing.created_at) : NaN;
      if (Number.isFinite(raisedAt) && repeatS.length > 0 && now >= nextRepeatAt(raisedAt, raisedAt, repeatS)) {
        let lastNotifiedAt = raisedAt;
        if ((existing.comments ?? 0) > 0) {
          const comments = await cfg.auth.paginate<GitHubComment>(
            repoPath(`/issues/${existing.number}/comments?per_page=100`),
            (body) => (Array.isArray(body) ? (body as GitHubComment[]) : []),
          );
          for (const c of comments) {
            if (c.user?.login !== cfg.botLogin || typeof c.created_at !== "string") continue;
            const ts = Date.parse(c.created_at);
            if (Number.isFinite(ts) && ts > lastNotifiedAt) lastNotifiedAt = ts;
          }
        }
        if (now >= nextRepeatAt(raisedAt, lastNotifiedAt, repeatS)) {
          const ping = normalizeMention(cfg.mention);
          const head = ping ? `${ping} ` : "";
          await cfg.auth.call(
            "POST",
            repoPath(`/issues/${existing.number}/comments`),
            { body: `${head}Factory still down.\n- reason: \`${probe.reason}\`\n- checked_at_ms: \`${now}\`` },
            [201],
          );
          return { status: "down", action: "reminded", issue_number: existing.number, reason: probe.reason };
        }
      }
      return { status: "down", action: "already-open", issue_number: existing.number, reason: probe.reason };
    }

    // Owner close holds across every down case (unreachable, HTTP error, stale tick_at)
    // until the factory has been seen healthy again (which stamps HEALTH_RECOVERED_LABEL).
    const latest = await latestClosed();
    if (latest !== undefined && !hasLabel(latest, HEALTH_RECOVERED_LABEL)) {
      return { status: "down", action: "acked", issue_number: latest.number, reason: probe.reason };
    }

    const ping = normalizeMention(cfg.mention);
    const body = [
      ...(ping ? [ping, ""] : []),
      "Factory health check failed.",
      `- reason: \`${probe.reason}\``,
      `- checked_at_ms: \`${now}\``,
    ].join("\n");
    const created = await cfg.auth.call<GitHubIssue>(
      "POST",
      repoPath("/issues"),
      { title: HEALTH_ALERT_TITLE, body, labels: [HEALTH_ALERT_LABEL] },
      [201],
    );
    return { status: "down", action: "opened", issue_number: created.number, reason: probe.reason };
  }

  if (existing !== undefined) {
    await cfg.auth.call(
      "POST",
      repoPath(`/issues/${existing.number}/comments`),
      { body: `Factory recovered: \`tick_at\` is fresh (${Math.max(0, Math.floor((now - probe.tickAt) / 1000))}s old). Closing alert.` },
      [201],
    );
    await cfg.auth.call(
      "PATCH",
      repoPath(`/issues/${existing.number}`),
      { state: "closed", labels: withRecoveredLabels(existing) },
      [200],
    );
    return { status: "up", action: "closed", issue_number: existing.number };
  }

  // If the owner previously closed an alert during an outage, mark it recovered now
  // that the factory is healthy again so a future outage will open a fresh alert.
  const latest = await latestClosed();
  if (latest !== undefined && !hasLabel(latest, HEALTH_RECOVERED_LABEL)) {
    await cfg.auth.call(
      "PATCH",
      repoPath(`/issues/${latest.number}`),
      { labels: withRecoveredLabels(latest) },
      [200],
    );
  }

  return { status: "up", action: "ok", issue_number: null };
}

// The deployed bindings (wrangler.health.toml). The factory is reached through a service
// binding, not its public address, so Cloudflare Access does not stand in the way. The
// reviewer App's key is a Secrets Store binding: an object whose `get()` gives the PEM.
export interface HealthWorkerEnv {
  readonly FACTORY: { fetch(input: string, init?: RequestInit): Promise<Response> };
  readonly ALERTS_REPO: string;
  readonly ALERTS_MENTION: string;
  readonly REVIEWER_APP_ID: string;
  readonly REVIEWER_INSTALLATION_ID: string;
  readonly REVIEWER_APP_KEY: { get(): Promise<string> };
  readonly REVIEWER_BOT_LOGIN: string;
}

export interface ScheduledEvent {
  readonly scheduledTime: number;
}

// Each binding checked before any call: a missing or malformed one throws an error that names it, never its value.
function checked(env: Readonly<Record<string, unknown>>): HealthWorkerEnv {
  const bad = (name: string, problem: string) => new Error(`binding ${name}: ${problem}`);
  // REVIEWER_BOT_LOGIN is checked by checkHealth, with its own error.
  for (const name of ["ALERTS_REPO", "ALERTS_MENTION", "REVIEWER_APP_ID", "REVIEWER_INSTALLATION_ID"]) {
    if (env[name] === undefined) throw bad(name, "missing");
    if (typeof env[name] !== "string" || (env[name] as string).trim() === "") throw bad(name, "must be a non-empty string");
  }
  const key = env.REVIEWER_APP_KEY as { get?: unknown } | string | undefined;
  if (key === undefined) throw bad("REVIEWER_APP_KEY", "missing");
  if (typeof key === "string") throw bad("REVIEWER_APP_KEY", "is a plain string, not a Secrets Store binding ([[secrets_store_secrets]])");
  if (typeof key !== "object" || key === null || typeof key.get !== "function") throw bad("REVIEWER_APP_KEY", "is not a Secrets Store binding");
  const factory = env.FACTORY as { fetch?: unknown } | undefined;
  if (factory === undefined) throw bad("FACTORY", "missing");
  if (typeof factory !== "object" || factory === null || typeof factory.fetch !== "function") throw bad("FACTORY", "is not a service binding ([[services]])");
  return env as unknown as HealthWorkerEnv;
}

export default {
  async scheduled(event: ScheduledEvent, raw: HealthWorkerEnv): Promise<void> {
    const env = checked(raw as unknown as Readonly<Record<string, unknown>>);
    const now = () => event.scheduledTime;
    const auth = new AppAuth(
      {
        appId: env.REVIEWER_APP_ID,
        installationId: env.REVIEWER_INSTALLATION_ID,
        privateKeyPem: async () => {
          const pem = await env.REVIEWER_APP_KEY.get().catch(() => null);
          if (typeof pem !== "string" || pem.trim() === "") throw new Error("binding REVIEWER_APP_KEY: the Secrets Store gave no key");
          return pem;
        },
      },
      { clock: { now } },
    );
    await checkHealth({
      factoryUrl: "https://factory",
      alertsRepo: env.ALERTS_REPO,
      mention: env.ALERTS_MENTION,
      botLogin: env.REVIEWER_BOT_LOGIN,
      auth,
      now,
      fetchFn: ((input: string, init?: RequestInit) => env.FACTORY.fetch(input, init)) as FetchFn,
    });
  },
};
