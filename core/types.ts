// The shared shapes of research/v2-tech-design.md: §3 (rows, results, the
// observation, config), §4.2 (events), the effects, the runner messages (server/runner-api.ts)
// and server/schema.sql. Names are the design's, character for character.
//
// Rows are the decoded form of a SQLite row: an INTEGER 0/1 column is a
// boolean, and a json column is its parsed value. A nullable field is
// `T | null`, never optional.

export type Sha = string; // a 40-character git commit id
export type Hash = string; // a SHA-256 in hex
export type Ts = number; // a UTC timestamp in milliseconds
export type Seq = number; // the `seq` of an event

export type TicketId = number;
export type JobId = number;
export type RunnerId = number;
export type EffectId = number;
export type FaultId = number;
export type ProposalId = number;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

// ---------------------------------------------------------------- enums

export const HALT_REASONS = ["owner", "baseline", "invariant"] as const;
export type HaltReason = (typeof HALT_REASONS)[number];

export const BASELINES = ["unknown", "probing", "green", "red"] as const;
export type Baseline = (typeof BASELINES)[number];

export const PHASES = [
  "idle", "build", "ci", "review", "owner", "queued",
  "merge", "merging", "merged", "hold", "parked",
] as const;
export type Phase = (typeof PHASES)[number];

export const TICKET_PARK_REASONS = ["budget-work", "budget-env", "pr-closed", "merged-outside", "workflow-change", "token-leak"] as const;
export type TicketParkReason = (typeof TICKET_PARK_REASONS)[number];

export const PR_STATES = ["none", "open", "closed"] as const;
export type PrState = (typeof PR_STATES)[number];

export const CI_STATES = ["none", "pending", "pass", "fail", "error"] as const;
export type CiState = (typeof CI_STATES)[number];

export const JOB_KINDS = ["build", "review"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const JOB_CAUSES = [
  "approve", "review-changes", "ci-failed", "conflict",
  "build-failed", "no-change", "ci-passed",
] as const;
export type JobCause = (typeof JOB_CAUSES)[number];

export const JOB_STATES = ["queued", "leased", "succeeded", "parked"] as const;
export type JobState = (typeof JOB_STATES)[number];

export const JOB_PARK_REASONS = ["budget-env", "cancelled"] as const;
export type JobParkReason = (typeof JOB_PARK_REASONS)[number];

export const JOB_OUTCOMES = ["pushed", "no-change", "model-failed", "workflow-refused", "token-leak", "approve", "changes"] as const;
export type JobOutcome = (typeof JOB_OUTCOMES)[number];

export const EFFECT_KINDS = ["MergePr", "UpdateBranch", "RerunCi", "ProbeMain", "Notify", "PostStatus"] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];

export const EFFECT_STATES = ["pending", "running", "done", "failed", "dropped"] as const;
export type EffectState = (typeof EFFECT_STATES)[number];

// §3.12
export const FAULT_CLASSES = [
  "parked", "halted", "invariant", "wait-owner", "wait-approve",
  "no-runner", "model-account", "effect-failed", "merged-outside", "stuck", "config-mismatch", "export-failed", "token-leak",
  "builds-failing", "slow-query", "doctor", "no-review", "after", "flaky-test",
] as const;
export type FaultClass = (typeof FAULT_CLASSES)[number];

// §3.2, the codes `waitingOn` returns; `runner:paused` the reads give, not `waitingOn` (T302).
export const WAITING_ON = [
  "nothing", "owner:approve", "owner:github-review", "owner:resume",
  "runner:none-online", "runner:model-limit", "runner:busy", "runner:paused", "job:running",
  "ci", "baseline-probe", "merge-slot", "github:merge", "reviewer:outside", "ticket:after", "ticket:blocked",
] as const;
export type WaitingOn = (typeof WAITING_ON)[number];

// The doctor's door (#406, spec Door): `owner` is the spec's "killed", the owner's switch.
export const DOORS = ["open", "breaker", "owner"] as const;
export type DoorSwitch = (typeof DOORS)[number];

// What a merged fix does to the ticket it is for: builds it once more, or closes it.
export const THENS = ["retry", "supersede"] as const;

// `open`: being checked. `approved`: a ticket, until that ticket is merged and its step is done, or it is archived.
export const PROPOSAL_STATES = ["open", "approved", "dropped", "retried", "superseded", "lapsed"] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

// Why a proposal was dropped, or why a fix's step on its parent lapsed (`park-over`, `archived`).
export const PROPOSAL_REASONS = ["veto", "timeout", "park-over", "door-closed", "archived"] as const;
export type ProposalReason = (typeof PROPOSAL_REASONS)[number];

// §3.10
export const EVENT_REJECTIONS = ["stale-token", "not-enabled", "invalid", "duplicate", "invariant"] as const;
export type EventRejection = (typeof EVENT_REJECTIONS)[number];

// The reasons a report is refused (server/runner-api.ts).
export const REPORT_REFUSALS = ["stale-token", "invalid", "duplicate"] as const;
export type ReportRefusal = (typeof REPORT_REFUSALS)[number];

// §3.7
export const BUILD_FAILED_STEPS = ["clone", "model", "account", "push", "workflow"] as const;
export type BuildFailedStep = (typeof BUILD_FAILED_STEPS)[number];

export const REVIEW_FAILED_STEPS = ["clone", "model", "account"] as const;
export type ReviewFailedStep = (typeof REVIEW_FAILED_STEPS)[number];

export const VERDICTS = ["approve", "changes"] as const;
export type Verdict = (typeof VERDICTS)[number];

// The fixed note a runner reports when it detects the model token in a job's output (§3.7).
export const LEAK_NOTE = "the runner found the model token in what the session produced: nothing was committed or sent";

// §3.8
export const OBSERVED_PR_STATES = ["open", "closed"] as const;
export type ObservedPrState = (typeof OBSERVED_PR_STATES)[number];

export const OBSERVED_CI_STATES = ["pending", "pass", "fail", "error"] as const;
export type ObservedCiState = (typeof OBSERVED_CI_STATES)[number];

// §4.2
export const BRANCH_OUTCOMES = ["updated", "conflict", "error"] as const;
export type BranchOutcome = (typeof BRANCH_OUTCOMES)[number];

export const MERGE_OUTCOMES = ["merged", "refused", "error"] as const;
export type MergeOutcome = (typeof MERGE_OUTCOMES)[number];

// `models.effort` in §3.13.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

// `repo.merge_method` in §3.13: GitHub's three merge methods.
export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

// §3.10
export type Actor = `owner:${string}` | `runner:${number}` | "github" | "timer" | "server";

// ---------------------------------------------------------------- rows (§3, §8)

export interface FactoryRow {
  id: 1;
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
  door: DoorSwitch;
  door_streak: number; // the doctor's fixes that parked in a row
  seats: readonly Seat[]; // the review seats the owner requires, never none (spec `need`)
  main_red: boolean; // main failed CI, and has not passed since: it holds the door (#406)
  proposals_a_day: number; // the doctor's proposals in any 24 hours, one of CAPS (core/door.ts)
}

// §3.2: four booleans computed at `MergeOk` as the spec computes `mrec`.
import type { Then } from "./door.ts";
import type { MergeRec, Seat } from "./ticket.ts";
import type { Work, WORK_DROPPED } from "./work.ts";
export type { MergeRec, Seat };

// A file a ticket rests on: there at `path`, and holding the line `text` (null: being there is enough).
export interface Expect {
  path: string;
  text: string | null;
}

export interface TicketRow {
  id: TicketId;
  title: string;
  body: string;
  spec_hash: Hash;
  version: number;
  created_seq: Seq;
  archived: boolean;
  lane: Lane; // who builds it (#337)
  hard: boolean; // its author's mark, for a worker to choose a stronger mode (#368)
  after: readonly TicketId[];
  expects: readonly Expect[]; // what it rests on in main

  phase: Phase;
  phase_seq: Seq;
  park_reason: TicketParkReason | null;
  job_id: JobId | null; // its oldest live job
  job_fresh: boolean; // a build's
  slot: boolean;
  slot_seq: Seq | null;
  queued_seq: Seq | null;
  effect_id: EffectId | null;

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
  owner_reviews: OwnerReviews | null; // what this ticket knows of the code owners' reviews (#180)
  observed_at: Ts | null;
  observed_seq: Seq | null;
  observe_due: Ts | null;

  ci: CiState;
  ci_retried: boolean;
  ci_red: boolean;
  ci_since: Ts | null;
  ci_seen: number[] | null; // check-run ids
  rev_open: readonly Seat[]; // the seats with a review job in flight (spec `open`)
  rev_fresh: readonly Seat[]; // those whose job is of the current diff (spec `fresh`)
  rev_yes: readonly Seat[]; // the seats that approved the current diff (spec `yes`)
  rev_at: number;
  pinned: boolean;
  merge_sha: Sha | null;
  merged_over: Sha | null;
  merge_rec: MergeRec | null;
  // The runner whose build pushed the head, or, for a push from outside, the runner of the ticket's last lease
  // as named by a reading's `reviewer`; no review of the seat claude is leased to it (T280).
  built_by: RunnerId | null;
}

// A checker's answer to a proposal: four questions, each yes or no. Any "no" is a veto.
export const QUESTIONS = ["addresses_failure", "within_ask", "weakens_nothing", "small_enough"] as const;
export interface Answers {
  addresses_failure: boolean;
  within_ask: boolean;
  weakens_nothing: boolean;
  small_enough: boolean;
  note: string;
}

// The doctor's proposal of a fix for a parked ticket (#406). Its text never changes, so what is
// built is what the checkers read. The fix is a ticket only once the machine has approved it.
export interface ProposalRow {
  id: ProposalId;
  parent: TicketId;
  park_seq: Seq; // the park it is for: the parent's phase_seq
  parent_approval: number; // the parent's approval_no: one machine retry for each
  proposer: RunnerId;
  proposed_at: Ts;
  after_merge: Then;
  title: string;
  body: string;
  answers: (Answers & { runner: RunnerId })[];
  state: ProposalState;
  reason: ProposalReason | null;
  ticket: TicketId | null; // the fix
}

export interface Usage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  turns: number;
}

export interface Finding {
  path: string;
  line: number | null;
  text: string;
}

// An outside reviewer's finding (core/outside.ts): a null path is about the whole change. Untrusted text for the
// owner to read, never for a prompt: so it stays in a `check` key's answer. A seat's (SeatReported) is a Finding, and
// when its `changes` starts a rework the build reads it, as it reads Claude's: the first text from outside the
// factory's own agents to reach a build. Its guard is the bounds: lines of this diff, at most FINDINGS_MAX of at most
// FINDING_MAX characters, no control characters. The build runs in its sandbox, and passes CI and both reviews again.
export interface OutsideFinding {
  path: string | null;
  line: number | null;
  text: string;
}

// An outside reviewer's answer, as a review job keeps it. `late`: the pull request had merged by `at`;
// `moved`: the review was gone as "moved" by then. Both are kept.
export interface OutsideReview {
  runner: RunnerId;
  head: Sha;
  verdict: Verdict;
  findings: OutsideFinding[];
  at: Ts;
  late: boolean;
  moved: boolean;
}

// §3.4. Data for the model; it never decides anything.
export type JobContext =
  | { cause: "approve" | "build-failed" | "no-change" | "ci-passed" }
  | { cause: "review-changes"; review_job: JobId; findings: Finding[] }
  | { cause: "ci-failed"; sha: Sha; runs: number[] }
  | { cause: "conflict"; main_sha: Sha };

export interface JobInputs {
  ticket: { id: TicketId; title: string; body: string; spec_hash: Hash; hard?: boolean }; // hard absent: false (jobs made before #368)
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
  id: JobId;
  ticket_id: TicketId;
  kind: JobKind;
  seat: Seat | null; // a review's; null: a build
  approval_no: number;
  cause: JobCause;
  inputs: JobInputs;
  state: JobState;
  park_reason: JobParkReason | null;
  gen: number;
  max_gen: number;
  token: number | null;
  runner_id: RunnerId | null;
  leased_at: Ts | null;
  expires_at: Ts | null;
  head_at_lease: Sha | null;
  result: BuildResult | ReviewResult | null;
  outcome: JobOutcome | null;
  usage: Usage | null;
  created_seq: Seq;
  settled_seq: Seq | null;
  listed_head: Sha | null; // a review's: the pull request's head when the job was made, and for good; null for a build
  outside: OutsideReview[]; // outside reviewers' answers to a review job (core/outside.ts)
}

export interface RunnerRow {
  id: RunnerId;
  name: string;
  token_hash: Hash;
  enabled: boolean;
  last_seen_at: Ts | null;
  limited: boolean;
  limited_since: Ts | null;
  paused_since: Ts | null; // when the owner paused it (PauseSet); null: not paused. A pausing fault pauses it too (isRunnerPaused)
  version: string | null;
  can: Capability[]; // what it may lease (#337)
  asked_at: Ts | null; // when an outside reviewer last asked for its list; not last_seen_at, which is there to take jobs
}

// A ticket's lane names who builds it; a runner's capabilities are `review` and `build:<lane>` (#337).
// A key may instead hold `propose` or `check` alone (#406), or `review:instinct`, the seat outside (T204):
// it takes no job (`mixedCan`, `takesJobs` in step.ts). `review` is the seat `claude`.
export type Lane = string;
export type Capability = string;
export const LANE = /^[a-z][a-z0-9-]{0,31}$/;
export const CAPABILITY = /^(review|review:instinct|propose|check|build:[a-z][a-z0-9-]{0,31})$/;
export const DEFAULT_LANE: Lane = "factory";
export const DEFAULT_CAN: readonly Capability[] = ["build:factory", "review"];

export interface FaultRow {
  id: FaultId;
  class: FaultClass;
  subject: string; // `T12`, `J31`, `effect:88`, `factory`
  detail: { [key: string]: Json }; // codes and ids, no free text
  raised_seq: Seq;
  acked_seq: Seq | null;
  resolved_seq: Seq | null;
  notified_at: Ts | null;
  notify_count: number;
  issue_number: number | null;
}

// ---------------------------------------------------------------- results (§3.7)

export interface BuildResult {
  pushed: Sha | null;
  pr_number: number | null;
  failed_step: BuildFailedStep | null;
  note: string | null;
  usage: Usage | null;
  leak: boolean; // the runner found the model token in what the session produced (§3.7)
  // The main a first build started from, or a conflict build merged; null when the build kept the ticket's own head;
  // left out by an older runner, a failed build and a leak. A fact for the log: nothing depends on it.
  base?: Sha | null;
  work?: Work | typeof WORK_DROPPED; // what the job's time went to (core/work.ts), or the word for one that did not pass (T367); left out by an older runner. A fact for the log
}

export interface ReviewResult {
  sha: Sha;
  verdict: Verdict | null;
  findings: Finding[];
  failed_step: ReviewFailedStep | null;
  note: string | null;
  usage: Usage | null;
  leak: boolean;
  work?: Work | typeof WORK_DROPPED; // as a build's
}

// An owner's approval as a ticket accepted it: the reviews (Observation.owner_review.id) and the diff's fingerprint.
export interface OwnerApproval {
  id: string;
  fp: Hash;
}

// What a ticket knows of the code owners' reviews (#180): the approval it accepted, and the approving reviews
// already showing at its first reading of the diff `seen.fp` on the owner lane. Those could have been given on
// another diff and moved onto this one by GitHub, so they never count as new for it.
export interface OwnerReviews {
  accepted: OwnerApproval | null;
  seen: { fp: Hash; ids: string[] } | null;
}

// ---------------------------------------------------------------- observation (§3.8)

export interface Observation {
  pr_number: number;
  state: ObservedPrState;
  merged: boolean;
  merge_sha: Sha | null;
  base_ref: string;
  head_ref: string; // the PR's head branch: a first push must be on its job's
  head_sha: Sha;
  main_sha: Sha;
  behind_by: number;
  diff_fp: Hash | null;
  files: string[];
  owner_lane: boolean;
  // The code owners' approving reviews as GitHub reports them (server/github/observe.ts), by their ids: `id`, the
  // ones counted for coverage, "approved" when they cover every owned file and "partial" (never an approval) when
  // not; `present`, every approving review of an owner of a changed file, counted or not, which is what a ticket
  // sees on a diff; `on_head`, GitHub reports every counted one on the head this reading's diff is of. No
  // fingerprint: which diff an approval is for is the ticket's record (`owner_reviews`), not GitHub's word (#180).
  owner_review: { state: "approved" | "partial"; id: string; present: string; on_head: boolean } | null;
  // `unclosed`: the required check runs that ended (a `conclusion` and a `completed_at` 5 minutes old) that GitHub
  // still holds open, when CI waits for nothing else (server/github/ci.ts isUnclosed); absent when there is none.
  ci: { sha: Sha; state: ObservedCiState; runs: number[]; unclosed?: number[]; failed?: string[]; failed_in?: string[] };
}

// A file a diff touches, and the new-side lines it adds (runner/job.ts changedLines).
export interface ChangedFile {
  path: string;
  lines: number[];
}

// ---------------------------------------------------------------- events (§4.2)

export interface EventPayloads {
  // from the owner (server/owner.ts)
  TicketCreated: { title: string; body: string; lane?: Lane; hard?: boolean; after?: readonly TicketId[]; expects?: readonly Expect[] }; // absent: factory, false, [], []
  TicketEdited: { ticket: TicketId; version: number; title: string; body: string; lane?: Lane; hard?: boolean; after?: readonly TicketId[]; expects?: readonly Expect[] }; // absent: the ticket's
  Approved: { ticket: TicketId; spec_hash: Hash };
  Stopped: { ticket: TicketId; missing?: readonly Expect[] }; // missing: the expects main does not meet
  Halted: { reason: HaltReason; note: string | null };
  Resumed: { readonly main?: Sha; readonly unless_red?: true; readonly if_halt?: Seq }; // neither: the owner's resume; main: the factory's own, on the commit it read green (core/halt.ts Go); unless_red: the owner's, unless main is red (core/halt.ts ResumeUnlessRed); with if_halt too, a rollout's, of the halt that event made (core/halt.ts RolloutEnds)
  TicketArchived: { ticket: TicketId };
  FaultAcked: { fault: FaultId };
  RunnerRegistered: { name: string; token_hash: Hash; can?: Capability[] }; // absent can: DEFAULT_CAN. The hash of a credential the owner's client made (scripts/factory)
  RunnerDisabled: { runner: RunnerId };
  DoorSet: { open: boolean } | { proposals_a_day: number }; // the switch, or the number of proposals a day: never both
  SeatsSet: { seats: Seat[] }; // one of NEEDS (core/ticket.ts), in its order
  PauseSet: { runner: RunnerId; paused: boolean }; // paused, the runner is leased no job
  // from the doctor and the checkers of its proposals (#406): `park` is the parent's phase_seq
  FixProposed: { runner: RunnerId; parent: TicketId; park: Seq; title: string; body: string; then: Then };
  FixChecked: { runner: RunnerId; proposal: ProposalId } & Answers;
  // from an outside reviewer, with a `check` key: its answer to a review job, about the head `head`
  OutsideReviewed: { runner: RunnerId; job: JobId; head: Sha; verdict: Verdict; findings: OutsideFinding[] };
  // from the key of a seat outside (`review:<seat>`): its verdict on its seat's review job, about the head `head`. It
  // counts as a lease and a report do. `diff` is the server's reading of the lines the head changes, as in
  // JobReported; null when there are no findings.
  SeatReported: { runner: RunnerId; job: JobId; head: Sha; verdict: Verdict; findings: Finding[]; diff: ChangedFile[] | null };
  // from runners (server/runner-api.ts)
  // `main_sha` is main's head as the grant names it to the runner: a review's diff is read against it.
  LeaseGranted: { job: JobId; runner: RunnerId; token: number; head_at_lease: Sha | null; main_sha: Sha | null };
  RunnerLimited: { runner: RunnerId };
  RunnerRecovered: { runner: RunnerId };
  // `runner` is the reporting runner. `observation` is the server's reading of the PR a build
  // pushed to, and `diff` the lines the review's head changes (GitHubPort.changedLines), when its findings need them.
  JobReported: {
    job: JobId; token: number; runner: RunnerId; result: BuildResult | ReviewResult;
    observation: (Observation & { reviewer?: RunnerId }) | null; diff: ChangedFile[] | null;
  };
  // from timers (server/do.ts)
  LeaseExpired: { job: JobId; token: number };
  CiTimedOut: { ticket: TicketId; head_sha: Sha };
  FaultRaised: { class: FaultClass; subject: string; detail: { [key: string]: Json } };
  FaultResolved: { fault: FaultId };
  FixStep: { proposal: ProposalId }; // the one step the door owes this proposal now
  // from GitHub, by observation (§3.8)
  // `reviewer`: there only with a head that is not the ticket's, the runner of the ticket's last lease
  // (server/observer.ts prObserved). The push may be its own, so the head is taken for that runner's (T300).
  // `own_update`: there only with a head that is not the ticket's, when the ticket's last branch answer named that
  // head, or was given up on and no lease is named (prObserved). The head may be the factory's own merge of main,
  // so its builder is kept (T398).
  PrObserved: Observation & { reviewer?: RunnerId; own_update?: true };
  MainObserved: { main_sha: Sha; ci: ObservedCiState };
  // answers to effects (server/effects.ts)
  // `own_update`: the server gave up on the update (effects.ts), which GitHub may have made all the same (T398).
  BranchAnswered: { ticket: TicketId; outcome: BranchOutcome; sha: Sha | null; observation: Observation; own_update?: true };
  MergeAnswered: { ticket: TicketId; outcome: MergeOutcome; merge_sha: Sha | null; observation: Observation | null };
  EffectFailed: { effect: EffectId; kind: EffectKind; code: string };
  // from the server itself
  InvariantViolated: { invariant: string; ticket: TicketId | null; event: Seq };
  // The first event of a history started afresh by the owner (server/fresh.ts): where the
  // old history was archived, where each id count resumes, and the runners it keeps.
  HistoryStarted: {
    archive: string; export_prefix: string;
    previous: { last_seq: Seq; tickets: number };
    next: { ticket: TicketId; job: JobId; effect: EffectId; fault: FaultId; token: number; proposal?: ProposalId }; // absent: 1 (before #406)
    runners: (Pick<RunnerRow, "id" | "name" | "token_hash" | "enabled" | "limited" | "limited_since"> & { can?: Capability[]; paused_since?: Ts | null })[]; // absent paused_since: null (before T282)
    seats?: Seat[]; // the old history's required seats; absent: ["claude"] (before T204)
  };
}

export const EVENT_KINDS = [
  "TicketCreated", "TicketEdited", "Approved", "Stopped", "Halted", "Resumed",
  "TicketArchived", "FaultAcked", "RunnerRegistered", "RunnerDisabled",
  "LeaseGranted", "RunnerLimited", "RunnerRecovered", "JobReported",
  "LeaseExpired", "CiTimedOut", "FaultRaised", "FaultResolved",
  "PrObserved", "MainObserved",
  "BranchAnswered", "MergeAnswered", "EffectFailed",
  "InvariantViolated", "HistoryStarted",
  "FixProposed", "FixChecked", "FixStep", "DoorSet", "OutsideReviewed", "SeatsSet", "SeatReported", "PauseSet",
] as const satisfies readonly (keyof EventPayloads)[];
export type EventKind = (typeof EVENT_KINDS)[number];

export type Event = { [K in EventKind]: { kind: K; payload: EventPayloads[K] } }[EventKind];

interface EventRowBase {
  seq: Seq;
  ts: Ts;
  actor: Actor;
  ticket_id: TicketId | null;
  job_id: JobId | null;
  dedup: string | null;
  actions: string[]; // spec action names, in order
  rejected: EventRejection | null;
  ticket_after: TicketRow | null;
  config_hash: Hash;
}

export type EventRow = EventRowBase & Event;

// ---------------------------------------------------------------- effects (carried out by server/effects.ts)

export interface EffectPayloads {
  MergePr: { ticket: TicketId; pr: number; sha: Sha; method: MergeMethod };
  UpdateBranch: { ticket: TicketId; branch: string; head_sha: Sha; main_sha: Sha };
  RerunCi: { ticket: TicketId; sha: Sha; runs: number[] };
  ProbeMain: { main_sha: Sha };
  Notify: { fault: FaultId };
  PostStatus: { ticket: TicketId; sha: Sha; phase: Phase; review_job: JobId | null };
}

export type Effect = { [K in EffectKind]: { kind: K; payload: EffectPayloads[K] } }[EffectKind];

interface EffectRowBase {
  id: EffectId;
  ticket_id: TicketId | null;
  state: EffectState;
  attempts: number;
  due: Ts;
  error: string | null; // a code, never free text
  created_seq: Seq;
  result_seq: Seq | null;
  started_at: Ts | null; // when its last attempt started
  fault_id: FaultId | null; // once failed: the effect-failed fault raised for it
}

export type EffectRow = EffectRowBase & Effect;

// ---------------------------------------------------------------- runner protocol (server/runner-api.ts)

export interface GitHubGrant {
  token: string;
  expires: Ts;
}

// Bumped whenever the runner/server wire shape or safety contract changes incompatibly (#203, #204).
export const RUNNER_PROTOCOL = 3;

export interface LeaseRequest {
  limited: boolean;
  config_hash: Hash;
  version?: string | null;
  protocol?: number;
  old_image?: boolean;
}

// The 200 answer to a lease request. No work is a 204 with no body.
export interface LeaseGrant {
  job: JobId;
  token: number;
  kind: JobKind;
  inputs: JobInputs;
  head_at_lease: Sha | null;
  main_sha: Sha;
  github: GitHubGrant;
  heartbeat_s: number;
}

export interface HeartbeatRequest {
  job: JobId;
  token: number;
}

// `github` is a fresh token when the old one is within 10 minutes of expiring.
export type HeartbeatReply = { live: true; github: GitHubGrant | null } | { live: false };

export interface ReportRequest {
  job: JobId;
  token: number;
  result: BuildResult | ReviewResult;
}

export type ReportReply = { accepted: true } | { accepted: false; reason: ReportRefusal };

// ---------------------------------------------------------------- config (§3.13)

export interface Price {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface Config {
  repo: { name: string; main: string; required_checks: string[]; merge_method: MergeMethod };
  budgets: { max_work: number; max_env: number };
  models: { build: string; review: string; effort: Effort };
  agent: {
    max_turns: number;
    build: string[];
    review: string[];
    probe: string[];
    probe_s: number;
  };
  prices: { [model: string]: Price };
  limits: {
    build: { wall_s: number };
    review: { wall_s: number };
    diff: { max_files: number; max_bytes: number };
  };
  timers: {
    heartbeat_s: number;
    lease_ttl_s: number;
    ci_timeout_s: number;
    ci_start_s: number; // ci_timeout_s for a head behind main whose CI never started (#303)
    sweep_active_s: number;
    sweep_job_s: number;
    wait_owner_s: number;
    wait_unverified_s: number; // optional in the file, default 300 (core/config.ts); #201
    wait_approve_s: number;
    no_runner_s: number;
    stuck_s: number;
  };
  alerts: { repo: string; mention: string; repeat_s: number[] };
}
