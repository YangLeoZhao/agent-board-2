// AlertPort implemented with GitHub issues in `alerts.repo` (design §3.12).
// Uses the reviewer App (Issues write permission).
//
// - Raise (`issue_number === null`, `resolved_seq === null`): searches open issues
//   titled `ALERT: <class> <subject>`; if one already exists, comments on it instead
//   of opening a duplicate, otherwise opens one mentioning `alerts.mention`.
// - Repeat (`issue_number !== null`, `resolved_seq === null`): posts a comment
//   mentioning `alerts.mention`.
// - Resolve (`resolved_seq !== null`): comments that the fault is resolved and closes
//   the issue.
// - Acknowledgement (`isClosed(issue_number)`): reads only whether the issue is closed;
//   no comments, labels, or reactions are inspected.
//
// Every HTTP call runs through AppAuth (60s AbortSignal.timeout).
import type { AlertPort } from "../../core/ports.ts";
import { FAULT_CLASSES, type FaultRow } from "../../core/types.ts";
import { attemptsFromJson, formatAttemptLine, formatAttemptsMarkdown } from "../diagnose.ts";
import { boundAccountNote, faultAction } from "../faults.ts";
import { isOwnIssue, normalizeMention, splitRepo, type GitHubIssue } from "./alert-helpers.ts";
import { AppAuth, GitHubApiError } from "./auth.ts";

export interface GitHubAlertsConfig {
  readonly auth: AppAuth;
  readonly repo: string; // "owner/repo" (alerts.repo)
  readonly mention: string; // e.g. "@YangLeoZhao" or "YangLeoZhao"
  readonly botLogin: string; // reviewer App bot login (e.g. "agent-board-reviewer[bot]")
}

// Structured code/ID keys allowed in alert issue bodies. No model free text is ever
// included except `model-account`'s `note`, which is rendered separately as a quote.
const STRUCTURED_KEYS: readonly string[] = [
  "ticket",
  "parent",
  "fix",
  "doctor",
  "proposal",
  "cause",
  "reason",
  "invariant",
  "event",
  "job",
  "runner",
  "effect",
  "kind",
  "code",
  "pr",
  "merge_sha",
  "phase",
  "runner_config_hash",
  "server_config_hash",
  "job_config_hash",
  "runner_protocol",
  "server_protocol",
  "runner_version",
  "server_commit",
  "error",
  "ms",
  "rows_read",
  "statement",
  "waiting",
];

export function alertTitle(fault: Pick<FaultRow, "class" | "subject">): string {
  return `ALERT: ${fault.class} ${fault.subject}`;
}

function formatStructuredDetail(detail: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const key of STRUCTURED_KEYS) {
    const val = detail[key];
    if (val === undefined || val === null) continue;
    if (typeof val === "number" || typeof val === "boolean" || typeof val === "string") {
      lines.push(`- ${key}: \`${String(val).replace(/[\r\n`]/g, " ")}\``);
    }
  }
  return lines;
}

// Wrap untrusted model-account text in a fenced code block whose fence is longer than
// any backtick run in the note, so @mentions, #refs, links, and HTML stay inert.
function quoteNote(note: string): string {
  const normalized = note.replace(/\r\n?/g, "\n");
  let maxTicks = 2;
  for (const m of normalized.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  return `${fence}text\n${normalized}\n${fence}`;
}

export function formatFaultBody(fault: FaultRow, mention: string): string {
  const detail = (fault.detail && typeof fault.detail === "object" && !Array.isArray(fault.detail)
    ? fault.detail
    : {}) as Record<string, unknown>;
  const lines: string[] = [];
  const ping = normalizeMention(mention);
  if (ping) lines.push(ping, "");
  lines.push(
    `Fault \`#${fault.id}\``,
    `- class: \`${fault.class}\``,
    `- subject: \`${fault.subject}\``,
    `- raised_seq: \`${fault.raised_seq}\``,
    ...formatStructuredDetail(detail),
  );
  if (fault.class === "parked" && (detail.reason === "budget-env" || detail.reason === "budget-work")) {
    const attempts = attemptsFromJson(detail.attempts);
    if (attempts.length > 0) {
      lines.push("", formatAttemptsMarkdown(attempts));
    }
  }
  if (fault.class === "builds-failing" && Array.isArray(detail.tickets)) {
    lines.push("", "Last failed attempt of each ticket:");
    for (const t of detail.tickets as Record<string, unknown>[]) {
      if (t === null || typeof t !== "object" || !Number.isSafeInteger(t.ticket)) continue;
      const a = attemptsFromJson(t.attempts)[0];
      lines.push(a === undefined ? `- T${t.ticket}: no attempt recorded` : `- T${t.ticket}: ${formatAttemptLine(a, true).slice(2)}`);
    }
  }
  if (fault.class === "model-account") {
    const note = boundAccountNote(typeof detail.note === "string" ? detail.note : null);
    if (note !== null) {
      lines.push("", "Model account note (quoted):", quoteNote(note));
    }
  }
  const action = faultAction(fault);
  if (action !== null) lines.push("", action);
  lines.push("", "Close this issue to acknowledge the alert.");
  return lines.join("\n");
}

export function formatRepeatComment(fault: FaultRow, mention: string): string {
  const ping = normalizeMention(mention);
  const head = ping ? `${ping} ` : "";
  return `${head}Alert still active for \`${fault.class}\` \`${fault.subject}\` (fault \`#${fault.id}\`, alert #${fault.notify_count + 1}). Close this issue to acknowledge.`;
}

export function formatResolveComment(fault: FaultRow): string {
  return `Resolved at event \`#${fault.resolved_seq}\` for \`${fault.class}\` \`${fault.subject}\` (fault \`#${fault.id}\`). Closing alert issue.`;
}

export class GitHubAlerts implements AlertPort {
  private readonly auth: AppAuth;
  private readonly owner: string;
  private readonly repo: string;
  private readonly mention: string;
  private readonly botLogin: string;

  constructor(config: GitHubAlertsConfig) {
    this.auth = config.auth;
    [this.owner, this.repo] = splitRepo(config.repo);
    this.mention = config.mention;
    if (typeof config.botLogin !== "string" || config.botLogin.trim() === "") {
      throw new Error("GitHubAlertsConfig.botLogin must be non-empty");
    }
    this.botLogin = config.botLogin;
  }

  private repoPath(suffix: string): string {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  // The open issues this App opened (callers still filter with isOwnIssue).
  private async openOwnIssues(): Promise<GitHubIssue[]> {
    return this.auth.paginate<GitHubIssue>(this.repoPath(`/issues?state=open&per_page=100&creator=${encodeURIComponent(this.botLogin)}`));
  }

  private async findOpenIssueByTitle(title: string): Promise<number | null> {
    const issues = await this.openOwnIssues();
    const match = issues.find((i) => isOwnIssue(i, title, this.botLogin));
    return match ? match.number : null;
  }

  private async comment(issueNumber: number, body: string): Promise<void> {
    await this.auth.call(
      "POST",
      this.repoPath(`/issues/${issueNumber}/comments`),
      { body },
      [201],
    );
  }

  private async close(issueNumber: number): Promise<void> {
    await this.auth.call(
      "PATCH",
      this.repoPath(`/issues/${issueNumber}`),
      { state: "closed" },
      [200],
    );
  }

  async notify(fault: FaultRow): Promise<{ issue_number: number | null }> {
    const title = alertTitle(fault);

    if (fault.resolved_seq !== null) {
      const issueNumber = fault.issue_number ?? (await this.findOpenIssueByTitle(title));
      if (issueNumber === null) {
        // Fault resolved before any issue was opened: do not open/ping for a resolved fault.
        return { issue_number: null };
      }
      if (await this.isClosed(issueNumber)) {
        // Already closed (by owner ack or an earlier resolve): no-op.
        return { issue_number: issueNumber };
      }
      await this.comment(issueNumber, formatResolveComment(fault));
      await this.close(issueNumber);
      return { issue_number: issueNumber };
    }

    if (fault.issue_number !== null) {
      await this.comment(fault.issue_number, formatRepeatComment(fault, this.mention));
      return { issue_number: fault.issue_number };
    }

    const existing = await this.findOpenIssueByTitle(title);
    if (existing !== null) {
      await this.comment(existing, formatRepeatComment(fault, this.mention));
      return { issue_number: existing };
    }

    const created = await this.auth.call<GitHubIssue>(
      "POST",
      this.repoPath("/issues"),
      { title, body: formatFaultBody(fault, this.mention) },
      [201],
    );
    return { issue_number: created.number };
  }

  // For an import (server/import.ts RecoveryReads): the open alert issues this App opened.
  async openAlerts(): Promise<{ number: number; title: string }[]> {
    const issues = await this.openOwnIssues();
    // Only titles a fault's notify adopts (alertTitle): not the watchdog's "ALERT: factory down".
    const adoptable = (t: string) => FAULT_CLASSES.some((c) => t.startsWith(`ALERT: ${c} `));
    return issues.filter((i) => isOwnIssue(i, i.title, this.botLogin) && adoptable(i.title)).map((i) => ({ number: i.number, title: i.title }));
  }

  async isClosed(issue_number: number): Promise<boolean> {
    const path = this.repoPath(`/issues/${issue_number}`);
    const res = await this.auth.request<GitHubIssue>("GET", path);
    // Deleted or transferred alert issues return 404/410; treat as closed so the sweep stops retrying.
    if (res.status === 404 || res.status === 410) return true;
    if (res.status !== 200) throw new GitHubApiError("GET", path, res.status);
    if (typeof res.body?.state !== "string") {
      throw new GitHubApiError("GET", path, 200, "missing issue state");
    }
    return res.body.state === "closed";
  }
}
