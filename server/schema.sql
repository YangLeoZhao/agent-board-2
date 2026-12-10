-- The factory's one SQLite database, inside the Durable Object. The row
-- changes, the event and the effects of one `step` are one transaction
-- (server/store.ts).
--
-- Enumerations are CHECK constraints, and so are the invariants that can be
-- stated over one row: the database refuses a row the spec forbids even if
-- the code has a bug. The same invariants are checked by store.ts after every
-- step and proved by TLC: three independent copies.
--
-- Size: a ticket's whole life is 20 to 60 events, and `ticket_after`, about
-- 1 KB, is the largest column. At 50 merges a day that is a few thousand rows
-- a day.

CREATE TABLE factory (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  halted        INTEGER NOT NULL DEFAULT 0 CHECK (halted IN (0, 1)),
  halt_reason   TEXT CHECK (halt_reason IN ('owner', 'baseline', 'invariant')),
  halt_seq      INTEGER,
  main_sha      TEXT,
  main_seen_at  INTEGER,
  baseline_sha  TEXT,
  baseline      TEXT NOT NULL DEFAULT 'unknown'
                CHECK (baseline IN ('unknown', 'probing', 'green', 'red')),
  next_token    INTEGER NOT NULL DEFAULT 1,
  config_hash   TEXT NOT NULL,
  tick_at       INTEGER NOT NULL DEFAULT 0,
  CHECK ((halted = 1) = (halt_reason IS NOT NULL))
);

CREATE TABLE tickets (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  spec_hash     TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  created_seq   INTEGER NOT NULL,
  archived      INTEGER NOT NULL DEFAULT 0,

  phase         TEXT NOT NULL DEFAULT 'idle' CHECK (phase IN
                ('idle', 'build', 'ci', 'review', 'owner', 'queued',
                 'merge', 'merging', 'merged', 'hold', 'parked')),
  phase_seq     INTEGER NOT NULL,
  park_reason   TEXT CHECK (park_reason IN
                ('budget-work', 'budget-env', 'pr-closed', 'merged-outside')),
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

  pr            TEXT NOT NULL DEFAULT 'none' CHECK (pr IN ('none', 'open', 'closed')),
  pr_number     INTEGER,
  pr_gen        INTEGER NOT NULL DEFAULT 0,
  branch        TEXT,
  head_sha      TEXT,
  up_to_date    INTEGER NOT NULL DEFAULT 1,
  diff_fp       TEXT,
  owner_lane    INTEGER NOT NULL DEFAULT 0,
  owner_ok      INTEGER NOT NULL DEFAULT 0,
  owner_review_sha TEXT,
  observed_at   INTEGER,
  observed_seq  INTEGER,
  observe_due   INTEGER,

  ci            TEXT NOT NULL DEFAULT 'none'
                CHECK (ci IN ('none', 'pending', 'pass', 'fail', 'error')),
  ci_retried    INTEGER NOT NULL DEFAULT 0,
  ci_red        INTEGER NOT NULL DEFAULT 0,
  ci_since      INTEGER,
  ci_seen       TEXT,
  rev_ok        INTEGER NOT NULL DEFAULT 0,
  rev_at        INTEGER NOT NULL DEFAULT 0,
  rev_fp        TEXT,
  rev_job_id    INTEGER REFERENCES jobs (id),
  pinned        INTEGER NOT NULL DEFAULT 0,
  pinned_sha    TEXT,
  merge_sha     TEXT,
  merge_rec     TEXT,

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

CREATE TABLE jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id     INTEGER NOT NULL REFERENCES tickets (id),
  kind          TEXT NOT NULL CHECK (kind IN ('build', 'review')),
  approval_no   INTEGER NOT NULL,
  cause         TEXT NOT NULL CHECK (cause IN
                ('approve', 'review-changes', 'ci-failed', 'conflict',
                 'build-failed', 'no-change', 'ci-passed')),
  inputs        TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'queued'
                CHECK (state IN ('queued', 'leased', 'succeeded', 'parked')),
  park_reason   TEXT CHECK (park_reason IN ('budget-env', 'cancelled')),
  gen           INTEGER NOT NULL DEFAULT 0,
  max_gen       INTEGER NOT NULL CHECK (max_gen >= 1),
  token         INTEGER,
  runner_id     INTEGER REFERENCES runners (id),
  leased_at     INTEGER,
  expires_at    INTEGER,
  head_at_lease TEXT,
  result        TEXT,
  outcome       TEXT CHECK (outcome IN
                ('pushed', 'no-change', 'model-failed', 'approve', 'changes')),
  usage         TEXT,
  created_seq   INTEGER NOT NULL,
  settled_seq   INTEGER,

  -- LeaseShape: leased, a live token and a holder go together
  CHECK ((state = 'leased') = (token IS NOT NULL)),
  CHECK ((token IS NOT NULL) = (runner_id IS NOT NULL)),
  CHECK (gen <= max_gen),
  CHECK ((state = 'succeeded') = (outcome IS NOT NULL)),
  CHECK ((state = 'parked') = (park_reason IS NOT NULL))
);
-- one live job per ticket, and one job per runner
CREATE UNIQUE INDEX live_job ON jobs (ticket_id) WHERE state IN ('queued', 'leased');
CREATE UNIQUE INDEX runner_job ON jobs (runner_id) WHERE state = 'leased';
-- reviews before builds, then oldest first ('review' sorts after 'build')
CREATE INDEX waiting_jobs ON jobs (kind DESC, created_seq) WHERE state = 'queued';
CREATE INDEX expiring ON jobs (expires_at) WHERE state = 'leased';

CREATE TABLE runners (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL UNIQUE,
  token_hash    TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  last_seen_at  INTEGER,
  limited       INTEGER NOT NULL DEFAULT 0,
  limited_since INTEGER,
  version       TEXT
);

CREATE TABLE events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            INTEGER NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN
                ('TicketCreated', 'TicketEdited', 'Approved', 'Stopped', 'Halted', 'Resumed',
                 'TicketArchived', 'FaultAcked', 'RunnerRegistered', 'RunnerDisabled',
                 'LeaseGranted', 'RunnerLimited', 'RunnerRecovered', 'JobReported',
                 'LeaseExpired', 'CiTimedOut', 'FaultRaised', 'FaultResolved',
                 'PrObserved', 'MainObserved',
                 'BranchAnswered', 'MergeAnswered', 'EffectFailed',
                 'InvariantViolated')),
  actor         TEXT NOT NULL,
  ticket_id     INTEGER,
  job_id        INTEGER,
  dedup         TEXT UNIQUE,
  payload       TEXT NOT NULL,
  actions       TEXT NOT NULL DEFAULT '[]',
  rejected      TEXT CHECK (rejected IN
                ('stale-token', 'not-enabled', 'invalid', 'duplicate', 'invariant')),
  ticket_after  TEXT,
  config_hash   TEXT NOT NULL
);
CREATE INDEX ticket_events ON events (ticket_id, seq);
CREATE INDEX violations ON events (seq) WHERE kind = 'InvariantViolated';
CREATE INDEX account_reports ON events (json_extract(payload, '$.runner'), seq DESC) WHERE kind = 'JobReported' AND rejected IS NULL AND json_extract(payload, '$.result.failed_step') = 'account';
CREATE INDEX runner_recoveries ON events (json_extract(payload, '$.runner'), seq DESC) WHERE kind = 'RunnerRecovered' AND rejected IS NULL;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

CREATE TABLE effects (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  kind          TEXT NOT NULL CHECK (kind IN
                ('MergePr', 'UpdateBranch', 'RerunCi', 'ProbeMain', 'Notify', 'PostStatus')),
  ticket_id     INTEGER,
  payload       TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending', 'running', 'done', 'failed', 'dropped')),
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

CREATE TABLE faults (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class         TEXT NOT NULL CHECK (class IN
                ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve',
                 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck', 'config-mismatch', 'export-failed', 'token-leak')),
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

CREATE TABLE schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at    INTEGER NOT NULL
);
