// Separate scheduled health-check Worker (design §3.12, issue #24).
// Shares ONLY GitHub App sign-in (`server/github/auth.ts`) with the factory server
// and nothing else. Runs every 5 minutes, reads `GET /healthz` (`factory.tick_at`),
// keeps one `ALERT: factory down` issue open while `tick_at` is more than 5 minutes
// old (or `/healthz` fails), and closes it when `tick_at` is fresh again.
import { AppAuth } from "./github/auth.ts";

export type FetchFn = typeof fetch;

export const HEALTH_ALERT_TITLE = "ALERT: factory down";
export const DEFAULT_STALE_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60_000;

export interface HealthCheckConfig {
  readonly factoryUrl: string; // e.g. "https://factory.example.com"
  readonly alertsRepo: string; // "owner/repo"
  readonly mention: string;
  readonly botLogin: string; // reviewer App bot login (e.g. "agent-board-reviewer[bot]")
  readonly auth: AppAuth;
  readonly now: () => number;
  readonly staleMs?: number;
  readonly accessHeaders?: { readonly clientId: string; readonly clientSecret: string };
  readonly fetchFn?: FetchFn;
}

export interface HealthCheckResult {
  readonly status: "up" | "down";
  readonly action: "ok" | "opened" | "already-open" | "acked" | "closed";
  readonly issue_number: number | null;
  readonly reason?: string;
}

interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly state?: string;
  readonly closed_at?: string | null;
  readonly pull_request?: unknown;
  readonly user?: { readonly login?: string; readonly type?: string } | null;
}

function isOwnAlert(i: GitHubIssue, botLogin: string): boolean {
  return i.pull_request === undefined && i.title === HEALTH_ALERT_TITLE && i.user?.login === botLogin;
}

function splitRepo(repo: string): [string, string] {
  const parts = repo.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`alertsRepo must be "owner/repo", got ${JSON.stringify(repo)}`);
  }
  return [parts[0], parts[1]];
}

function normalizeMention(mention: string): string {
  const trimmed = mention.trim();
  if (trimmed === "") return "";
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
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
  const [owner, repo] = splitRepo(cfg.alertsRepo);
  const repoPath = (suffix: string) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
  const staleMs = cfg.staleMs ?? DEFAULT_STALE_MS;
  const fetchFn = cfg.fetchFn ?? fetch;
  const now = cfg.now();
  if (typeof cfg.botLogin !== "string" || cfg.botLogin.trim() === "") {
    throw new Error("HealthCheckConfig.botLogin must be non-empty");
  }
  const creator = `&creator=${encodeURIComponent(cfg.botLogin)}`;

  const probe = await probeFactory(cfg.factoryUrl, now, staleMs, fetchFn, cfg.accessHeaders);
  const openIssues = await cfg.auth.paginate<GitHubIssue>(
    repoPath(`/issues?state=open&per_page=100${creator}`),
    (body) => (Array.isArray(body) ? (body as GitHubIssue[]) : []),
  );
  const existing = openIssues.find((i) => isOwnAlert(i, cfg.botLogin));

  if (!probe.ok) {
    if (existing !== undefined) {
      return { status: "down", action: "already-open", issue_number: existing.number, reason: probe.reason };
    }
    // If the owner already closed an alert for this same stale-tick_at outage, do not reopen every 5 min.
    if (probe.tickAt !== null) {
      const closedIssues = await cfg.auth.paginate<GitHubIssue>(
        repoPath(`/issues?state=closed&per_page=100${creator}`),
        (body) => (Array.isArray(body) ? (body as GitHubIssue[]) : []),
      );
      const acked = closedIssues.find((i) => {
        if (!isOwnAlert(i, cfg.botLogin) || typeof i.closed_at !== "string") return false;
        const closedMs = Date.parse(i.closed_at);
        // Recovery closes only happen while tick_at is still fresh (closedMs <= tickAt + staleMs);
        // an owner closing an outage alert always happens after the outage started (> tickAt + staleMs).
        return Number.isFinite(closedMs) && closedMs > probe.tickAt! + staleMs;
      });
      if (acked !== undefined) {
        return { status: "down", action: "acked", issue_number: acked.number, reason: probe.reason };
      }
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
      { title: HEALTH_ALERT_TITLE, body },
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
      { state: "closed" },
      [200],
    );
    return { status: "up", action: "closed", issue_number: existing.number };
  }

  return { status: "up", action: "ok", issue_number: null };
}

export interface HealthWorkerEnv {
  readonly FACTORY_URL: string;
  readonly ALERTS_REPO: string;
  readonly ALERTS_MENTION: string;
  readonly REVIEWER_APP_ID: string;
  readonly REVIEWER_INSTALLATION_ID: string;
  readonly REVIEWER_PRIVATE_KEY_PEM: string;
  readonly REVIEWER_BOT_LOGIN: string;
  readonly CF_ACCESS_CLIENT_ID?: string;
  readonly CF_ACCESS_CLIENT_SECRET?: string;
}

export interface ScheduledEvent {
  readonly scheduledTime: number;
}

export default {
  async scheduled(event: ScheduledEvent, env: HealthWorkerEnv): Promise<void> {
    const now = () => event.scheduledTime;
    const auth = new AppAuth(
      {
        appId: env.REVIEWER_APP_ID,
        installationId: env.REVIEWER_INSTALLATION_ID,
        privateKeyPem: env.REVIEWER_PRIVATE_KEY_PEM,
      },
      { clock: { now } },
    );
    await checkHealth({
      factoryUrl: env.FACTORY_URL,
      alertsRepo: env.ALERTS_REPO,
      mention: env.ALERTS_MENTION,
      botLogin: env.REVIEWER_BOT_LOGIN,
      auth,
      now,
      ...(env.CF_ACCESS_CLIENT_ID !== undefined && env.CF_ACCESS_CLIENT_SECRET !== undefined
        ? { accessHeaders: { clientId: env.CF_ACCESS_CLIENT_ID, clientSecret: env.CF_ACCESS_CLIENT_SECRET } }
        : {}),
    });
  },
};
