// Shared shapes, transcribed from research/v2-tech-design.md §3, §4.2, §4.3, §7.2.
// Types only. No behaviour.

export type Sha = string;
export type Hash = string;
export type Ts = number;
export type Seq = number;
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// Enums. The ones with a CHECK in design §8 must equal it (test/enums.test.ts).
export const HALT_REASONS = ['owner', 'baseline', 'invariant'] as const;
export type HaltReason = (typeof HALT_REASONS)[number];

export const BASELINES = ['unknown', 'probing', 'green', 'red'] as const;
export type Baseline = (typeof BASELINES)[number];

export const PHASES = [
  'idle', 'build', 'ci', 'review', 'owner', 'queued',
  'merge', 'merging', 'merged', 'hold', 'parked',
] as const;
export type Phase = (typeof PHASES)[number];

export const TICKET_PARK_REASONS = ['budget-work', 'budget-env', 'pr-closed', 'merged-outside'] as const;
export type TicketParkReason = (typeof TICKET_PARK_REASONS)[number];

export const PR_STATES = ['none', 'open', 'closed'] as const;
export type PrState = (typeof PR_STATES)[number];

export const CI_STATES = ['none', 'pending', 'pass', 'fail', 'error'] as const;
export type CiState = (typeof CI_STATES)[number];

export const JOB_KINDS = ['build', 'review'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const JOB_CAUSES = [
  'approve', 'review-changes', 'ci-failed', 'conflict',
  'build-failed', 'no-change', 'ci-passed',
] as const;
export type JobCause = (typeof JOB_CAUSES)[number];

export const JOB_STATES = ['queued', 'leased', 'succeeded', 'parked'] as const;
export type JobState = (typeof JOB_STATES)[number];

export const JOB_PARK_REASONS = ['budget-env', 'cancelled'] as const;
export type JobParkReason = (typeof JOB_PARK_REASONS)[number];

export const JOB_OUTCOMES = ['pushed', 'no-change', 'model-failed', 'approve', 'changes'] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

export const EFFECT_KINDS = ['MergePr', 'UpdateBranch', 'RerunCi', 'ProbeMain', 'Notify', 'PostStatus'] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];

export const EFFECT_STATES = ['pending', 'running', 'done', 'failed', 'dropped'] as const;
export type EffectState = (typeof EFFECT_STATES)[number];

// Not CHECKed in the schema: §3.10 (rejected), §3.12 (fault class), §3.7 (results), §3.8.
export const REJECTIONS = ['stale-token', 'not-enabled', 'invalid', 'duplicate'] as const;
export type Rejection = (typeof REJECTIONS)[number];

export const FAULT_CLASSES = [
  'parked', 'halted', 'invariant', 'wait-owner', 'wait-approve',
  'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck',
] as const;
export type FaultClass = (typeof FAULT_CLASSES)[number];

export const BUILD_FAILED_STEPS = ['clone', 'model', 'account', 'push'] as const;
export type BuildFailedStep = (typeof BUILD_FAILED_STEPS)[number];

export const REVIEW_FAILED_STEPS = ['clone', 'model', 'account'] as const;
export type ReviewFailedStep = (typeof REVIEW_FAILED_STEPS)[number];

export const VERDICTS = ['approve', 'changes'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const OBSERVED_PR_STATES = ['open', 'closed'] as const;
export type ObservedPrState = (typeof OBSERVED_PR_STATES)[number];

export const OBSERVED_CI_STATES = ['pending', 'pass', 'fail', 'error'] as const;
export type ObservedCiState = (typeof OBSERVED_CI_STATES)[number];

export const BRANCH_OUTCOMES = ['updated', 'conflict', 'error'] as const;
export type BranchOutcome = (typeof BRANCH_OUTCOMES)[number];

export const MERGE_OUTCOMES = ['merged', 'refused', 'error'] as const;
export type MergeOutcome = (typeof MERGE_OUTCOMES)[number];

export const REPORT_REFUSALS = ['stale-token', 'invalid', 'duplicate'] as const;
export type ReportRefusal = (typeof REPORT_REFUSALS)[number];

// §3.1 Factory
export interface FactoryRow {
  halted: boolean;
  halt_reason: HaltReason | null;
  halt_seq: Seq | null;
  main_sha: Sha | null;
  main_seen_at: Ts | null;
  baseline_sha: Sha | null;
  baseline: Baseline;
  next_token: number;
  config_hash: Hash;
  tick_at: Ts;
}

// §3.2 Ticket. merge_rec is {tested, reviewed, owner, approved}.
export interface MergeRec {
  tested: boolean;
  reviewed: boolean;
  owner: boolean;
  approved: boolean;
}

export interface TicketRow {
  id: number;
  title: string;
  body: string;
  spec_hash: Hash;
  version: number;
  created_seq: Seq;
  archived: boolean;

  phase: Phase;
  phase_seq: Seq;
  park_reason: TicketParkReason | null;
  job_id: number | null;
  job_fresh: boolean;
  slot: boolean;
  queued_seq: Seq | null;
  effect_id: number | null;

  approved: boolean;
  approved_hash: Hash | null;
  approval_no: number;
  approved_by: string | null;
  approved_seq: Seq | null;
  max_work: number;
  max_env: number;
  work_used: number;
  env_used: number;

  pr: PrState;
  pr_number: number | null;
  pr_gen: number;
  branch: string | null;
  head_sha: Sha | null;
  up_to_date: boolean;
  diff_fp: Hash | null;
  owner_lane: boolean;
  owner_ok: boolean;
  owner_review_sha: Sha | null;
  observed_at: Ts | null;
  observe_due: Ts | null;

  ci: CiState;
  ci_retried: boolean;
  ci_since: Ts | null;
  ci_seen: number[] | null;
  rev_ok: boolean;
  rev_at: number;
  rev_fp: Hash | null;
  rev_job_id: number | null;
  pinned: boolean;
  pinned_sha: Sha | null;
  merge_sha: Sha | null;
  merge_rec: MergeRec | null;
}

// §3.7 Result
export interface Usage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  turns: number;
}

export interface BuildResult {
  pushed: Sha | null;
  pr_number: number | null;
  failed_step: BuildFailedStep | null;
  note: string | null;
  usage: Usage | null;
}

export interface Finding {
  path: string;
  line: number;
  text: string;
}

export interface ReviewResult {
  sha: Sha;
  verdict: Verdict | null;
  findings: Finding[];
  failed_step: ReviewFailedStep | null;
  note: string | null;
  usage: Usage | null;
}

// §3.4 Job. `context` is data for the model and never decides anything.
export interface JobContext {
  cause: JobCause;
  [key: string]: Json;
}

export interface JobInputs {
  ticket: { id: number; title: string; body: string; spec_hash: Hash };
  repo: string;
  branch: string;
  pr_number: number | null;
  prompt: { file: string; hash: Hash };
  model: string;
  limits: { wall_s: number; max_turns: number; max_files: number; max_bytes: number };
  context: JobContext;
  config_hash: Hash;
}

export interface JobRow {
  id: number;
  ticket_id: number;
  kind: JobKind;
  approval_no: number;
  cause: JobCause;
  inputs: JobInputs;
  state: JobState;
  park_reason: JobParkReason | null;
  gen: number;
  max_gen: number;
  token: number | null;
  runner_id: number | null;
  leased_at: Ts | null;
  expires_at: Ts | null;
  head_at_lease: Sha | null;
  result: BuildResult | ReviewResult | null;
  outcome: JobOutcome | null;
  usage: Usage | null;
  created_seq: Seq;
  settled_seq: Seq | null;
}

// §3.6 Runner
export interface RunnerRow {
  id: number;
  name: string;
  token_hash: Hash;
  enabled: boolean;
  last_seen_at: Ts | null;
  limited: boolean;
  limited_since: Ts | null;
  version: string | null;
}

// §3.8 Observation
export interface CiReading {
  sha: Sha;
  state: ObservedCiState;
  runs: number[];
}

export interface OwnerReview {
  state: string;
  sha: Sha;
  fp: Hash;
}

export interface Observation {
  pr_number: number;
  state: ObservedPrState;
  merged: boolean;
  merge_sha: Sha | null;
  base_ref: string;
  head_sha: Sha;
  main_sha: Sha;
  behind_by: number;
  diff_fp: Hash | null;
  files: string[];
  owner_lane: boolean;
  owner_review: OwnerReview | null;
  ci: CiReading;
}

// §4.2 Event catalogue: kind and payload. `actor` and `dedup` live on EventRow.
export const EVENT_KINDS = [
  'TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed',
  'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled',
  'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported',
  'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved',
  'PrObserved', 'MainObserved',
  'BranchAnswered', 'MergeAnswered', 'EffectFailed',
  'InvariantViolated',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export type FactoryEvent =
  | { kind: 'TicketCreated'; payload: { title: string; body: string } }
  | { kind: 'TicketEdited'; payload: { ticket: number; version: number; title: string; body: string } }
  | { kind: 'Approved'; payload: { ticket: number; spec_hash: Hash } }
  | { kind: 'Stopped'; payload: { ticket: number } }
  | { kind: 'Halted'; payload: { reason: HaltReason; note?: string } }
  | { kind: 'Resumed'; payload: Record<string, never> }
  | { kind: 'TicketArchived'; payload: { ticket: number } }
  | { kind: 'FaultAcked'; payload: { fault: number } }
  | { kind: 'RunnerRegistered'; payload: { name: string } }
  | { kind: 'RunnerDisabled'; payload: { runner: number } }
  | { kind: 'LeaseGranted'; payload: { job: number; runner: number; token: number; head_at_lease: Sha | null } }
  | { kind: 'RunnerLimited'; payload: { runner: number } }
  | { kind: 'RunnerRecovered'; payload: { runner: number } }
  | { kind: 'JobReported'; payload: { job: number; token: number; result: BuildResult | ReviewResult; observation?: Observation } }
  | { kind: 'LeaseExpired'; payload: { job: number; token: number } }
  | { kind: 'CiTimedOut'; payload: { ticket: number; head_sha: Sha } }
  | { kind: 'FaultRaised'; payload: { fault: number } }
  | { kind: 'FaultResolved'; payload: { fault: number } }
  | { kind: 'PrObserved'; payload: Observation }
  | { kind: 'MainObserved'; payload: { main_sha: Sha; ci: CiReading } }
  | { kind: 'BranchAnswered'; payload: { ticket: number; outcome: BranchOutcome; sha?: Sha; observation: Observation } }
  | { kind: 'MergeAnswered'; payload: { ticket: number; outcome: MergeOutcome; merge_sha?: Sha; observation?: Observation } }
  | { kind: 'EffectFailed'; payload: { effect: number; kind: EffectKind; code: string } }
  | { kind: 'InvariantViolated'; payload: { invariant: string; ticket: number | null; event: Seq } };

// §3.10 Event
export interface EventRow {
  seq: Seq;
  ts: Ts;
  kind: EventKind;
  actor: string;
  ticket_id: number | null;
  job_id: number | null;
  dedup: string | null;
  payload: Json;
  actions: string[];
  rejected: Rejection | null;
  ticket_after: TicketRow | null;
  config_hash: Hash;
}

// §4.3 Effect catalogue: kind and payload.
export type EffectRequest =
  | { kind: 'MergePr'; payload: { ticket: number; pr: number; sha: Sha; method: string } }
  | { kind: 'UpdateBranch'; payload: { ticket: number; branch: string; head_sha: Sha; main_sha: Sha } }
  | { kind: 'RerunCi'; payload: { ticket: number; sha: Sha; runs: number[] } }
  | { kind: 'ProbeMain'; payload: { main_sha: Sha } }
  | { kind: 'Notify'; payload: { fault: number } }
  | { kind: 'PostStatus'; payload: { ticket: number; sha: Sha; phase: Phase } };

// §3.11 Effect
export interface EffectRow {
  id: number;
  kind: EffectKind;
  ticket_id: number | null;
  payload: Json;
  state: EffectState;
  attempts: number;
  due: Ts;
  error: string | null;
  created_seq: Seq;
  result_seq: Seq | null;
}

// §3.12 Fault
export interface FaultRow {
  id: number;
  class: FaultClass;
  subject: string;
  detail: Json;
  raised_seq: Seq;
  acked_seq: Seq | null;
  resolved_seq: Seq | null;
  notified_at: Ts | null;
  notify_count: number;
  issue_number: number | null;
}

// §7.2 Runner protocol
export interface GithubGrant {
  token: string;
  expires: string;
}

export interface LeaseGrant {
  job: number;
  token: number;
  kind: JobKind;
  inputs: JobInputs;
  head_at_lease: Sha | null;
  main_sha: Sha;
  github: GithubGrant;
  heartbeat_s: number;
}

export type HeartbeatReply = { live: true; github?: GithubGrant } | { live: false };

export type ReportReply = { accepted: true } | { accepted: false; reason: ReportRefusal };

// §3.13 Config
export interface PriceEntry {
  input: number;
  output: number;
  cache_read: number;
}

export interface Config {
  repo: { name: string; main: string; required_checks: string[]; merge_method: string };
  budgets: { max_work: number; max_env: number };
  models: { build: string; review: string; effort: string };
  agent: {
    max_turns: number;
    build: string[];
    review: string[];
    probe: string[];
    probe_s: number;
  };
  prices: Record<string, PriceEntry>;
  limits: {
    build: { wall_s: number };
    review: { wall_s: number };
    diff: { max_files: number; max_bytes: number };
  };
  timers: {
    heartbeat_s: number;
    lease_ttl_s: number;
    ci_timeout_s: number;
    sweep_active_s: number;
    sweep_job_s: number;
    wait_owner_s: number;
    wait_approve_s: number;
    no_runner_s: number;
    stuck_s: number;
  };
  alerts: { repo: string; mention: string; repeat_s: number[] };
}
