-- The factory's one SQLite database, inside the Durable Object. The row
-- changes, the event and the effects of one `step` are one transaction
-- (server/store.ts).
--
-- Row invariants and booleans are CHECK constraints; text enumerations are
-- BEFORE INSERT / BEFORE UPDATE triggers (BEFORE INSERT only on append-only
-- events), so migrations can extend an enumeration without rebuilding a
-- foreign-key parent or rewriting events. The database refuses a row the spec
-- forbids even if the code has a bug. The same invariants are checked by
-- store.ts after every step and proved by TLC: three independent copies.
--
-- Size: a ticket's whole life is 20 to 60 events, and `ticket_after`, about
-- 1 KB, is the largest column. At 50 merges a day that is a few thousand rows
-- a day.

CREATE TABLE factory (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  halted        INTEGER NOT NULL DEFAULT 0 CHECK (halted IN (0, 1)),
  halt_reason   TEXT,
  halt_seq      INTEGER,
  main_sha      TEXT,
  main_seen_at  INTEGER,
  baseline_sha  TEXT,
  baseline      TEXT NOT NULL DEFAULT 'unknown',
  next_token    INTEGER NOT NULL DEFAULT 1,
  config_hash   TEXT NOT NULL,
  tick_at       INTEGER NOT NULL DEFAULT 0,
  door          TEXT NOT NULL DEFAULT 'owner',
  door_streak   INTEGER NOT NULL DEFAULT 0,
  main_red      INTEGER NOT NULL DEFAULT 0,
  seats         TEXT NOT NULL DEFAULT '["claude"]',
  proposals_a_day INTEGER NOT NULL DEFAULT 3 CHECK (proposals_a_day BETWEEN 1 AND 12 AND proposals_a_day = CAST(proposals_a_day AS INTEGER)),
  CHECK ((halted = 1) = (halt_reason IS NOT NULL))
);
CREATE TRIGGER factory_halt_reason_insert BEFORE INSERT ON factory
  WHEN NEW.halt_reason IS NOT NULL AND NEW.halt_reason NOT IN ('owner', 'baseline', 'invariant')
  BEGIN SELECT RAISE(ABORT, 'invalid factory.halt_reason'); END;
CREATE TRIGGER factory_halt_reason_update BEFORE UPDATE OF halt_reason ON factory
  WHEN NEW.halt_reason IS NOT NULL AND NEW.halt_reason NOT IN ('owner', 'baseline', 'invariant')
  BEGIN SELECT RAISE(ABORT, 'invalid factory.halt_reason'); END;
CREATE TRIGGER factory_baseline_insert BEFORE INSERT ON factory
  WHEN NEW.baseline NOT IN ('unknown', 'probing', 'green', 'red')
  BEGIN SELECT RAISE(ABORT, 'invalid factory.baseline'); END;
CREATE TRIGGER factory_baseline_update BEFORE UPDATE OF baseline ON factory
  WHEN NEW.baseline NOT IN ('unknown', 'probing', 'green', 'red')
  BEGIN SELECT RAISE(ABORT, 'invalid factory.baseline'); END;
CREATE TRIGGER factory_door_insert BEFORE INSERT ON factory
  WHEN NEW.door NOT IN ('open', 'breaker', 'owner')
  BEGIN SELECT RAISE(ABORT, 'invalid factory.door'); END;
CREATE TRIGGER factory_door_update BEFORE UPDATE OF door ON factory
  WHEN NEW.door NOT IN ('open', 'breaker', 'owner')
  BEGIN SELECT RAISE(ABORT, 'invalid factory.door'); END;

CREATE TABLE tickets (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  spec_hash     TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  created_seq   INTEGER NOT NULL,
  archived      INTEGER NOT NULL DEFAULT 0,

  phase         TEXT NOT NULL DEFAULT 'idle',
  phase_seq     INTEGER NOT NULL,
  park_reason   TEXT,
  job_id        INTEGER REFERENCES jobs (id),
  job_fresh     INTEGER NOT NULL DEFAULT 0,
  slot          INTEGER NOT NULL DEFAULT 0 CHECK (slot IN (0, 1)),
  slot_seq      INTEGER,
  queued_seq    INTEGER,
  effect_id     INTEGER REFERENCES effects (id),

  approved      INTEGER NOT NULL DEFAULT 0,
  approved_hash TEXT,
  approval_no   INTEGER NOT NULL DEFAULT 0,
  approved_by   TEXT,
  approved_seq  INTEGER,
  max_work      INTEGER NOT NULL DEFAULT 0,
  max_env       INTEGER NOT NULL DEFAULT 0,
  work_used     INTEGER NOT NULL DEFAULT 0,
  env_used      INTEGER NOT NULL DEFAULT 0,

  pr            TEXT NOT NULL DEFAULT 'none',
  pr_number     INTEGER,
  pr_gen        INTEGER NOT NULL DEFAULT 0,
  branch        TEXT,
  head_sha      TEXT,
  up_to_date    INTEGER NOT NULL DEFAULT 1,
  diff_fp       TEXT,
  owner_lane    INTEGER NOT NULL DEFAULT 0,
  owner_ok      INTEGER NOT NULL DEFAULT 0,
  owner_reviews TEXT,
  observed_at   INTEGER,
  observed_seq  INTEGER,
  observe_due   INTEGER,

  ci            TEXT NOT NULL DEFAULT 'none',
  ci_retried    INTEGER NOT NULL DEFAULT 0,
  ci_red        INTEGER NOT NULL DEFAULT 0,
  ci_since      INTEGER,
  ci_seen       TEXT,
  rev_at        INTEGER NOT NULL DEFAULT 0,
  pinned        INTEGER NOT NULL DEFAULT 0,
  merge_sha     TEXT,
  merge_rec     TEXT,
  lane          TEXT NOT NULL DEFAULT 'factory',
  hard          INTEGER NOT NULL DEFAULT 0,
  rev_open      TEXT NOT NULL DEFAULT '[]',
  rev_fresh     TEXT NOT NULL DEFAULT '[]',
  rev_yes       TEXT NOT NULL DEFAULT '[]',
  built_by      INTEGER,
  after         TEXT NOT NULL DEFAULT '[]',
  merged_over   TEXT,
  expects       TEXT NOT NULL DEFAULT '[]',

  -- SlotShape
  CHECK (slot = 0 OR phase IN ('merge', 'ci', 'merging')),
  CHECK (phase NOT IN ('merge', 'merging') OR slot = 1),
  CHECK ((slot = 1) = (slot_seq IS NOT NULL)),
  -- OneJob: a job exactly in the two job phases (its kind is checked in code)
  CHECK ((phase IN ('build', 'review')) = (job_id IS NOT NULL)),
  -- WorkNeedsApproval
  CHECK (phase NOT IN ('build', 'ci', 'review', 'owner', 'queued', 'merge', 'merging')
         OR (approved = 1 AND approved_hash IS spec_hash)),
  -- MergeRecorded
  CHECK ((phase = 'merged') = (merge_rec IS NOT NULL)),
  -- budgets
  CHECK (work_used BETWEEN 0 AND max_work),
  CHECK (env_used BETWEEN 0 AND max_env),
  CHECK ((phase = 'parked') = (park_reason IS NOT NULL)),
  CHECK ((pr = 'none') = (pr_number IS NULL)),
  -- Queue's SlotShape: the queue is exactly the waiting tickets
  CHECK ((phase = 'queued') = (queued_seq IS NOT NULL))
);
-- one ticket holds the merge slot
CREATE UNIQUE INDEX one_slot ON tickets (slot) WHERE slot = 1;
CREATE INDEX queue ON tickets (queued_seq) WHERE phase = 'queued';
CREATE INDEX due ON tickets (observe_due) WHERE pr = 'open';
CREATE UNIQUE INDEX pr_of ON tickets (pr_number) WHERE pr = 'open';
CREATE INDEX active_tickets ON tickets (id) WHERE archived = 0;
-- what the alarm's fault read visits (server/do.ts): an archived parked ticket is
-- done with, unless it was merged outside, whose fault ends only on acknowledgement
CREATE INDEX unsettled ON tickets (id) WHERE phase NOT IN ('idle', 'merged')
  AND (phase != 'parked' OR archived = 0 OR park_reason = 'merged-outside');
-- what loadForEvent walks (server/store.ts): active tickets only, skipping held and parked
CREATE INDEX working ON tickets (id) WHERE phase NOT IN ('idle', 'hold', 'parked', 'merged');
-- what GET /tickets walks (server/owner.ts): live tickets and recent merges in merge order
CREATE INDEX listed ON tickets (id) WHERE archived = 0 AND phase != 'merged';
CREATE INDEX recent_merged ON tickets (phase_seq DESC) WHERE archived = 0 AND phase = 'merged';
CREATE TRIGGER tickets_phase_insert BEFORE INSERT ON tickets
  WHEN NEW.phase NOT IN ('idle', 'build', 'ci', 'review', 'owner', 'queued', 'merge', 'merging', 'merged', 'hold', 'parked')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.phase'); END;
CREATE TRIGGER tickets_phase_update BEFORE UPDATE OF phase ON tickets
  WHEN NEW.phase NOT IN ('idle', 'build', 'ci', 'review', 'owner', 'queued', 'merge', 'merging', 'merged', 'hold', 'parked')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.phase'); END;
CREATE TRIGGER tickets_park_reason_insert BEFORE INSERT ON tickets
  WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END;
CREATE TRIGGER tickets_park_reason_update BEFORE UPDATE OF park_reason ON tickets
  WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-work', 'budget-env', 'pr-closed', 'merged-outside', 'workflow-change', 'token-leak')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.park_reason'); END;
CREATE TRIGGER tickets_pr_insert BEFORE INSERT ON tickets
  WHEN NEW.pr NOT IN ('none', 'open', 'closed')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.pr'); END;
CREATE TRIGGER tickets_pr_update BEFORE UPDATE OF pr ON tickets
  WHEN NEW.pr NOT IN ('none', 'open', 'closed')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.pr'); END;
CREATE TRIGGER tickets_ci_insert BEFORE INSERT ON tickets
  WHEN NEW.ci NOT IN ('none', 'pending', 'pass', 'fail', 'error')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.ci'); END;
CREATE TRIGGER tickets_ci_update BEFORE UPDATE OF ci ON tickets
  WHEN NEW.ci NOT IN ('none', 'pending', 'pass', 'fail', 'error')
  BEGIN SELECT RAISE(ABORT, 'invalid tickets.ci'); END;

CREATE TABLE jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id     INTEGER NOT NULL REFERENCES tickets (id),
  kind          TEXT NOT NULL,
  approval_no   INTEGER NOT NULL,
  cause         TEXT NOT NULL,
  inputs        TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'queued',
  park_reason   TEXT,
  gen           INTEGER NOT NULL DEFAULT 0,
  max_gen       INTEGER NOT NULL CHECK (max_gen >= 1),
  token         INTEGER,
  runner_id     INTEGER REFERENCES runners (id),
  leased_at     INTEGER,
  expires_at    INTEGER,
  head_at_lease TEXT,
  result        TEXT,
  outcome       TEXT,
  usage         TEXT,
  created_seq   INTEGER NOT NULL,
  settled_seq   INTEGER,
  listed_head   TEXT,
  outside       TEXT NOT NULL DEFAULT '[]',
  seat          TEXT,

  -- LeaseShape: leased, a live token and a holder go together
  CHECK ((state = 'leased') = (token IS NOT NULL)),
  CHECK ((token IS NOT NULL) = (runner_id IS NOT NULL)),
  CHECK (gen <= max_gen),
  CHECK ((state = 'succeeded') = (outcome IS NOT NULL)),
  CHECK ((state = 'parked') = (park_reason IS NOT NULL))
);
-- one live job per ticket and review seat, and one job per runner
CREATE UNIQUE INDEX live_job ON jobs (ticket_id, COALESCE(seat, 'build')) WHERE state IN ('queued', 'leased');
CREATE UNIQUE INDEX runner_job ON jobs (runner_id) WHERE state = 'leased';
-- reviews before builds, then oldest first ('review' sorts after 'build')
CREATE INDEX waiting_jobs ON jobs (kind DESC, created_seq) WHERE state = 'queued';
CREATE INDEX expiring ON jobs (expires_at) WHERE state = 'leased';
-- the tripwire's last successful build (server/diagnose.ts BUILT)
CREATE INDEX built ON jobs (settled_seq) WHERE kind = 'build' AND outcome IN ('pushed', 'no-change');
-- the review jobs, newest first, for an outside reviewer's list (core/outside.ts)
CREATE INDEX review_jobs ON jobs (created_seq) WHERE kind = 'review';
-- two live jobs of a ticket are both reviews; it also fires when an upsert updates a row
CREATE TRIGGER jobs_side_by_side BEFORE INSERT ON jobs
  WHEN NEW.state IN ('queued', 'leased') AND EXISTS (SELECT 1 FROM jobs WHERE ticket_id = NEW.ticket_id AND id != NEW.id AND state IN ('queued', 'leased') AND (kind != 'review' OR NEW.kind != 'review'))
  BEGIN SELECT RAISE(ABORT, 'two live jobs outside a review'); END;
CREATE TRIGGER jobs_seat_insert BEFORE INSERT ON jobs
  WHEN NEW.seat IS NOT NULL AND NEW.seat NOT IN ('claude', 'instinct')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.seat'); END;
CREATE TRIGGER jobs_seat_update BEFORE UPDATE OF seat ON jobs
  WHEN NEW.seat IS NOT NULL AND NEW.seat NOT IN ('claude', 'instinct')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.seat'); END;
CREATE TRIGGER jobs_kind_insert BEFORE INSERT ON jobs
  WHEN NEW.kind NOT IN ('build', 'review')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.kind'); END;
CREATE TRIGGER jobs_kind_update BEFORE UPDATE OF kind ON jobs
  WHEN NEW.kind NOT IN ('build', 'review')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.kind'); END;
CREATE TRIGGER jobs_cause_insert BEFORE INSERT ON jobs
  WHEN NEW.cause NOT IN ('approve', 'review-changes', 'ci-failed', 'conflict', 'build-failed', 'no-change', 'ci-passed')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.cause'); END;
CREATE TRIGGER jobs_cause_update BEFORE UPDATE OF cause ON jobs
  WHEN NEW.cause NOT IN ('approve', 'review-changes', 'ci-failed', 'conflict', 'build-failed', 'no-change', 'ci-passed')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.cause'); END;
CREATE TRIGGER jobs_state_insert BEFORE INSERT ON jobs
  WHEN NEW.state NOT IN ('queued', 'leased', 'succeeded', 'parked')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.state'); END;
CREATE TRIGGER jobs_state_update BEFORE UPDATE OF state ON jobs
  WHEN NEW.state NOT IN ('queued', 'leased', 'succeeded', 'parked')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.state'); END;
CREATE TRIGGER jobs_park_reason_insert BEFORE INSERT ON jobs
  WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-env', 'cancelled')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.park_reason'); END;
CREATE TRIGGER jobs_park_reason_update BEFORE UPDATE OF park_reason ON jobs
  WHEN NEW.park_reason IS NOT NULL AND NEW.park_reason NOT IN ('budget-env', 'cancelled')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.park_reason'); END;
CREATE TRIGGER jobs_outcome_insert BEFORE INSERT ON jobs
  WHEN NEW.outcome IS NOT NULL AND NEW.outcome NOT IN ('pushed', 'no-change', 'model-failed', 'workflow-refused', 'token-leak', 'approve', 'changes')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.outcome'); END;
CREATE TRIGGER jobs_outcome_update BEFORE UPDATE OF outcome ON jobs
  WHEN NEW.outcome IS NOT NULL AND NEW.outcome NOT IN ('pushed', 'no-change', 'model-failed', 'workflow-refused', 'token-leak', 'approve', 'changes')
  BEGIN SELECT RAISE(ABORT, 'invalid jobs.outcome'); END;

CREATE TABLE runners (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  token_hash    TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  last_seen_at  INTEGER,
  limited       INTEGER NOT NULL DEFAULT 0,
  limited_since INTEGER,
  version       TEXT,
  can           TEXT NOT NULL DEFAULT '["build:factory","review"]',
  asked_at      INTEGER,
  paused_since  INTEGER
);

CREATE TABLE events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,
  kind          TEXT NOT NULL,
  actor         TEXT NOT NULL,
  ticket_id     INTEGER,
  job_id        INTEGER,
  dedup         TEXT UNIQUE,
  payload       TEXT NOT NULL,
  actions       TEXT NOT NULL DEFAULT '[]',
  rejected      TEXT,
  ticket_after  TEXT,
  config_hash   TEXT NOT NULL
);
CREATE INDEX ticket_events ON events (ticket_id, seq);
CREATE INDEX violations ON events (seq) WHERE kind = 'InvariantViolated';
CREATE INDEX account_reports ON events (json_extract(payload, '$.runner'), seq DESC) WHERE kind = 'JobReported' AND rejected IS NULL AND json_extract(payload, '$.result.failed_step') = 'account';
-- the tickets a failed job parked on a budget (server/diagnose.ts FAILED_JOB_PARK)
CREATE INDEX failed_job_parks ON events (seq) WHERE kind IN ('JobReported', 'LeaseExpired') AND rejected IS NULL AND json_extract(ticket_after, '$.park_reason') IN ('budget-work', 'budget-env') AND (instr(actions, '"BuildFail"') > 0 OR instr(actions, '"BuildEnvFail"') > 0 OR instr(actions, '"ReviewEnvFail"') > 0);
CREATE INDEX runner_recoveries ON events (json_extract(payload, '$.runner'), seq DESC) WHERE kind = 'RunnerRecovered' AND rejected IS NULL;
-- the failed CI readings of pull requests, by their time: the flaky-test alarm is raised from the last week's
CREATE INDEX ci_failures ON events (ts) WHERE kind = 'PrObserved' AND rejected IS NULL AND json_extract(payload, '$.ci.state') = 'fail';
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER events_kind_insert BEFORE INSERT ON events
  WHEN NEW.kind NOT IN ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed', 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled', 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported', 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved', 'PrObserved', 'MainObserved', 'BranchAnswered', 'MergeAnswered', 'EffectFailed', 'InvariantViolated', 'HistoryStarted', 'FixProposed', 'FixChecked', 'FixStep', 'DoorSet', 'OutsideReviewed', 'SeatsSet', 'SeatReported', 'PauseSet')
  BEGIN SELECT RAISE(ABORT, 'invalid events.kind'); END;
CREATE TRIGGER events_rejected_insert BEFORE INSERT ON events
  WHEN NEW.rejected IS NOT NULL AND NEW.rejected NOT IN ('stale-token', 'not-enabled', 'invalid', 'duplicate', 'invariant')
  BEGIN SELECT RAISE(ABORT, 'invalid events.rejected'); END;

CREATE TABLE effects (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL,
  ticket_id     INTEGER,
  payload       TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'pending',
  attempts      INTEGER NOT NULL DEFAULT 0,
  due           INTEGER NOT NULL,
  error         TEXT,
  created_seq   INTEGER NOT NULL,
  result_seq    INTEGER,
  started_at    INTEGER,
  fault_id      INTEGER
);
CREATE INDEX effects_due ON effects (due) WHERE state = 'pending';
-- live Notify effects (pending or running), for dueEffects IN_ORDER and notifying()
CREATE INDEX live_notify ON effects (id) WHERE kind = 'Notify' AND state IN ('pending', 'running');
-- a ticket's CI reruns, for its CI timeout
CREATE INDEX reruns ON effects (ticket_id) WHERE kind = 'RerunCi';
-- failed effects whose effect-failed fault is not raised yet
CREATE INDEX unraised ON effects (id) WHERE state = 'failed' AND fault_id IS NULL;
CREATE TRIGGER effects_kind_insert BEFORE INSERT ON effects
  WHEN NEW.kind NOT IN ('MergePr', 'UpdateBranch', 'RerunCi', 'ProbeMain', 'Notify', 'PostStatus')
  BEGIN SELECT RAISE(ABORT, 'invalid effects.kind'); END;
CREATE TRIGGER effects_kind_update BEFORE UPDATE OF kind ON effects
  WHEN NEW.kind NOT IN ('MergePr', 'UpdateBranch', 'RerunCi', 'ProbeMain', 'Notify', 'PostStatus')
  BEGIN SELECT RAISE(ABORT, 'invalid effects.kind'); END;
CREATE TRIGGER effects_state_insert BEFORE INSERT ON effects
  WHEN NEW.state NOT IN ('pending', 'running', 'done', 'failed', 'dropped')
  BEGIN SELECT RAISE(ABORT, 'invalid effects.state'); END;
CREATE TRIGGER effects_state_update BEFORE UPDATE OF state ON effects
  WHEN NEW.state NOT IN ('pending', 'running', 'done', 'failed', 'dropped')
  BEGIN SELECT RAISE(ABORT, 'invalid effects.state'); END;

CREATE TABLE faults (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class         TEXT NOT NULL,
  subject       TEXT NOT NULL,
  detail        TEXT NOT NULL,
  raised_seq    INTEGER NOT NULL,
  acked_seq     INTEGER,
  resolved_seq  INTEGER,
  notified_at   INTEGER,
  notify_count  INTEGER NOT NULL DEFAULT 0,
  issue_number  INTEGER
);
CREATE UNIQUE INDEX open_fault ON faults (class, subject) WHERE resolved_seq IS NULL;
CREATE INDEX fault_subjects ON faults (class, subject, raised_seq);
CREATE TRIGGER faults_class_insert BEFORE INSERT ON faults
  WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review', 'after', 'flaky-test')
  BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END;
CREATE TRIGGER faults_class_update BEFORE UPDATE OF class ON faults
  WHEN NEW.class NOT IN ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve', 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak', 'builds-failing', 'slow-query', 'doctor', 'no-review', 'after', 'flaky-test')
  BEGIN SELECT RAISE(ABORT, 'invalid faults.class'); END;

-- The doctor's proposals (#406): core/types.ts ProposalRow, spec Door. Its text is never changed.
CREATE TABLE proposals (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  parent          INTEGER NOT NULL REFERENCES tickets (id),
  park_seq        INTEGER NOT NULL,
  parent_approval INTEGER NOT NULL,
  proposer        INTEGER NOT NULL REFERENCES runners (id),
  proposed_at     INTEGER NOT NULL,
  after_merge     TEXT NOT NULL,
  title           TEXT NOT NULL,
  body            TEXT NOT NULL,
  answers         TEXT NOT NULL DEFAULT '[]',
  state           TEXT NOT NULL DEFAULT 'open',
  reason          TEXT,
  ticket          INTEGER REFERENCES tickets (id),
  -- a fix is a ticket from its approval on, and no sooner
  CHECK ((ticket IS NULL) = (state IN ('open', 'dropped'))),
  CHECK ((reason IS NOT NULL) = (state IN ('dropped', 'lapsed')))
);
-- one proposal for a park, one unfinished fix for a ticket, one proposal for a fix
CREATE UNIQUE INDEX one_per_park ON proposals (parent, park_seq);
CREATE UNIQUE INDEX live_fix ON proposals (parent) WHERE state IN ('open', 'approved');
CREATE UNIQUE INDEX fix_ticket ON proposals (ticket);
CREATE INDEX proposed ON proposals (proposed_at);
CREATE TRIGGER proposals_after_merge_insert BEFORE INSERT ON proposals
  WHEN NEW.after_merge NOT IN ('retry', 'supersede')
  BEGIN SELECT RAISE(ABORT, 'invalid proposals.after_merge'); END;
CREATE TRIGGER proposals_after_merge_update BEFORE UPDATE OF after_merge ON proposals
  WHEN NEW.after_merge NOT IN ('retry', 'supersede')
  BEGIN SELECT RAISE(ABORT, 'invalid proposals.after_merge'); END;
CREATE TRIGGER proposals_state_insert BEFORE INSERT ON proposals
  WHEN NEW.state NOT IN ('open', 'approved', 'dropped', 'retried', 'superseded', 'lapsed')
  BEGIN SELECT RAISE(ABORT, 'invalid proposals.state'); END;
CREATE TRIGGER proposals_state_update BEFORE UPDATE OF state ON proposals
  WHEN NEW.state NOT IN ('open', 'approved', 'dropped', 'retried', 'superseded', 'lapsed')
  BEGIN SELECT RAISE(ABORT, 'invalid proposals.state'); END;
CREATE TRIGGER proposals_reason_insert BEFORE INSERT ON proposals
  WHEN NEW.reason IS NOT NULL AND NEW.reason NOT IN ('veto', 'timeout', 'park-over', 'door-closed', 'archived')
  BEGIN SELECT RAISE(ABORT, 'invalid proposals.reason'); END;
CREATE TRIGGER proposals_reason_update BEFORE UPDATE OF reason ON proposals
  WHEN NEW.reason IS NOT NULL AND NEW.reason NOT IN ('veto', 'timeout', 'park-over', 'door-closed', 'archived')
  BEGIN SELECT RAISE(ABORT, 'invalid proposals.reason'); END;

CREATE TABLE schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at    INTEGER NOT NULL
);
