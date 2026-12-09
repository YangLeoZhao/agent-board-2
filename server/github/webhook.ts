// GitHub webhook intake (issue #19): verifies X-Hub-Signature-256 and uses the
// payload ONLY to find which ticket/PR to re-observe (or whether main / alert issues
// moved). No field of any webhook payload ever reaches `step`.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Clock } from "../../core/ports.ts";
import type { TicketId, Ts } from "../../core/types.ts";
import { json } from "../http.ts";
import type { Sql } from "../sql.ts";

export interface WebhookConfig {
  readonly secret: string;
  readonly db: Sql;
  readonly clock: Clock;
  readonly defaultBranch?: string;
  readonly onTicketDue?: (ticketIds: readonly TicketId[], now: Ts) => void;
  readonly onMainPush?: () => void;
  readonly onIssues?: () => void;
}

export function signWebhook(body: string | Uint8Array, secret: string): string {
  const mac = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${mac}`;
}

export function verifyWebhookSignature(body: Uint8Array, signatureHeader: string | null, secret: string): boolean {
  if (signatureHeader === null || !signatureHeader.startsWith("sha256=")) return false;
  const givenHex = signatureHeader.slice(7);
  if (!/^[0-9a-f]{64}$/i.test(givenHex)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(givenHex, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

interface Hint {
  readonly prNumbers: Set<number>;
  readonly headShas: Set<string>;
  readonly mainPush: boolean;
  readonly issues: boolean;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function addPrList(list: unknown, out: Set<number>): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    const num = asObj(item)?.number;
    if (typeof num === "number" && Number.isSafeInteger(num) && num > 0) out.add(num);
  }
}

function extractHint(event: string, payload: Record<string, unknown>, defaultBranch: string): Hint {
  const prNumbers = new Set<number>();
  const headShas = new Set<string>();
  let mainPush = false;
  let issues = false;

  if (event === "pull_request" || event === "pull_request_review") {
    const pr = asObj(payload.pull_request);
    if (typeof pr?.number === "number" && Number.isSafeInteger(pr.number) && pr.number > 0) {
      prNumbers.add(pr.number);
    }
    const sha = asObj(pr?.head)?.sha;
    if (typeof sha === "string" && sha !== "") headShas.add(sha);
  } else if (event === "check_run") {
    const cr = asObj(payload.check_run);
    addPrList(cr?.pull_requests, prNumbers);
    if (typeof cr?.head_sha === "string" && cr.head_sha !== "") headShas.add(cr.head_sha);
  } else if (event === "check_suite") {
    const cs = asObj(payload.check_suite);
    addPrList(cs?.pull_requests, prNumbers);
    if (typeof cs?.head_sha === "string" && cs.head_sha !== "") headShas.add(cs.head_sha);
  } else if (event === "status") {
    if (typeof payload.sha === "string" && payload.sha !== "") headShas.add(payload.sha);
  } else if (event === "push") {
    if (payload.ref === `refs/heads/${defaultBranch}`) mainPush = true;
  } else if (event === "issues") {
    issues = true;
  }

  return { prNumbers, headShas, mainPush, issues };
}

export async function handleWebhook(req: Request, cfg: WebhookConfig): Promise<Response> {
  if (req.method !== "POST") return json(405, { error: "method not allowed" });
  const raw = new Uint8Array(await req.arrayBuffer());
  if (!verifyWebhookSignature(raw, req.headers.get("x-hub-signature-256"), cfg.secret)) {
    return json(401, { error: "invalid webhook signature" });
  }
  const event = req.headers.get("x-github-event");
  if (!event) return json(400, { error: "missing X-GitHub-Event" });

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return json(400, { error: "body is not JSON" });
  }
  const payload = asObj(parsed);
  if (payload === null) return json(400, { error: "body is not an object" });

  const hint = extractHint(event, payload, cfg.defaultBranch ?? "main");
  const now = cfg.clock.now();
  const matched = new Set<TicketId>();

  for (const pr of hint.prNumbers) {
    for (const r of cfg.db.exec("SELECT id FROM tickets WHERE pr = 'open' AND pr_number = ?", [pr])) {
      matched.add(r.id as TicketId);
    }
  }
  for (const sha of hint.headShas) {
    for (const r of cfg.db.exec("SELECT id FROM tickets WHERE pr = 'open' AND head_sha = ?", [sha])) {
      matched.add(r.id as TicketId);
    }
  }

  const ids = [...matched];
  if (ids.length > 0) {
    for (const id of ids) {
      cfg.db.exec("UPDATE tickets SET observe_due = ? WHERE id = ?", [now, id]);
    }
    cfg.onTicketDue?.(ids, now);
  }
  if (hint.mainPush) cfg.onMainPush?.();
  if (hint.issues) cfg.onIssues?.();

  return json(200, { ok: true, matched: ids.length });
}
