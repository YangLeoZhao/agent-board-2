// The server's replies (server/runner-api.ts, server/door-api.ts), checked before the runner reads
// them. A parser checks every field the runner uses: its type and shape, and,
// where the runner's own config has the answer, its value (the repository,
// the model, the heartbeat against the lease's lifetime). It throws on
// anything else, which the caller treats as "no answer". A field the runner
// never reads is not checked.

import type { Then } from "../core/door.ts";
import type { Config, HeartbeatReply, LeaseGrant, ProposalId, ReportReply, TicketId } from "../core/types.ts";
import { JOB_CAUSES, JOB_KINDS, REPORT_REFUSALS } from "../core/types.ts";

type Check = (v: unknown, path: string) => void;

function bad(path: string, what: string): never {
  throw new Error(`server reply: ${path} must be ${what}`);
}

function object(fields: Record<string, Check>): Check {
  return (v, path) => {
    if (typeof v !== "object" || v === null) bad(path, "an object");
    for (const [key, check] of Object.entries(fields)) check((v as Record<string, unknown>)[key], `${path}.${key}`);
  };
}

function nullable(check: Check): Check {
  return (v, path) => {
    if (v !== null) check(v, path);
  };
}

function oneOf(values: readonly string[]): Check {
  return (v, path) => {
    if (typeof v !== "string" || !values.includes(v)) bad(path, `one of ${values.join(", ")}`);
  };
}

function matches(re: RegExp, what: string): Check {
  return (v, path) => {
    if (typeof v !== "string" || !re.test(v)) bad(path, what);
  };
}

function int(min: number, max: number): Check {
  return (v, path) => {
    if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) bad(path, `an integer from ${min} to ${max}`);
  };
}

const positive = int(1, Number.MAX_SAFE_INTEGER);
// The longest period setTimeout keeps: anything longer fires at once.
const timerSeconds = int(1, Math.floor(0x7fffffff / 1000));

const boolean: Check = (v, path) => {
  if (typeof v !== "boolean") bad(path, "a boolean");
};
const isTrue: Check = (v, path) => {
  if (v !== true) bad(path, "true");
};
const string: Check = (v, path) => {
  if (typeof v !== "string") bad(path, "a string");
};
const text: Check = (v, path) => {
  if (typeof v !== "string" || v === "") bad(path, "a non-empty string");
};
const sha = matches(/^[0-9a-f]{40}$/, "a 40-character commit id");
// It goes into an HTTP header as it is.
const githubToken = matches(/^[\x21-\x7e]+$/, "printable ASCII without spaces");

// The context is data for the model, except a conflict's main_sha, which is merged.
const context: Check = (v, path) => {
  object({ cause: oneOf(JOB_CAUSES) })(v, path);
  if ((v as { cause: string }).cause === "conflict") sha((v as { main_sha: unknown }).main_sha, `${path}.main_sha`);
};

const github = object({ token: githubToken });

// The branch is the ticket's own, `factory/T<id>-<pr_gen>` (design §3.4), so a
// push can never land on main or outside refs/heads/.
const ticketBranch: Check = (v, path) => {
  const { ticket, branch } = v as { ticket: { id: number }; branch: unknown };
  if (typeof branch !== "string" || !new RegExp(`^factory/T${ticket.id}-[1-9]\\d*$`).test(branch)) {
    bad(`${path}.branch`, `factory/T${ticket.id}-<n>`);
  }
};

function lease(config: Config): Check {
  const inputs = object({
    ticket: object({ id: positive, title: string, body: string }),
    repo: oneOf([config.repo.name]),
    pr_number: nullable(positive),
    prompt: object({ file: text, hash: text }),
    model: oneOf(Object.keys(config.prices)),
    limits: object({ wall_s: timerSeconds, max_turns: positive, max_files: positive, max_bytes: positive }),
    context,
  });
  return object({
    job: positive,
    token: positive,
    kind: oneOf(JOB_KINDS),
    inputs: (v, path) => {
      inputs(v, path);
      ticketBranch(v, path);
    },
    head_at_lease: nullable(sha),
    main_sha: sha,
    github,
    heartbeat_s: int(1, config.timers.lease_ttl_s - 1),
  });
}

export function parseLeaseGrant(v: unknown, config: Config): LeaseGrant {
  lease(config)(v, "lease");
  return v as LeaseGrant;
}

export function parseHeartbeatReply(v: unknown): HeartbeatReply {
  object({ live: boolean })(v, "heartbeat");
  if ((v as { live: boolean }).live) object({ github: nullable(github) })(v, "heartbeat");
  return v as HeartbeatReply;
}

export function parseReportReply(v: unknown): ReportReply {
  object({ accepted: boolean })(v, "report");
  if (!(v as { accepted: boolean }).accepted) object({ reason: oneOf(REPORT_REFUSALS) })(v, "report");
  return v as ReportReply;
}

// An open proposal, as a checker reads it. Its words, and its parent's, are data for the model.
export interface OpenProposal {
  id: ProposalId;
  parent: { id: TicketId; title: string; body: string; park_reason: string | null };
  failure: { job: number | null; step: string; reason: string }[];
  proposal: { title: string; body: string; then: Then };
}

function listOf(check: Check): Check {
  return (v, path) => {
    if (!Array.isArray(v)) bad(path, "a list");
    v.forEach((x, i) => check(x, `${path}[${i}]`));
  };
}

const openProposals = object({
  proposals: listOf(object({
    id: positive,
    parent: object({ id: positive, title: string, body: string, park_reason: nullable(string) }),
    failure: listOf(object({ job: nullable(positive), step: string, reason: string })),
    proposal: object({ title: string, body: string, then: oneOf(["retry", "supersede"]) }),
  })),
});

export function parseProposals(v: unknown): OpenProposal[] {
  openProposals(v, "checks");
  return (v as { proposals: OpenProposal[] }).proposals;
}

export function parseAnswerReply(v: unknown): "pass" | "veto" {
  object({ recorded: isTrue, verdict: oneOf(["pass", "veto"]) })(v, "answer");
  return (v as { verdict: "pass" | "veto" }).verdict;
}
