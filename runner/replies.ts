// The server's three replies (design §7.2), checked before the runner reads
// them. A parser checks every field the runner uses and throws on anything
// else, which the caller treats as "no answer". A field the runner never reads
// is not checked.

import type { HeartbeatReply, LeaseGrant, ReportReply } from "../core/types.ts";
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

const positive: Check = (v, path) => {
  if (!Number.isSafeInteger(v) || (v as number) < 1) bad(path, "a positive integer");
};
// A period in seconds, which need not be whole.
const seconds: Check = (v, path) => {
  if (!(typeof v === "number" && v > 0)) bad(path, "a positive number");
};
const boolean: Check = (v, path) => {
  if (typeof v !== "boolean") bad(path, "a boolean");
};
const string: Check = (v, path) => {
  if (typeof v !== "string") bad(path, "a string");
};
const text: Check = (v, path) => {
  if (typeof v !== "string" || v === "") bad(path, "a non-empty string");
};
const sha = matches(/^[0-9a-f]{40}$/, "a 40-character commit id");
const repo = matches(/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[\w.-]+$/, `"owner/name"`);

// A name git reads as a branch under refs/heads/: every part starts with a
// letter, digit or underscore, so none is empty, hidden or an option, and no
// part has `..` or ends the way git refuses.
const branchPart = (p: string) => /^\w[\w.-]*$/.test(p) && !p.includes("..") && !p.endsWith(".") && !p.endsWith(".lock");
const branch: Check = (v, path) => {
  if (typeof v !== "string" || !v.split("/").every(branchPart)) bad(path, "a branch name");
};

// The context is data for the model, except a conflict's main_sha, which is merged.
const context: Check = (v, path) => {
  object({ cause: oneOf(JOB_CAUSES) })(v, path);
  if ((v as { cause: string }).cause === "conflict") sha((v as { main_sha: unknown }).main_sha, `${path}.main_sha`);
};

const github = object({ token: text });

const lease = object({
  job: positive,
  token: positive,
  kind: oneOf(JOB_KINDS),
  inputs: object({
    ticket: object({ id: positive, title: string, body: string }),
    repo,
    branch,
    pr_number: nullable(positive),
    prompt: object({ file: text, hash: text }),
    model: text,
    limits: object({ wall_s: positive, max_turns: positive, max_files: positive, max_bytes: positive }),
    context,
  }),
  head_at_lease: nullable(sha),
  main_sha: sha,
  github,
  heartbeat_s: seconds,
});

export function parseLeaseGrant(v: unknown): LeaseGrant {
  lease(v, "lease");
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
