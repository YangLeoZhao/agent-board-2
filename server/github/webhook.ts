// GitHub webhook intake (issue #19 / build 12).
//
// Security invariant:
//   - Every delivery is authenticated by HMAC-SHA256 (`X-Hub-Signature-256`) using
//     constant-time comparison over the bounded raw request bytes BEFORE any JSON parsing
//     or database access.
//   - Deliveries for another repository (`repository.full_name !== repoFullName`) are ignored (202).
//   - The payload is NEVER trusted as state and NEVER passed to `step`: it is used solely
//     to find which open ticket(s) (by PR number or head SHA) should be observed now,
//     setting `tickets.observe_due = clock.now()`, plus invoking optional callbacks for
//     default-branch `push` and `issues` events.
//   - `X-GitHub-Delivery` replays are intentionally not deduplicated: a replay costs at
//     most one extra observation read and changes no ticket state.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Clock } from "../../core/ports.ts";
import type { TicketId, Ts } from "../../core/types.ts";
import type { Sql } from "../sql.ts";

export const MAX_WEBHOOK_BYTES = 25 * 1024 * 1024; // GitHub's 25 MB webhook payload cap

export interface WebhookConfig {
  readonly secret: string;
  readonly repoFullName: string; // e.g. "owner/repo"
  readonly alertsRepoFullName?: string; // e.g. "owner/alerts-repo" for alert `issues` deliveries
  readonly db: Sql;
  readonly clock: Clock;
  readonly defaultBranch?: string;
  readonly maxBodyBytes?: number;
  readonly onTicketDue?: (ticketIds: readonly TicketId[], now: Ts) => void;
  readonly onMainPush?: () => void;
  readonly onIssues?: () => void;
}

const SIG_PREFIX = "sha256=";
const HEX64 = /^[0-9a-f]{64}$/i;

export function signWebhook(body: string | Uint8Array, secret: string): string {
  const mac = createHmac("sha256", secret).update(body).digest("hex");
  return `${SIG_PREFIX}${mac}`;
}

export function verifyWebhookSignature(
  body: Uint8Array,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith(SIG_PREFIX)) return false;
  const hex = signatureHeader.slice(SIG_PREFIX.length);
  if (!HEX64.test(hex)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const actual = Buffer.from(hex, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

interface WebhookHint {
  readonly prNumbers: readonly number[];
  readonly shas: readonly string[];
  readonly mainPush: boolean;
  readonly issues: boolean;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

function asSha(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function extractHint(event: string, payload: Record<string, unknown>, defaultBranch: string): WebhookHint {
  const prs = new Set<number>();
  const shas = new Set<string>();
  let mainPush = false;
  let issues = false;

  if (event === "pull_request" || event === "pull_request_review") {
    const pr = asObj(payload.pull_request);
    const num = asNum(pr?.number);
    if (num !== null) prs.add(num);
    const head = asObj(pr?.head);
    const sha = asSha(head?.sha);
    if (sha !== null) shas.add(sha);
  } else if (event === "check_run" || event === "check_suite") {
    const item = asObj(payload[event]);
    const sha = asSha(item?.head_sha);
    if (sha !== null) shas.add(sha);
    if (Array.isArray(item?.pull_requests)) {
      for (const p of item.pull_requests) {
        const num = asNum(asObj(p)?.number);
        if (num !== null) prs.add(num);
      }
    }
  } else if (event === "status") {
    const sha = asSha(payload.sha);
    if (sha !== null) shas.add(sha);
  } else if (event === "push") {
    if (payload.ref === `refs/heads/${defaultBranch}`) mainPush = true;
  } else if (event === "issues") {
    issues = true;
  }

  return { prNumbers: [...prs], shas: [...shas], mainPush, issues };
}

async function readBoundedBody(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const cl = req.headers.get("content-length");
  if (cl !== null) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }
  if (req.body === null) {
    const buf = new Uint8Array(await req.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function handleWebhook(req: Request, cfg: WebhookConfig): Promise<Response> {
  if (req.method !== "POST") {
    return Response.json({ error: "method not allowed" }, { status: 405 });
  }
  const maxBytes = cfg.maxBodyBytes ?? MAX_WEBHOOK_BYTES;
  const rawBytes = await readBoundedBody(req, maxBytes);
  if (rawBytes === null) {
    return Response.json({ error: "payload too large" }, { status: 413 });
  }
  const sig = req.headers.get("x-hub-signature-256");
  if (!verifyWebhookSignature(rawBytes, sig, cfg.secret)) {
    return Response.json({ error: "invalid signature" }, { status: 401 });
  }

  const event = req.headers.get("x-github-event");
  if (!event) {
    return Response.json({ error: "missing X-GitHub-Event" }, { status: 400 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }
  const payload = asObj(parsed);
  if (payload === null) {
    return Response.json({ error: "expected json object" }, { status: 400 });
  }

  // Filter out deliveries missing `repository.full_name` or belonging to other repositories.
  // `issues` deliveries from `alertsRepoFullName` are accepted solely to trigger `onIssues`.
  const repoObj = asObj(payload.repository);
  const fullName = typeof repoObj?.full_name === "string" ? repoObj.full_name : null;
  if (fullName === null) {
    return Response.json({ ok: true, ignored: "repository" }, { status: 202 });
  }
  const lower = fullName.toLowerCase();
  const isTargetRepo = lower === cfg.repoFullName.toLowerCase();
  const isAlertsRepo = cfg.alertsRepoFullName !== undefined && lower === cfg.alertsRepoFullName.toLowerCase();
  if (!isTargetRepo) {
    if (isAlertsRepo && event === "issues") {
      cfg.onIssues?.();
      return Response.json({ ok: true, matched: 0 }, { status: 200 });
    }
    return Response.json({ ok: true, ignored: "repository" }, { status: 202 });
  }

  const hint = extractHint(event, payload, cfg.defaultBranch ?? "main");
  const now = cfg.clock.now();
  const matched = new Set<TicketId>();

  try {
    for (const pr of hint.prNumbers) {
      for (const row of cfg.db.exec(
        "SELECT id FROM tickets WHERE pr = 'open' AND pr_number = ?",
        [pr],
      )) {
        if (typeof row.id === "number") matched.add(row.id);
      }
    }
    for (const sha of hint.shas) {
      for (const row of cfg.db.exec(
        "SELECT id FROM tickets WHERE pr = 'open' AND head_sha = ?",
        [sha],
      )) {
        if (typeof row.id === "number") matched.add(row.id);
      }
    }

    for (const id of matched) {
      cfg.db.exec("UPDATE tickets SET observe_due = ? WHERE id = ?", [now, id]);
    }
  } catch {
    return Response.json({ error: "internal error" }, { status: 500 });
  }

  if (matched.size > 0) cfg.onTicketDue?.([...matched], now);
  if (hint.mainPush) cfg.onMainPush?.();
  if (hint.issues) cfg.onIssues?.();

  return Response.json({ ok: true, matched: matched.size }, { status: 200 });
}
