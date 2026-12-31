// Numbered schema migrations (design §8). Applied in order inside a transaction
// when the Durable Object starts; each applied number is recorded in
// `schema_migrations`. A migration never rewrites `events`, and text
// enumerations live in BEFORE INSERT / BEFORE UPDATE triggers so adding a
// value drops and recreates triggers without rebuilding any table.
import type { Ts } from "../core/types.ts";
import type { Sql } from "./sql.ts";

export interface Migration {
  readonly version: number;
  readonly description: string;
  readonly statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "events.kind gains HistoryStarted, the first event of a fresh start (#192)",
    statements: [
      "DROP TRIGGER events_kind_insert",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted') BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END",
    ],
  },
  {
    version: 2,
    description: "tickets.park_reason gains workflow-change and jobs.outcome gains workflow-refused (#90)",
    statements: [
      "DROP TRIGGER tickets_park_reason_insert",
      "CREATE TRIGGER tickets_park_reason_insert BEFORE INSERT ON tickets WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change') BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END",
      "DROP TRIGGER tickets_park_reason_update",
      "CREATE TRIGGER tickets_park_reason_update BEFORE UPDATE OF park_reason ON tickets WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change') BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END",
      "DROP TRIGGER jobs_outcome_insert",
      "CREATE TRIGGER jobs_outcome_insert BEFORE INSERT ON jobs WHEN NEW.outcome IS NOT NULL AND NEW.outcome NOT IN ('pushed', 'no-change', 'model-failed', 'workflow-refused', 'approve', 'changes') BEGIN SELECT RAISE(ABORT, 'invalid jobs.outcome'); END",
      "DROP TRIGGER jobs_outcome_update",
      "CREATE TRIGGER jobs_outcome_update BEFORE UPDATE OF outcome ON jobs WHEN NEW.outcome IS NOT NULL AND NEW.outcome NOT IN ('pushed', 'no-change', 'model-failed', 'workflow-refused', 'approve', 'changes') BEGIN SELECT RAISE(ABORT, 'invalid jobs.outcome'); END",
    ],
  },
  {
    version: 3,
    // A commit is not a review: no row's old value says which review was accepted, so none is kept. Deploy cost:
    // every open owner-lane PR asks its owner again; the approvals showing at the first reading never count, so the
    // owners re-approve those PRs after the deploy. A merge already queued for one is answered refused without the
    // call (server/effects.ts).
    description: "tickets.owner_review_sha becomes owner_reviews: the owner's approval a ticket accepted, and the reviews it found on a diff (#180)",
    statements: [
      "ALTER TABLE tickets RENAME COLUMN owner_review_sha TO owner_reviews",
      "UPDATE tickets SET owner_reviews = NULL",
    ],
  },
  {
    version: 4,
    description: "tickets.park_reason and jobs.outcome gain token-leak (#204)",
    statements: [
      "DROP TRIGGER tickets_park_reason_insert",
      "CREATE TRIGGER tickets_park_reason_insert BEFORE INSERT ON tickets WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak') BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END",
      "DROP TRIGGER tickets_park_reason_update",
      "CREATE TRIGGER tickets_park_reason_update BEFORE UPDATE OF park_reason ON tickets WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak') BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END",
      "DROP TRIGGER jobs_outcome_insert",
      "CREATE TRIGGER jobs_outcome_insert BEFORE INSERT ON jobs WHEN NEW.outcome IS NOT NULL AND NEW.outcome NOT IN ('pushed', 'no-change', 'model-failed', 'workflow-refused', 'token-leak', 'approve', 'changes') BEGIN SELECT RAISE(ABORT, 'invalid jobs.outcome'); END",
      "DROP TRIGGER jobs_outcome_update",
      "CREATE TRIGGER jobs_outcome_update BEFORE UPDATE OF outcome ON jobs WHEN NEW.outcome IS NOT NULL AND NEW.outcome NOT IN ('pushed', 'no-change', 'model-failed', 'workflow-refused', 'token-leak', 'approve', 'changes') BEGIN SELECT RAISE(ABORT, 'invalid jobs.outcome'); END",
    ],
  },
  {
    version: 5,
    description: "drop unused tickets.rev_fp, rev_job_id, pinned_sha and add working, listed, recent_merged indexes (#227)",
    statements: [
      "ALTER TABLE tickets DROP COLUMN rev_fp",
      "ALTER TABLE tickets DROP COLUMN rev_job_id",
      "ALTER TABLE tickets DROP COLUMN pinned_sha",
      "CREATE INDEX working ON tickets (id) WHERE phase NOT IN ('idle', 'hold', 'parked', 'merged')",
      "CREATE INDEX listed ON tickets (id) WHERE archived = 0 AND phase != 'merged'",
      "CREATE INDEX recent_merged ON tickets (phase_seq DESC) WHERE archived = 0 AND phase = 'merged'",
    ],
  },
  {
    version: 6,
    description: "faults.class gains builds-failing, and the tripwire's built and failed_job_parks indexes (#259)",
    statements: [
      "DROP TRIGGER faults_class_insert",
      "CREATE TRIGGER faults_class_insert BEFORE INSERT ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "DROP TRIGGER faults_class_update",
      "CREATE TRIGGER faults_class_update BEFORE UPDATE OF class ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "CREATE INDEX built ON jobs (settled_seq) WHERE kind = 'build' AND outcome IN ('pushed', 'no-change')",
      `CREATE INDEX failed_job_parks ON events (seq) WHERE kind IN ('JobReported', 'LeaseExpired') AND rejected IS NULL AND json_extract(ticket_after, '$.park_reason') IN ('budget-work', 'budget-env') AND (instr(actions, '"BuildFail"') > 0 OR instr(actions, '"BuildEnvFail"') > 0 OR instr(actions, '"ReviewEnvFail"') > 0)`,
    ],
  },
  {
    version: 7,
    description: "faults.class gains slow-query (#292)",
    statements: [
      "DROP TRIGGER faults_class_insert",
      "CREATE TRIGGER faults_class_insert BEFORE INSERT ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "DROP TRIGGER faults_class_update",
      "CREATE TRIGGER faults_class_update BEFORE UPDATE OF class ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
    ],
  },
  {
    version: 8,
    description: "tickets.lane and runners.can: who builds a ticket, and what a runner may lease (#337)",
    statements: [
      "ALTER TABLE tickets ADD COLUMN lane TEXT NOT NULL DEFAULT 'factory'",
      `ALTER TABLE runners ADD COLUMN can TEXT NOT NULL DEFAULT '["build:factory","review"]'`,
    ],
  },
  {
    version: 9,
    description: "tickets.hard: its author's mark, carried in every job's inputs (#368)",
    statements: ["ALTER TABLE tickets ADD COLUMN hard INTEGER NOT NULL DEFAULT 0"],
  },
  {
    version: 10,
    description: "the doctor's door: proposals, factory.door and door_streak, four event kinds and the doctor fault class (#406)",
    statements: [
      "ALTER TABLE factory ADD COLUMN door TEXT NOT NULL DEFAULT 'owner'",
      "ALTER TABLE factory ADD COLUMN door_streak INTEGER NOT NULL DEFAULT 0",
      "CREATE TRIGGER factory_door_insert BEFORE INSERT ON factory WHEN NEW.door NOT IN ('open', 'breaker', 'owner') BEGIN SELECT RAISE(ABORT, 'invalid factory.door'); END",
      "CREATE TRIGGER factory_door_update BEFORE UPDATE OF door ON factory WHEN NEW.door NOT IN ('open', 'breaker', 'owner') BEGIN SELECT RAISE(ABORT, 'invalid factory.door'); END",
      "DROP TRIGGER events_kind_insert",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet') BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END",
      "DROP TRIGGER faults_class_insert",
      "CREATE TRIGGER faults_class_insert BEFORE INSERT ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "DROP TRIGGER faults_class_update",
      "CREATE TRIGGER faults_class_update BEFORE UPDATE OF class ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "CREATE TABLE proposals ( id INTEGER PRIMARY KEY AUTOINCREMENT, parent INTEGER NOT NULL REFERENCES tickets (id), park_seq INTEGER NOT NULL, parent_approval INTEGER NOT NULL, proposer INTEGER NOT NULL REFERENCES runners (id), proposed_at INTEGER NOT NULL, after_merge TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, answers TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT 'open', reason TEXT, ticket INTEGER REFERENCES tickets (id), CHECK ((ticket IS NULL) = (state IN ('open', 'dropped'))), CHECK ((reason IS NOT NULL) = (state IN ('dropped', 'lapsed'))) )",
      "CREATE UNIQUE INDEX one_per_park ON proposals (parent, park_seq)",
      "CREATE UNIQUE INDEX live_fix ON proposals (parent) WHERE state IN ('open', 'approved')",
      "CREATE UNIQUE INDEX fix_ticket ON proposals (ticket)",
      "CREATE INDEX proposed ON proposals (proposed_at)",
      "CREATE TRIGGER proposals_after_merge_insert BEFORE INSERT ON proposals WHEN NEW.after_merge NOT IN ('retry', 'supersede') BEGIN SELECT RAISE(ABORT, 'invalid proposals.after_merge'); END",
      "CREATE TRIGGER proposals_after_merge_update BEFORE UPDATE OF after_merge ON proposals WHEN NEW.after_merge NOT IN ('retry', 'supersede') BEGIN SELECT RAISE(ABORT, 'invalid proposals.after_merge'); END",
      "CREATE TRIGGER proposals_state_insert BEFORE INSERT ON proposals WHEN NEW.state NOT IN ('open', 'approved', 'dropped', 'retried', 'superseded', 'lapsed') BEGIN SELECT RAISE(ABORT, 'invalid proposals.state'); END",
      "CREATE TRIGGER proposals_state_update BEFORE UPDATE OF state ON proposals WHEN NEW.state NOT IN ('open', 'approved', 'dropped', 'retried', 'superseded', 'lapsed') BEGIN SELECT RAISE(ABORT, 'invalid proposals.state'); END",
      "CREATE TRIGGER proposals_reason_insert BEFORE INSERT ON proposals WHEN NEW.reason IS NOT NULL AND NEW.reason NOT IN ('veto', 'timeout', 'park-over', 'door-closed', 'archived') BEGIN SELECT RAISE(ABORT, 'invalid proposals.reason'); END",
      "CREATE TRIGGER proposals_reason_update BEFORE UPDATE OF reason ON proposals WHEN NEW.reason IS NOT NULL AND NEW.reason NOT IN ('veto', 'timeout', 'park-over', 'door-closed', 'archived') BEGIN SELECT RAISE(ABORT, 'invalid proposals.reason'); END",
    ],
  },
  {
    version: 11,
    description: "factory.main_red: main failed CI and has not passed since, for the door's hold (#406)",
    statements: [
      "ALTER TABLE factory ADD COLUMN main_red INTEGER NOT NULL DEFAULT 0",
      // What a replay of the log gives: the last verdict on main. Read back from the log's end by its key, and no
      // further than that verdict (no index has the readings of main); a log without one is read whole, once.
      "UPDATE factory SET main_red = COALESCE((SELECT json_extract(payload, '$.ci') = 'fail' FROM events WHERE kind = 'MainObserved' AND rejected IS NULL AND json_extract(payload, '$.ci') IN ('pass', 'fail') ORDER BY seq DESC LIMIT 1), 0)",
    ],
  },
  {
    version: 12,
    // No row is backfilled: no answer exists before this, and a job made before was listed with no head.
    description: "jobs.listed_head, jobs.outside, runners.asked_at, the review_jobs index and the OutsideReviewed event kind: an outside reviewer's answers (T196)",
    statements: [
      "ALTER TABLE jobs ADD COLUMN listed_head TEXT",
      "ALTER TABLE jobs ADD COLUMN outside TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE runners ADD COLUMN asked_at INTEGER",
      "CREATE INDEX review_jobs ON jobs (created_seq) WHERE kind = 'review'",
      "DROP TRIGGER events_kind_insert",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet', 'OutsideReviewed') BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END",
    ],
  },
  {
    version: 13,
    description: "a review job, its freshness and its approval are a seat's: jobs.seat, tickets.rev_open, rev_fresh and rev_yes for rev_ok, factory.seats",
    statements: [
      "ALTER TABLE jobs ADD COLUMN seat TEXT",
      "UPDATE jobs SET seat = 'claude' WHERE kind = 'review'",
      "ALTER TABLE tickets ADD COLUMN rev_open TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE tickets ADD COLUMN rev_fresh TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE tickets ADD COLUMN rev_yes TEXT NOT NULL DEFAULT '[]'",
      "UPDATE tickets SET rev_yes = '[\"claude\"]' WHERE rev_ok = 1",
      "UPDATE tickets SET rev_open = '[\"claude\"]' WHERE phase = 'review'",
      "UPDATE tickets SET rev_fresh = '[\"claude\"]', job_fresh = 0 WHERE phase = 'review' AND job_fresh = 1",
      "ALTER TABLE tickets DROP COLUMN rev_ok",
      "ALTER TABLE factory ADD COLUMN seats TEXT NOT NULL DEFAULT '[\"claude\"]'",
      "DROP INDEX live_job",
      "CREATE UNIQUE INDEX live_job ON jobs (ticket_id, COALESCE(seat, 'build')) WHERE state IN ('queued', 'leased')",
      "CREATE TRIGGER jobs_side_by_side BEFORE INSERT ON jobs WHEN NEW.state IN ('queued', 'leased') AND EXISTS (SELECT 1 FROM jobs WHERE ticket_id = NEW.ticket_id AND id != NEW.id AND state IN ('queued', 'leased') AND (kind != 'review' OR NEW.kind != 'review')) BEGIN SELECT RAISE(ABORT, 'two live jobs outside a review'); END",
      "CREATE TRIGGER jobs_seat_insert BEFORE INSERT ON jobs WHEN NEW.seat IS NOT NULL AND NEW.seat NOT IN ('claude', 'instinct') BEGIN SELECT RAISE(ABORT, 'invalid jobs.seat'); END",
      "CREATE TRIGGER jobs_seat_update BEFORE UPDATE OF seat ON jobs WHEN NEW.seat IS NOT NULL AND NEW.seat NOT IN ('claude', 'instinct') BEGIN SELECT RAISE(ABORT, 'invalid jobs.seat'); END",
    ],
  },
  {
    version: 14,
    description: "the SeatsSet event kind: the owner says which review seats are required (T204)",
    statements: [
      "DROP TRIGGER events_kind_insert",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet', 'OutsideReviewed', 'SeatsSet') BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END",
    ],
  },
  {
    version: 15,
    description: "the SeatReported event kind: a verdict from an outside reviewer's seat counts, as a review the factory ran does",
    statements: [
      "DROP TRIGGER events_kind_insert",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet', 'OutsideReviewed', 'SeatsSet', 'SeatReported') BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END",
    ],
  },
  {
    version: 16,
    description: "faults.class gains no-review: an outside reviewer's job waits 20 minutes (T206)",
    statements: [
      "DROP TRIGGER faults_class_insert",
      "CREATE TRIGGER faults_class_insert BEFORE INSERT ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "DROP TRIGGER faults_class_update",
      "CREATE TRIGGER faults_class_update BEFORE UPDATE OF class ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
    ],
  },
  {
    version: 17,
    description: "runners.paused_since and the PauseSet event kind: the owner pauses a runner, which is then leased no job (T282)",
    statements: [
      "ALTER TABLE runners ADD COLUMN paused_since INTEGER",
      "DROP TRIGGER events_kind_insert",
      "CREATE TRIGGER events_kind_insert BEFORE INSERT ON events WHEN NEW.kind NOT IN ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet', 'OutsideReviewed', 'SeatsSet', 'SeatReported', 'PauseSet') BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END",
    ],
  },
  {
    version: 18,
    // No backfill: a head built before it refuses nobody.
    description: "tickets.built_by: the runner that built the head, which is leased no review of it (T280)",
    statements: ["ALTER TABLE tickets ADD COLUMN built_by INTEGER"],
  },
  {
    version: 19,
    // An old log holds no DoorSet with a number: it replays with 3.
    description: "factory.proposals_a_day: the doctor's proposals a day, which the owner may set from 1 to 12 (T366)",
    statements: ["ALTER TABLE factory ADD COLUMN proposals_a_day INTEGER NOT NULL DEFAULT 3 CHECK (proposals_a_day BETWEEN 1 AND 12 AND proposals_a_day = CAST(proposals_a_day AS INTEGER))"],
  },
  {
    version: 20,
    description: "tickets.after and merged_over: a build waits for earlier tickets to merge, and faults.class gains after (T341)",
    statements: [
      "ALTER TABLE tickets ADD COLUMN after TEXT NOT NULL DEFAULT '[]'",
      "ALTER TABLE tickets ADD COLUMN merged_over TEXT",
      "DROP TRIGGER faults_class_insert",
      "CREATE TRIGGER faults_class_insert BEFORE INSERT ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review', 'after') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "DROP TRIGGER faults_class_update",
      "CREATE TRIGGER faults_class_update BEFORE UPDATE OF class ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review', 'after') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
    ],
  },
  {
    version: 21,
    // A log from before holds no expects: it replays with none.
    description: "tickets.expects: the files a ticket rests on in main, each there and holding its line (T352)",
    statements: ["ALTER TABLE tickets ADD COLUMN expects TEXT NOT NULL DEFAULT '[]'"],
  },
  {
    version: 22,
    // No row changes: the index is built from the log as it stands.
    description: "faults.class gains flaky-test, and the index ci_failures: the failed CI readings of pull requests (T443)",
    statements: [
      "DROP TRIGGER faults_class_insert",
      "CREATE TRIGGER faults_class_insert BEFORE INSERT ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review', 'after', 'flaky-test') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "DROP TRIGGER faults_class_update",
      "CREATE TRIGGER faults_class_update BEFORE UPDATE OF class ON faults WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review', 'after', 'flaky-test') BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END",
      "CREATE INDEX ci_failures ON events (ts) WHERE kind = 'PrObserved' AND rejected IS NULL AND json_extract(payload, '$.ci.state') = 'fail'",
    ],
  },
];

export const LATEST_MIGRATION = MIGRATIONS.length === 0 ? 0 : MIGRATIONS[MIGRATIONS.length - 1]!.version;

const CREATE_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at    INTEGER NOT NULL
)`;

// Allowlist for migration statements that mention `events` or its triggers.
// Allowed: creating an index on `events`, or dropping/recreating a BEFORE INSERT
// enum validation trigger (`events_<col>_insert` whose body is a single RAISE),
// or one UPDATE of the factory row, which can only read `events`.
// Anything else naming `events` or `events_*` (including `events_no_update` and
// `events_no_delete`) is refused.
const NAMES_EVENTS = /\bevents(?:_\w*)?\b/i;
const ALLOWED_EVENTS_STMTS: readonly RegExp[] = [
  /^UPDATE\s+factory\s+SET\s+[^;]+$/i,
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`[]?\w+["`\]]?\.)?["`[]?\w+["`\]]?\s+ON\s+["`[]?events["`\]]?\s*\([^;]+$/i,
  /^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?(?:["`[]?\w+["`\]]?\.)?["`[]?events_\w+_insert["`\]]?$/i,
  /^CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`[]?\w+["`\]]?\.)?["`[]?events_\w+_insert["`\]]?\s+BEFORE\s+INSERT\s+ON\s+["`[]?events["`\]]?\s+WHEN\s+(?:NEW\.\w+\s+IS\s+NOT\s+NULL\s+AND\s+)?NEW\.\w+\s+NOT\s+IN\s*\(\s*'[^']*'(?:\s*,\s*'[^']*')*\s*\)\s+BEGIN\s+SELECT\s+RAISE\s*\(\s*ABORT\s*,\s*'[^';]*'\s*\)\s*;\s*END$/i,
];

// One left-to-right pass: a quoted piece ('', "", ``, [] with doubled quotes inside) or a comment
// (`--` to end of line, `/* */` or an unclosed `/*` to the end), so a mark inside quotes is not a comment.
const QUOTED_OR_COMMENT = /'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|`(?:``|[^`])*(?:`|$)|\[[^\]]*(?:\]|$)|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

export function assertNoEventsRewrite(statement: string): void {
  const stripped = statement
    .replace(QUOTED_OR_COMMENT, (piece) => (piece.startsWith("--") || piece.startsWith("/*") ? " " : piece))
    .replace(/\s+/g, " ")
    .replace(/;\s*$/, "")
    .trim();
  if (!NAMES_EVENTS.test(stripped)) return;
  if (!ALLOWED_EVENTS_STMTS.some((re) => re.test(stripped))) {
    throw new Error(`Migration may not rewrite the events table: ${stripped.slice(0, 80)}`);
  }
}

export function normalizeSql(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*\(\s*/g, "(")
    .replace(/\s*\)\s*/g, ")")
    .replace(/\s*,\s*/g, ", ")
    .replace(/^(CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER)\s+)(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(\w+)["`\]]?/i, "$1$2")
    .replace(/;\s*$/, "")
    .trim();
}

export interface SchemaObject {
  readonly type: "table" | "index" | "trigger";
  readonly name: string;
  readonly sql: string;
}

export function parseSchemaObjects(schema: string): Map<string, SchemaObject> {
  const out = new Map<string, SchemaObject>();
  for (const raw of schema.split(/;\n/)) {
    const norm = normalizeSql(raw);
    if (norm === "") continue;
    const m = /^CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX|TRIGGER)\s+(\w+)/i.exec(norm);
    if (m === null) continue;
    const type = m[1]!.toLowerCase() as SchemaObject["type"];
    const name = m[2]!;
    out.set(`${type}:${name}`, { type, name, sql: norm });
  }
  return out;
}

export function readSchemaObjects(db: Sql): Map<string, SchemaObject> {
  const out = new Map<string, SchemaObject>();
  const rows = db.exec(
    "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND tbl_name NOT GLOB '_cf_*' AND sql IS NOT NULL ORDER BY type, name",
  );
  for (const r of rows) {
    const type = r.type as SchemaObject["type"];
    const name = r.name as string;
    const sql = normalizeSql(r.sql as string);
    out.set(`${type}:${name}`, { type, name, sql });
  }
  return out;
}

export function verifySchema(db: Sql, schema: string): void {
  const expected = parseSchemaObjects(schema);
  const actual = readSchemaObjects(db);
  for (const [key, exp] of expected) {
    const got = actual.get(key);
    if (got === undefined) {
      throw new Error(`Schema mismatch: missing ${exp.type} ${exp.name}`);
    }
    if (got.sql !== exp.sql) {
      throw new Error(`Schema mismatch: ${exp.type} ${exp.name} does not match schema.sql`);
    }
  }
  for (const [key, got] of actual) {
    if (!expected.has(key)) {
      throw new Error(`Schema mismatch: unexpected ${got.type} ${got.name}`);
    }
  }
}

export function currentVersion(db: Sql): number {
  const hasTable =
    db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").length > 0;
  if (!hasTable) return 0;
  const row = db.exec("SELECT MAX(version) AS v FROM schema_migrations")[0];
  return typeof row?.v === "number" ? row.v : 0;
}

// Bring an existing database forward through `migrations`, then verify its schema matches `schema`.
export function migrate(
  db: Sql,
  schema: string,
  now: Ts,
  migrations: readonly Migration[] = MIGRATIONS,
): void {
  const latest = migrations.length === 0 ? 0 : migrations[migrations.length - 1]!.version;
  const current = currentVersion(db);
  if (current > latest) {
    throw new Error(`Database schema version ${current} is newer than this code supports (${latest})`);
  }
  for (const m of migrations) {
    if (m.version <= current) continue;
    for (const stmt of m.statements) assertNoEventsRewrite(stmt);
    db.transaction(() => {
      db.exec(CREATE_MIGRATIONS_TABLE);
      for (const stmt of m.statements) db.exec(stmt);
      db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [m.version, now]);
    });
  }
  verifySchema(db, schema);
}
