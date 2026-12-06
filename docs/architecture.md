# Agent Board V2 — Architecture Design (Foundation Draft)

**Status: DRAFT v0.3 — for review and iteration. Nothing in this document is
approved until Leo says so.** This is the foundation document for the V2 build:
Leo directed it on Dec 5, 2026, after walking the 12 principles in §3 one by
one. It will be revised heavily. Reviewers: see §11 (review guide) and §10
(decisions needed from Leo).

**Changelog.** v0.2 (Dec 5, 2026, 23:33 EST): Leo ruled the storage shape —
a key-value current-state store plus a history table (§3.2, §6), replacing
v0.1's pure append-only log with folded projections. D6 narrowed accordingly.
v0.3 (Dec 5–6, 2026): three adversarial review passes (spec
conformance / storage / failure modes) fought out on PR #1. Decisive
findings applied throughout; §7 rows that overclaimed downgraded to what
the mechanisms actually deliver; D2/D4/D5 recommendations flipped on
evidence, D3's struck, D6 conditioned. D1–D7 were then ruled by Leo as
**guidance** (§10) — defaults that work proceeds on, explicitly open to
evidence-based challenge from any reviewer, with Leo arbitrating.

**Placement note.** This document lives at `docs/architecture.md` under a
formal exemption in `scripts/text-budget.sh` (D1, Leo’s guidance, Dec 6,
2026): its own cap is 2,000 lines, it is excluded from the 250-line total,
and the exemption **expires 2027-06-30** — after that date the script
applies the normal 60-line budget until the exemption is deliberately
renewed. Its long-term fate is anyway distillation: settled parts move
into `DESIGN.md` and `spec/*.tla`, and this file shrinks or is archived.

**Relationship to existing documents.**

- `DESIGN.md` is the vision and rules document. This document *implements* it:
  component shapes, the job contract, the build order and the four decisions in
  `DESIGN.md` are taken as given, not re-argued.
- `spec/Ticket.tla` and `spec/Lease.tla` are the source of truth for every
  state transition. Every state machine in §5 is drawn from those files action
  for action. Where this document proposes something the specs do not yet
  contain, it is marked **PROPOSED — spec change first**, per `CLAUDE.md`.
- `research/agent-board-v1-analysis.md` is the V1 evidence base (incident
  catalogue §2, recommendations §3). §7 of this document maps its incidents to
  mechanisms.
- `research/open-source-factories/` holds the 20 factory studies. Each
  principle names its sources.

---

## 0. Design laws

These are not aspirations. Each is enforced by a named mechanism, and a design
that violates one is rejected in review.

1. **A prompt is not a control.** Any rule that matters is code, a spec action,
   a GitHub setting, or a database constraint. If a behaviour is described only
   in prose an agent reads, it does not exist. (V1: 35 of 51 review rules were
   doc-only — analysis §2.1.)
2. **Code does the mechanics; the model does judgment.** (`DESIGN.md` rule 1.)
   The model writes code and reviews diffs. Git, GitHub, CI, leases, retries,
   routing and merges are code. No LLM sits in any control path.
3. **The spec comes first.** Every state transition is a TLA+ action in
   `spec/`, checked by TLC in CI; `core/` mirrors it action for action, proven
   by the conformance test (`DESIGN.md`, "Spec to code").
4. **Execution is the only merge gate.** CI on the exact tree that will land
   decides merges. Reviews — human or model — are inputs with defined weight
   per tier, never a substitute for execution, and never parsed out of prose.
5. **One lifecycle, one writer, one store.** A ticket has exactly one state,
   owned by one module, mutated by one writer, held as current facts with
   every change recorded in one history (§3.2). Every other view (board,
   GitHub statuses, metrics) is derived from those two tables.
6. **Fail stop, never fail silent.** An invariant violation, a missing
   permission, or an exhausted budget stops the affected item, writes a fault
   record, and pings the owner. Nothing retries an error forever; nothing
   swallows one. (V1's `tickQuietly` is the anti-pattern — analysis §2.3.)
7. **The owner can always stop and override.** Leo can halt the whole factory
   in one action and stop, edit, or approve any ticket, recorded as data —
   the specced human actions today. A general force-any-state action is
   **PROPOSED — spec change first** (`Factory.tla`): forcing e.g. `merged`
   would violate `MergeRecorded`, so the override's exact power is a spec
   question, not a slogan. No claimant lock, epic rule, or lease ever
   outranks the owner. (V1 §2.7: freezing the board took 90 API calls plus
   direct database writes.)
8. **Scope is closed.** V2 does tickets, jobs, reviews and promotions. Every
   other feature arrives later, one at a time, as a spec change first
   (`DESIGN.md`, "Not in version 0"). Accretion is the default failure mode of
   every factory studied (Fusion: 860k LOC; SuperPlane: ~1.68M LOC); the
   defence is refusing surface, not organising it.

---

## 1. System architecture

### 1.1 Components

Taken from `DESIGN.md` ("Components"), with responsibilities sharpened:

| Part | Responsibility | May not |
|---|---|---|
| `spec/` | TLA+ specs + TLC configs. The source of truth for transitions, invariants, budgets. | — |
| `core/` | Pure TypeScript reducers: one function per spec action, same name, guard and effect. No I/O, no clock, no randomness. This is the *decide* step of the reconciler (§3.1). | Touch storage, network, or time |
| `server/` | One Cloudflare Worker + **one Durable Object** (the single writer for tickets, jobs, leases). Holds the facts store + history (§3.2), runs the reconcile loop, checks invariants after every transition, emits effects through an **outbox**. | Let any other component write state |
| `runner/` | Runs on Leo's Mac. Starts one container per job, does git and GitHub itself (outside the container), reports structured facts back. | Hold model keys inside the job container; let a job write its own result record |
| `prompts/` | Build and review prompts, ≤60 lines each (text budget). Judgment input only — never control flow. | Encode a rule that matters (Law 1) |
| Job container | One per job. Runs the model session against a checked-out tree. Holds **no secrets**. | Push, merge, or hold tokens |
| Proxy | Adds the model API key to model calls from containers. The only holder of that key. | — |
| GitHub | Required checks, branch protection, CODEOWNERS, merges pinned to head SHA. Two GitHub Apps: **builder** (push branches, open PRs) and **reviewer** (review, merge). Neither can push to main. | — |

### 1.2 Component diagram

```mermaid
flowchart TB
    Leo["Leo — human gates<br/>approve · owner-lane approval · halt"]
    subgraph GH["GitHub"]
        PR["Pull requests<br/>branch protection · required checks"]
        CI["CI — Actions<br/>tests the exact tree"]
        CO["CODEOWNERS<br/>owner paths"]
    end
    subgraph SRV["server/ — Cloudflare"]
        W["Worker — HTTP API<br/>webhooks · board UI"]
        DO["Durable Object — single writer<br/>reconcile loop · facts + history · outbox"]
        PX["Proxy — model key only"]
        W --> DO
    end
    subgraph MAC["runner/ — Leo's Mac"]
        R["Runner host process<br/>git + GitHub via Apps<br/>outside the container"]
        subgraph JOB["one container per job"]
            M["Model session<br/>no secrets"]
        end
        R --> JOB
    end
    Leo -->|"approve / stop (typed API)"| W
    Leo -->|"owner approval"| PR
    DO -->|"effects via outbox:<br/>lease job"| R
    R -->|"builder App: push branch, open PR"| PR
    R -->|"facts: job results, heartbeats"| W
    JOB -->|"model calls"| PX
    PR --> CI
    CI -->|"check results (facts)"| W
    CO -->|"owner-lane classification"| PR
    DO -.->|"reviewer App: review + merge"| PR
```

Notes on the diagram:

- **All state writes funnel through the Durable Object.** The Worker is a
  stateless front door; the runner never writes state, it *reports facts*;
  GitHub facts (CI results, pushes, closes) arrive as webhooks and polls.
  Facts are inputs. Only the DO turns facts into transitions.
- **Effects leave through the outbox** (pattern already named in `DESIGN.md`):
  a transition that needs the outside world (lease a job, call a merge)
  writes its facts (CAS) and history rows, plus an outbox row, in the same
  storage transaction. An
  effect executor drains the outbox; effects are idempotent (§3.8), so a
  crash between "transition applied" and "effect sent" is a retry, not a
  wedge. This is the direct negation of V1's fused tick, where merge, verify,
  mark and notify were one step and a failure in the least important step
  blocked the most important (analysis §2.3).
- **Two GitHub identities, split by power.** Builder can push branches and
  open PRs; reviewer can review and merge. A compromised or confused builder
  session cannot merge; a reviewer session cannot push code. Neither can push
  to main — main moves only through a merge the server requested at a pinned
  SHA. **One executor for the merge call: the server**, via the reviewer App
  (the dashed edge in the diagram). The runner drains only runner-bound
  outbox effects (lease a job) and **never holds reviewer credentials** —
  v0.2's diagram also routed the merge effect to the runner, giving the
  merge two executors; that ambiguity is deleted.

### 1.3 Deployment shape

- Server: Cloudflare Worker + Durable Object, with the DO's own SQLite
  storage as the write store (D6, Leo’s guidance — §10). Hosting is `DESIGN.md`
  decision 4.
- Runner fleet: Leo's Mac (16-inch Intel MacBook Pro) is the v0 fleet. The
  runner protocol is the interface kept stable longest (analysis §3.5), so
  more runners are a config change, not a redesign.
- **Fleet offline is a normal state, not an incident.** The fleet is one
  laptop: it sleeps, travels, and runs out of battery. With no runner
  eligible, jobs wait under the `no-runner` reason (§5.1) — visibly
  waiting, never displayed as busy. Server-side work continues: merges of
  already-green PRs, approvals, holds, and drift recording do not need the
  runner. On wake, recovery is re-lease from facts, rate-limited so a
  weekend of expired jobs does not fire at once. Lease expiry while zero
  runners are eligible charges the environment class, not the job's
  generation budget (**PROPOSED — `Lease.tla` change**, §5.2).
- Sandbox: one VM per job (Lima, §3.9) — Leo’s guidance (Dec 6, 2026):
  Lima for all v0 jobs, not Docker.

---

## 2. The reconcile loop

Everything the factory does happens inside one loop in the Durable Object.
There is no other control path: no driver session, no cron-driven LLM, no
side channel. (V1's coordinator was an LLM session following prose, and the
prose went stale silently — analysis §2.9.)

```mermaid
flowchart TB
    T["Trigger<br/>cron tick · webhook · runner report · human command"]
    S["1 · SNAPSHOT<br/>current facts + recorded external facts<br/>each fact read recorded: ok or failed"]
    D{"2 · DECIDE — core/ pure reducers<br/>which spec actions are enabled?"}
    R["Route by fixed precedence<br/>human commands → external answers → factory steps"]
    G{"3 · Guards + invariants<br/>spec guards · budgets · hold flag"}
    X["DEFER — snapshot incomplete<br/>or world changed: re-snapshot, back off"]
    A["4 · APPLY — one storage transaction<br/>write facts (CAS) · append history · enqueue outbox"]
    O["5 · EFFECTS — outbox drain<br/>lease job · GitHub merge call · status post"]
    F["Facts return as new events<br/>job results · CI results · pushes · closes"]
    T --> S --> D
    D -->|"none enabled"| IDLE["idle until next trigger"]
    D -->|"one or more"| R --> G
    G -->|"snapshot stale / read failed"| X --> S
    G -->|"pass"| A --> O --> F --> T
```

The loop's contract:

- **Snapshot.** The DO reads its current facts (§3.2) plus the external facts the
  decisions need (PR state, CI state, runner liveness). Every read is recorded
  in the snapshot as *ok* or *failed*. A decision that needs a failed read is
  not taken — the loop defers with backoff (Optio's `deferWithBackoff`). V1
  acted on half-read state routinely; the Dec 5 overnight stall was a read/
  permission failure silently converted into "no merges marked."
- **Decide is pure; apply checks the snapshot is still live.** Snapshot
  assembly *does* read — current facts plus the external facts the
  decisions need, each read recorded ok or failed (Optio's WorldSnapshot
  does exactly this, GitHub reads included). The purity law sits on
  **decide**: no I/O, no clock — the snapshot goes in, actions come out,
  which is what makes decisions unit-testable and replayable. Safety sits
  on **apply**: the snapshot carries a version watermark (the history
  `seq`, §3.2), and a decision is published only if the watermark has not
  moved since the snapshot was taken. Anything changed underneath →
  the decision is invalidated, discarded, and the loop re-snapshots —
  never forced through. (v0.3 briefly banned reads between snapshot and
  apply instead; Leo's correction, Dec 5, 23:57 EST — the field's pattern
  is snapshot → pure decide → liveness check at apply, and the ban made
  torn reads a correctness problem the watermark check already solves.)
- **Decide.** `core/` reducers are pure: snapshot in, candidate actions out.
  "Candidate" means the spec action's guard holds. Decide never mutates.
- **Precedence is fixed** (so two enabled actions never race): human
  commands (approve/edit/stop/halt) → answers from GitHub (merge
  ok/refused) → environment facts → job outcomes → factory steps. Facts
  that invalidate guards (a moved head, a closed PR) are applied *before*
  any action whose guard they falsify — v0.2 ranked environment facts last,
  which would have let `RequestMerge` fire on a head the factory already
  knew had moved, rescued only by GitHub's pinned-SHA refusal. Two
  qualifications: precedence orders **spec-enabled actions only** (the
  spec itself disables `Edit`/`Stop` during `merging`, whatever the table
  says), and within one ticket's human commands the order is `Stop` >
  `Edit` > `Approve`. Within a class, ticket order is by creation
  sequence. The precedence table is code, reviewed like code.
- **Apply is a liveness check, not a force.** Apply succeeds only if the
  snapshot's watermark (history `seq` at snapshot time) is still the
  current `seq` — i.e. *nothing* changed, not just the keys being
  written. That breadth is deliberate: a guard may read a key the action
  never writes (the factory hold is the standing example), and a per-key
  CAS on written keys alone would let a merge decision publish into a
  hold that landed mid-decision (write-skew). The cost is false
  conflicts — a decision discarded because an unrelated ticket moved —
  accepted at V2's write volume (thousands/day); if volume ever makes
  them hurt, narrow the check to the action's read set, never to its
  write set alone. Inside the single-writer DO the check is also what
  keeps the same reducer code correct if the writer is ever split.
- **Invariants are checked after every transition** (`DESIGN.md`, "Spec to
  code" §3). A violation stops the ticket, writes a fault, pings Leo. It
  never logs-and-continues.

---

## 3. The twelve principles

Each principle states: the rule, the mechanism, the V1 failure it kills, its
sources, and its open questions. Leo approved this framing on Dec 5, 2026.

### 3.1 Principle 1 — Deterministic reconciler: snapshot → pure decide → CAS execute

**Statement.** Routing, matching, retrying, merging — every control decision —
is a pure function over a snapshot, applied by compare-and-swap. No LLM
decides anything in the control path. Every applied decision is logged with
the rule that fired.

**Mechanism.**

- The loop is §2. *Decide* is `core/`: one exported function per TLA+ action
  (`Approve`, `BuildPush`, `RequestMerge`, …), each returning either "not
  enabled" or the action's effect on state — the same name, guard and effect
  as the spec (conformance-proven, `DESIGN.md`).
- **Routing is a table, not a model.** V1's router was an LLM; identical
  situations routed differently on different ticks. In V2 the routing rules
  are an ordered rule list in `core/` (e.g. "a review job goes to a runner
  whose capability set includes `review` and whose model family differs from
  the builder's on risk tiers" — §3.4). The rule list is finite, reviewable,
  and unit-tested against recorded snapshots (§3.10, replay).
- **Decision records.** Every applied action appends a decision record to
  the history table: snapshot version, action, rule id, and the guard
  values that made it enabled. "Why did it do that?" is a query, not an
  investigation.
- **The coordinator is this loop.** Driver, promoter and nightly reporting
  from V1 become: this loop (control), plus read-only scheduled summaries
  over the history (reporting). Summaries may be LLM-written; they control
  nothing.

**V1 failure killed.** The fused ~578-line `factoryTickRun` chaining routing,
reviewing, merging, marking and metrics, wedging for a night on one missing
permission (analysis §2.3); the LLM router's inconsistent matching; the
LLM-session coordinator whose stale prose held three promotion batches on
Dec 5 (analysis §2.9).

**Sources.** Optio (snapshot → pure decide → CAS execute; steal-list #1);
Symphony (stateless reconciler); the V1 analysis §3.4 ("a reconciler, not
nudges; a scheduler, not a session").

**Open questions.** None for Leo at v0 — `DESIGN.md` already fixes this shape
(single-writer DO, pure `core/`). Reviewers: attack the precedence table
(§2) — is it total? Can two human commands conflict inside one tick?

### 3.2 Principle 2 — Key-value current state, plus a history of every change

**Statement (Leo, Dec 5, 2026).** Current state lives in a key-value store:
every fact about an entity is a key, and a state change overwrites that
key's value — status going `pending → live` is one value update. "What is
true right now" is therefore a lookup, never a replay. Alongside it, a
history table records **every** state change — for every ticket, every
epic, every initiative — so "how did it get here" is always answerable.
Neither table alone is the design; the pair is.

**Mechanism.**

- **Facts table (the current snapshot).** Columns: `entity_type`
  (`ticket` / `epic` / `initiative` / `job` / `lease` / `factory`),
  `entity_id`, `key`, `value` (JSON), `version` (per-key, incremented on
  every write), `updated_by`, `updated_at`. The reconciler's snapshot (§2)
  is a read of the facts it needs, stamped with the history `seq` as its
  watermark; Apply publishes only if that watermark is still current
  (§2). Per-key `version` remains the storage-level counter — it is what
  the client replica's conflict detection compares (§6.4).
  (`epic` / `initiative` are reserved in the enum but have **no v0
  writers** — §8 puts both post-v0; the shape is Leo's, the scope is
  `DESIGN.md`'s. Entity ids are never reused, so a recycled id can never
  restart version counters under a new entity — no ABA hole.)
- **Two kinds of keys.** *State keys* hold the latest value and are
  overwritten: `status`, `assignee`, `head_sha`, `lease_holder`. *Record
  keys* are keyed by their own id and accumulate, never overwritten:
  a verdict is stored under `verdict:<diff_fingerprint>` — the diff, not
  the SHA, because `UpdateBranch` changes the SHA while the verdict
  stands (§3.6); an approval under `approval:<id>`. Record keys are the
  evidence — overwriting one would destroy exactly what V1 lost in the
  PR #103 / #406 incidents.
- **The key registry.** The classification is not a convention: a registry
  in code enumerates every legal (entity_type, key) with its kind (state /
  record / transient), its one writer, and whether it is source or
  derived. Derived keys (e.g. the `approved` / `rev_ok` booleans the phase
  machine reads) are stamped with the record id they derive from, so a
  guard never reads a cache whose source can't be named. **A write to an
  unregistered key is rejected** — an invariant violation at write time
  (Law 6), not a default. (v0.2's "unclassified defaults to record" was
  unimplementable — a record key needs an id scheme an unclassified write
  doesn't have — and unsafe where it did execute: misclassified
  high-churn keys would grow the facts table forever.) *Transient* keys
  (runner `last_heartbeat`, `load`) are history-exempt and rebuild-exempt:
  they are the one class of fact the history table does not record, and
  §3.2's sizing excludes them by design.
- **History table (the audit trail).** Insert-only (enforced: the DO
  exposes no update/delete path for it, and a schema trigger rejects
  UPDATE/DELETE). Columns: `seq` (monotonic per factory, assigned by the
  single writer), `ts`, `entity_type`, `entity_id`, `key`, `kind` (the
  change vocabulary, §6.1), `old_value`, `new_value`, `actor` (human id /
  `server` / runner id / `github`), `causation_seq` (the history row or
  outbox effect this change answers), `schema_v`. Normal operation never
  reads it; it exists for audit, debugging, and rebuilding the facts table.
- **Writes are one transaction.** A state change updates the fact (CAS on
  `version`) and appends its history row in the same storage transaction —
  the two can never diverge. History rows are small: they name a fact and
  its old/new values, never a document. Plans, diffs and transcripts are
  artifacts (§3.3) referenced by id + content hash.
- **Rebuild.** The facts table can be rebuilt from the history table —
  tested by two distinct CI tests, not one: (1) *storage replay* —
  literal reapplication of recorded `new_value` rows in `seq` order,
  equality on (key, value, version), timestamps excluded; its corpus is
  TLC-generated traces plus real tickets once they exist (there is no
  "V1-derived corpus" — V1 never recorded rows in this schema);
  (2) *semantic replay* — reducers re-run over recorded inputs, pinned to
  the recording's reducer version, serving §3.10's evaluation, never the
  storage gate. Transient keys (§3.2 registry) rebuild as absent/expired.
  Storage replay is also the **migration path** (D6): if the physical
  store ever changes, export the history, replay it into the new store,
  and verify with test (1) — painful, but bounded, and built from parts
  the design already requires for archival.
- **Retention arithmetic.** At the sizing above (~5k recorded changes/day,
  old+new JSON ≈ 0.5–1 KB/row) history grows ~1–2 GB/year against a hard
  10 GB per-store cap — years of headroom, but a dated cliff if unmanaged.
  Archival is therefore specified, not implied: export the entity's
  history → verify the export hash → delete the local rows → keep a
  tombstone row (entity id, final `seq`, final version counters, export
  hash). A storage-watermark fault (Law 6) fires at ~70% of cap.
- **Scaling path.** v0: one writer, one store — sized for one team's
  volume (V1 peaked at ~54 PRs/day; thousands of changes/day, trivial for
  SQLite). Growth path, in order: (1) read replicas out for UI/reporting
  so reads never touch the writer; (2) one DO per repository if a single
  writer ever becomes the bottleneck; (3) partition by entity only if (2)
  is outgrown. Each step preserves the same schema and reducer code. We
  do not build (2) or (3) now (Law 8).
- **Physical store — per D6 (Leo’s guidance).** The two tables live in the Durable
  Object's own SQLite storage. **D1 has no role in V2** — it was the
  rejected alternative (a separate database the DO would call over the
  network); it survives in this document only as V1's store and as the
  comparison D6 was decided against. Also excluded: Cloudflare KV — it
  is eventually consistent, so the `version` checks the reconciler
  depends on (§2) cannot be trusted on it. A second, independent write
  path of any kind would recreate V1's five-status divergence and is
  out regardless.

**V1 failure killed.** Five overlapping status systems (thread heads,
`factory_approvals` + 8 reason codes, `jobs.state`, `gating_leases`,
`pr_status_cache`, plus two GitHub status contexts) disagreeing about one
fact — every "why is this PR not merged?" of the month (analysis §2.6). Also
`MERGED` as a self-reported string consumed by the dependency gate with zero
server-side verification (§2.1): in V2, "merged" exists only as a `MergeOk`
history record written by the server after GitHub's answer.

**Sources.** OpenHands (event-sourced run state); Mastra (source facts /
work item / placement split); V1 analysis rec. 2 ("one lifecycle state,
everything else a projection") and rec. 1 (the board-as-record was V1's best
idea — this generalises it from chatter to *all* state).

**Open questions.** D6 (physical store only — the shape is decided).
Reviewers: is the change-kind enum in §6.1 complete against the spec
actions? Every spec action must have exactly one kind, and every kind
exactly one writer. The key registry (§3.2) must be enumerated before
build; an unregistered key is rejected, never defaulted.

### 3.3 Principle 3 — Plan / execution split: plans are gated artifacts

**Statement.** Nothing executes from a conversation. Work is specified by a
versioned artifact; the artifact passes mechanical checks and a human
approval gate; only then does an executor act on it. Phases hand off
artifacts, never transcripts.

**Mechanism.**

- **The v0 plan artifact is the ticket itself**: its text, its acceptance
  criteria, its `Files likely touched:` scope line (carried from V1, where
  spec citations were machine-validated with a refusal — analysis §1.3).
  The artifact is content-hashed (`spec_hash`, as V1's approvals did). An
  **approval binds to the hash**: any edit makes the approval stale
  (`specOk = FALSE` in `Ticket.tla` — the `Edit` action), and work stops
  until a new approval. Approval is a small event + pointer (§3.2), never a
  copy of the text.
- **Checks before approval is even offered.** The v0 check list is finite
  and named — exactly three checks exist today: cited files exist, the
  scope line parses, `spec_hash` is computable. "Structure complete (why /
  how / what)" is **not** yet a check: it has no finite definition, and
  V1's six-section markdown parse is the cautionary example of prose shape
  masquerading as semantics. It joins the list only when defined as a
  function. A ticket failing a check is not "awaiting approval"; it is
  `idle` with a named defect — the distinction V1 blurred when ungated
  tickets sat in queues looking ready.
- **Phase handoffs are artifacts.** Build consumes the ticket artifact and
  produces a diff (a PR). Review consumes the diff + the ticket artifact —
  not the build session's transcript. CI consumes the exact tree. The merge
  step consumes CI's result + the review record + the approval record. A
  phase cannot be waved through by a confident summary (DoorDash).
- **Design stage — Leo’s guidance (Dec 6, 2026, 00:02 EST); spec change
  still required.** `DESIGN.md` lists "a design stage" under *Not in
  version 0*; Leo's principle as walked through includes LLM-drafted
  plans gated before build, and he has ruled: **risk-path and owner-lane
  tickets get a plan stage at v0** — a `plan` phase prefix (draft →
  checked → approved → build) reusing `Approve`'s hash-binding via a
  `planOk` flag. Low-risk tickets keep ticket + approval as the plan
  gate, recorded as a scoped exception. The spec work (a `Plan.tla` or a
  `Ticket.tla` extension) comes before the build, per the header rule.

**V1 failure killed.** Work starting from under-specified tickets and
mid-flight prose instructions (the driver re-reading a 39,654-char
STANDING.md every 15 minutes as its real spec); approvals silently covering
edited specs (V1 fixed this with `spec_hash` — kept); sessions treating
their own summary as the handoff (analysis §2.4's validation confusion).

**Sources.** DoorDash (artifact-gated phases, steal-list #9); Fabro
(validated graph-as-file, per-stage checkpoints); V1 analysis §1.3
(spec pinning worked — keep it).

**Open questions.** D2 (design stage timing). Reviewers: what mechanical
checks belong in "checks before approval"? The list must be finite and in
code — propose additions as spec/config, not prose.

### 3.4 Principle 4 — Capability-based matching

**Statement.** Agents and runners declare capability sets. The pure matcher
(§3.1) assigns work by capability, then load — never by authorship, never
by "whoever is idle," never by an LLM's impression.

**Mechanism.**

- **Runner registry** (facts, §6): each runner declares `capabilities`
  (enum set: `build`, `review`, plus repo/toolchain tags), `model_family`,
  `lane` (gating vs routine — §3.5), and liveness from heartbeats (never a
  cached presence guess; V1 routed seats to a reviewer whose presence was
  19 hours stale).
- **Matching rules** (ordered, in `core/`):
  1. Job kind must be in the runner's capability set.
  2. Review jobs: the runner's session is fresh (always — §3.8) and, on
     risk-path tiers, its `model_family` differs from the builder's
     (independence is structural, zeroshot/Open SWE).
  3. Gating-lane jobs (reviews, merge answers) are matched before routine
     jobs and never wait behind them.
  4. Among eligible runners: least loaded, then longest idle. Ties break by
     runner id — deterministic, so a decision record fully explains a match.
- **Authorship is not an input.** The matcher does not know who built a PR
  when assigning its review — except the negative rule: never the builder
  (rule 2's freshness covers sessions; the registry records builder identity
  per job precisely so the matcher can exclude it).
- **v0 scope.** `DESIGN.md` v0 is one ticket's loop; multi-ticket scheduling
  is `Factory.tla` (build order step 4). In v0 the matcher chooses among
  runners/models for the one job in flight and enforces review independence.
  Rules 3–4 presuppose a queue that does not exist at v0 — they are
  dispatcher-stage (`Factory.tla`), marked here so nobody implements them
  against a one-job world. The rule table above is written so `Factory.tla`
  can adopt it unchanged.

**V1 failure killed.** Assignment by availability/authorship misrouting work;
the coordinator (a person-shaped bottleneck) holding 12 of 14 review-column
tickets on Nov 19; gating asks starved in the routine lane behind the
`TRIAGE_JOBS_PER_HOUR = 6` cap (asks 8871/8904 never woke their reviewer —
analysis §2.5).

**Sources.** zeroshot (lanes: per-node harness/model choice); Open SWE
(reviewer prep by code); V1 analysis rec. 16 (gating lane separate by
construction).

**Open questions.** Reviewers: what belongs in the capability enum at v0?
Keep it tiny — every tag is a matching dimension forever.

### 3.5 Principle 5 — Budgets and timeouts on every action, enforced by the dispatcher

**Statement.** Every loop, retry and suite runs inside a budget that is a
number in config, checked by code before and during execution. Exhaustion is
a typed outcome (park, with a reason), never a surprise and never an infinite
retry.

**Mechanism.**

- **Per-approval budgets (in `Ticket.tla` today).** Each approval grants
  `MaxWork` rework cycles and `MaxEnv` environment retries. A new approval
  resets both. Exhaustion parks the ticket (`parked`, reason-coded:
  `budget-work` / `budget-env`). These are spec constants, not prompt text —
  changing them is a spec change.
- **Per-job budgets.** Each job carries: wall-clock timeout, lease lifetime
  (§3.8), and a model-spend ceiling. The runner enforces the timeout
  mechanically and reports `failed_step` — the failure class comes from the
  mechanical step that failed, never from prose (`DESIGN.md`, job contract).
  The spend ceiling is enforced by the **proxy**, the only component that
  sees every model call: it meters spend mid-job and severs the session at
  its ceiling. A ceiling no component measures is a number carried, not a
  number enforced (Law 1). **PROPOSED:** a per-ticket *total* spend ceiling
  in the approval grant, next to `MaxWork`/`MaxEnv` — per-job ceilings
  alone bound nothing in aggregate ((MaxWork + MaxEnv + review cycles) ×
  per-job ceiling is a figure nobody should have to compute by hand).
- **Lease-generation budget (in `Lease.tla`).** `MaxGen` leases per job;
  exhaustion parks the job. Crash-looping work cannot burn the fleet.
- **Lane budgets.** Gating traffic (reviews, approvals, merge answers) has
  its own dispatch budget, separate from routine traffic, enforced by the
  dispatcher before leasing: spent budget = no lease + a fault line saying
  so (V1 analysis rec. 19). **Dispatcher-stage, not v0:** at v0's
  one-ticket loop there is no queue for lane rules to order — lanes arrive
  with `Factory.tla`. Model spend: the proxy enforces the monthly cap
  (`DESIGN.md` decision 3). The cap should reach the dispatcher as an
  input (projected burn throttles the routine lane) rather than existing
  only as a cliff the proxy hits — a cap that hard-stops the whole
  factory converts a cost bug into an availability outage.
- **The test suite has a budget too.** CI runtime per repo is tracked as a
  metric over the history. Suite growth past the configured CI-time budget is a
  fault against the *repo config*, surfaced like any other fault — it does
  not silently lengthen every review the way V1's in-session suites did
  (973 of 1,375 wasted minutes were validation contention; review jobs
  1439/1440 died at ~70 minutes with **no verdict at all**).
- **No third budget — D3 resolved by trace (review, Dec 5).** DoorDash's
  trio includes `max_consecutive_no_progress`, and v0.1/v0.2 proposed a
  `MaxNoChange` counter. The spec trace kills it: every path back into a
  build passes through `Rework` (burns `work`) or `EnvRetry` (burns
  `envs`) — there is no cycle in `Ticket.tla` that returns to `build`
  without burning a budget, so a no-progress counter would either never
  fire (a vacuous gate) or double-count `MaxWork`. And `BuildNoChange`
  with an open PR is a *normal* path (the current head stays the
  candidate), so the counter risks parking healthy tickets. **D3 (§10):
  rely on `MaxWork`/`MaxEnv`; revisit only if a future action re-enters
  a job without passing through either. Leo’s guidance (Dec 6, 2026,
  00:02 EST), on the condition that the cycles stay auditable — they
  do by construction: every `BuildNoChange`, rework, and env retry is a
  history row (§6.1) and `work_used`/`env_used` are facts (§6.2), so a
  no-progress pattern is a query over history — visible in §3.10's
  metrics and available to any retro — without being a gate.**
- **PROPOSED — spec change first: kill the `UpdateBranch` bounce; test
  the merged result once, at merge time.** As specced today,
  `UpdateBranch` increments nothing and bounces every in-`merge` ticket
  back to `ci` on every advance of main — N waiting tickets × every
  landing × full CI, each ticket behaving exactly as specified. That is
  the Dec 5 Actions burn (1,802 of 2,000 minutes) as a spec-compliant
  emergent property. The fix is structural, not a budget (Leo's question,
  Dec 6, 2026, 00:00 EST; the pattern is Gas Town's Refinery, Open SWE's
  merge queue, and V1 analysis rec. 7): a waiting PR spends **zero** CI
  when main advances. When it reaches the front of the merge queue, the
  factory trial-merges it onto current main and runs CI **once, on the
  combined tree** — that one run covers every advance that happened while
  it waited. A textual conflict spends no CI at all: the trial merge
  fails mechanically and the ticket goes back to build to fix it, then
  re-queues. A clean merge still gets the combined run, because clean
  textual merges can be semantically broken (main changes a signature in
  one file; the PR calls it the old way from another — git merges it
  cleanly, the tree doesn't compile). Skipping the combined check on
  clean merges would trade the CI burn for a red main. Batching (§5.5's
  train) amortizes further: one combined run per batch, bisect on red.
  `upToDate` stops being a continuously maintained guard and becomes a
  fact checked once, by construction, at trial-merge. A per-ticket CI
  counter stays as a **backstop** (a PR that keeps failing combined CI
  and re-queuing parks with reason `budget-ci`), not the primary control.

**V1 failure killed.** Infinite poison retries (a poisoned approval retried
its error every 15 minutes indefinitely); unbounded CI burn (1,802 of 2,000
Actions minutes in ~25 hours before anyone modelled cost — analysis §2.10);
reviews dying at time caps with no verdict (§2.4). Budgets in V1 were
intentions; here they are dispatcher-checked numbers.

**Sources.** DoorDash (budget trio, steal-list #9); V1 analysis rec. 12
(retry budgets per fault class) and rec. 19 (budgets enforced by the
dispatcher).

**Open questions.** D3. Reviewers: are `MaxWork`/`MaxEnv` defaults per-tier
or global? (Spec constants today are global; tier-varied budgets are a
config question the spec must answer explicitly.)

### 3.6 Principle 6 — Human gates are typed, evidence-bound, exactly-once; the hold degrades, never freezes

**Statement.** Risky actions wait for a human decision recorded as a typed
object bound to the exact evidence it approves. The factory-wide hold drops
the system to propose-only; it never requires surgery and never blinds the
operator.

**Mechanism.**

- **Approval (per ticket).** The `Approve` action (§5.1): a human approves a
  ticket *at its current `spec_hash`*. The record is a record key plus a
  history row (actor, ticket, hash, budget grant). Work runs only while the
  approval is current (`WorkNeedsApproval` invariant: a busy phase implies
  `approved ∧ specOk`).
- **Review approval is bound to the diff.** The review approves *the PR's
  own diff*, and a verdict counts only for the head the job started on
  (`jobFresh`). Updating the branch from main keeps the diff, so the review
  stands; any push that changes the diff clears `revOk` (`OtherPush`).
  This is Fusion's "approval consumed only against the current diff
  fingerprint" expressed in the spec's own terms: diff identity, not head
  SHA alone — updating from main changes the SHA but not the fingerprint.
- **Owner lane.** A diff touching CODEOWNERS paths routes to the `owner`
  phase and merges only with the owner's GitHub approval of the current
  diff (`OwnerMerge` invariant). This is also V2's **protected-paths**
  mechanism (§4): the factory's own governance files (specs, budgets,
  workflow config) are owner paths, so no agent-driven PR can change the
  rules it runs under without Leo. Owner-lane PRs are the one place review
  is a *gate* rather than advisory (§4).
- **Exactly-once merge.** `RequestMerge` fires only from `merge` with all
  guards green; the call names the head SHA (pinned merge — `PinnedMerge`,
  negative control `Ticket.nopin`); GitHub's answer (`MergeOk`/`MergeRefused`)
  is recorded once, with the merge record `mrec` capturing the facts at the
  moment of merge. There is no second path to "merged."
- **Per-ticket hold.** `Edit` and `Stop` cancel the job in flight and hold
  the ticket — from any phase except while a merge call is out (then the
  command queues until the call returns; `HumanTurn`). Leo-only and
  initiative-level decisions stay Leo's: they are owner-lane by
  construction, and no grant, relay, or agent post can substitute (V1's
  PR #406 lesson: a relayed "Leo said yes" is not an approval).
- **Factory hold (degrade, not freeze).** **PROPOSED — spec change first
  (`Factory.tla`): no hold action exists in `Ticket.tla` today.** A single
  factory-scope record, `HoldSet{by, reason}`, flips the reconciler's mode:
  in held mode the decide step may emit only *propose* actions (open no
  leases, start no jobs, make no merge calls) while snapshot, drift
  detection (§3.7), reporting and the board keep updating. Clearing it is
  one `HoldCleared` record. Contrast V1's freeze: 90 tickets blocked one
  by one plus direct database writes for the last 12, and a holding epic
  that refused the state by design (analysis §2.7).

**V1 failure killed.** PR #103 (merged on a mislabelled blocker), PR #406
(relayed reservation executed under a general grant), PR #430 (merged at a
head with an open REQUEST CHANGES) — all three were approval-semantics
failures, not code failures. Plus PR #557's four-step ceremony to record a
verdict the register would only accept in one exact form, and PR #488's
missing review path ("owner lane: route to leo" as a dead end — in V2 the
owner lane is a phase with an exit, §5.1).

**Sources.** Fusion (evidence-bound, exactly-once approvals, steal-list #3);
shipmill (degrade-not-freeze hold, steal-list #8); Open SWE (allow-list read
from the default branch only — owner identity comes from GitHub/CODEOWNERS,
never from the PR being judged).

**Open questions.** None structural. Reviewers: verify §5.1's table — is
there *any* path to `merging` that does not pass `RequestMerge`'s guards?
(TLC says no within bounds; check the doc against the spec anyway.)

### 3.7 Principle 7 — Continuous drift detection; detection and decision stay separate

**Statement.** The world changes outside the factory: people push, merge
other PRs, close PRs by hand. Those changes are *facts* the reconciler
consumes — detected continuously, recorded as events, and re-decided from
the updated snapshot. The detector never decides; the decider never polls.

**Mechanism.**

- **Drift sources.** GitHub webhooks (push, PR closed, main advanced, check
  completed) as the fast path; a slow poll of open PRs as the backstop
  (webhooks get lost; the poll makes loss a delay, not a divergence).
- **Drift is already in the spec.** `Ticket.tla` models the environment as
  adversarial actions: `OtherPush` (head moved → `jobFresh = FALSE`,
  `revOk` cleared, CI back to pending), `MainAdvances` (`upToDate = FALSE`),
  `OtherClose` (`pr = closed` → the ticket parks via `PrClosed`). V2's
  contribution is operational, not conceptual — with the guarantee stated
  at the strength the mechanism actually provides: the poll *reconciles
  current state* (PR open/closed, head SHA, main tip), so persistent
  changes always reach the facts. Transient transitions between polls (a
  PR closed and reopened, a force-push rewound before the next poll) are
  explicitly **not** captured — webhooks are lossy and the poll sees only
  the present. No guard today depends on a transient transition; one that
  ever does needs webhook-only handling, named at the time.
- **Stale verdicts die mechanically.** A review or CI result that arrives
  for a moved head is not "wrong," it is *stale*: `jobFresh` is false, so
  `ReviewApprove` degrades to "back to `ci`" instead of counting. No agent
  judgment is involved in discarding it.
- **The merge re-checks at the last moment.** `MergeRecheck`,
  `UpdateBranch` and the pinned SHA mean drift discovered late costs a CI
  cycle, never a wrong merge (`MainGreen`: the merged tree passed CI and
  was up to date with main).

**V1 failure killed.** Status fragmentation (§2.6) was drift by another
name: the board and GitHub told different stories because board state was
written by sessions, not derived from GitHub facts. Also the class of
"merged-looking board, blank GitHub page" for session PRs (fixed late in
V1 by board-411/412; in V2, GitHub statuses are derived from the facts,
§3.2, so the two cannot diverge silently).

**Sources.** Open SWE (reconciler cancelling runs whose completion signal
never arrived); Symphony (reconciliation stops runs whose issue left an
active state); Optio (never act on stale truth).

**Open questions.** Reviewers: webhook-vs-poll — what poll interval makes
 worst-case drift latency acceptable without burning API budget? Propose a
number with reasoning.

### 3.8 Principle 8 — Idempotent workers, leased claims, fencing

**Statement.** Work is claimed atomically, held under a lease with a
monotonic fencing token, and reported exactly once. The guarantee, at the
strength the spec actually proves: a zombie's late *report* is rejected by
fencing, and a zombie's *push* is treated as an external push
(`OtherPush`) that mechanically invalidates outstanding verdicts. A
zombie's work can still land on the branch — what it cannot do is make
its stale verdict count. (v0.2 claimed "neither duplicate work nor land a
stale result"; `Ticket.tla`'s own `OtherPush` comment contradicts that,
and duplicated work is routine — it is why `MaxGen` exists.)

**Mechanism** (all of it in `Lease.tla` today).

- **Claim.** `Lease(r, j)`: an idle runner takes a queued job; the server
  issues a fresh token from a single monotonic counter (`next`), records
  the holder, increments the job's generation `gen`. Inside the single-
  writer DO this is one transaction — the atomic-upsert claim (Optio) with
  no lock service. (shipmill's CAS git refs solve the same problem for a
  GitHub-only store; V2 has a real writer, so it uses the simpler form.)
- **Fencing.** Every report carries its lease token. The server accepts a
  report only for a leased job and only with the live token (`Accepts`:
  `st = leased ∧ tok[j] = m.tok`). A zombie whose lease expired and was
  re-issued holds a dead token; its late report is rejected by arithmetic,
  not by anyone noticing (Fusion's fencing epochs; invariant
  `NoStaleAccept`, negative control `Lease.nofence`).
- **Expiry is untimed in the spec** — the server *may* expire any lease at
  any moment, which is exactly the zombie-generating condition, and the
  spec still proves `AllSettle`: every job ends succeeded or parked despite
  crashes and zombies. Operationally the runner heartbeats every 30s and
  is considered down after 120s of silence (four missed beats — long
  enough to ride out a sleep/wake flap, short enough that a dead runner
  costs minutes, not V1's 19 stale hours); lease expiry uses that bound.
- **Idempotency.** Delivery is a set in the spec (`net`): repeated and
  reordered reports are modelled, and only the first *acceptable* delivery
  changes state; after `Deliver`, the job is no longer leased, so a
  duplicate report fails `Accepts` and is dropped. The runner-side mirror:
  the build push is compare-and-swap on the head the job started from
  (`BuildPush`), so a retried push cannot double-apply.
- **Runner-written results.** The runner, not the model, writes the job
  result (`DESIGN.md` job contract): build `{pushed, failed_step}`, review
  `{sha, verdict, findings}`. A result is data with a schema. Failure
  classification follows the contract's `failed_step`: a malformed or
  rejected result is `failed_step: "model"` — a `BuildFail`/`ReviewChanges`
  outcome that burns `MaxWork`, per `Ticket.tla`'s own comment ("output the
  runner rejects"). Environment failures are clone / sandbox / network /
  push-CAS only. (v0.2 classified malformed output as env; that would park
  tickets as environment failures and quarantine the wrong thing when a
  model emits garbage.)
- **Fresh session per job.** A job is a new container and a new model
  session (analysis rec. 15). State lives in the store and git, never in a
  surviving session — so "replace the worker" and "restart the worker" are
  the same operation.

**V1 failure killed.** Runners double-running when a crash fell between the
board write and the completion mark; the FIX verdict machinery carrying
0 of 1,049 jobs because completion semantics lived in prose; verdicts
regex-parsed from posts in three places with three patterns (analysis
§2.1–2.2) — replaced by one typed result, one acceptance rule.

**Sources.** Open SWE (exactly-once event claims); Fusion (fencing epochs);
shipmill / Optio (atomic claims); V1 analysis rec. 16 (leases with expiry
and fencing tokens).

**Open questions.** Reviewers: `Lease.tla` bounds leases per job by
`MaxGen` globally; should review jobs get a different generation budget
than build jobs? Answer in the spec, not in config drift.

### 3.9 Principle 9 — Sandboxed execution; ephemeral identity

**Statement.** Every job runs in an isolated sandbox with an ephemeral
identity scoped to that job. A misbehaving or compromised job can touch
only its own checkout.

**Mechanism.**

- **One container per job** (`DESIGN.md`): the container holds the model
  session and the checkout — and **no secrets**. The model key is added by
  the proxy at call time; GitHub tokens never enter the container: the
  runner host process (outside the container) performs git pushes and
  GitHub calls itself, under the builder/reviewer App identities. **The
  host owns `.git`:** it creates the checkout and the container receives a
  worktree whose git metadata it cannot write — otherwise "the runner
  does git itself" is a boundary made of the attacker's files (a
  container-written `.git/config` or hooks directory is consumed by the
  host's git under the host's identities).
- **Ephemeral, per-job identity.** GitHub App installation tokens are
  short-lived and scoped per job; the container's filesystem is its
  worktree, mounted read-write for the checkout and read-only or absent
  for everything else; no host keys, no `~/.ssh`, no personal accounts —
  Leo's Mac users are never reused as job identities.
- **On Leo's Mac, honestly — Leo’s guidance (Dec 6, 2026): a lightweight
  VM (Lima) for every job at v0, not Docker.** The review's argument,
  which Leo accepted: v0's repo set is the factory's own governance repo
  (then finance-harness), so the first tier that exists is the protected
  tier; and the blast radius of an escape is the *host's* identities —
  the reviewer App that can merge, the proxy holding the model key —
  which do not vary by tier. Docker shares a kernel (on the Mac, the
  Docker Desktop VM every job shares); Lima gives each job its own VM
  boundary. Cost accounting: VM start ≈ 15–30s per job, *inside* the
  job's wall-clock budget (§3.5), so the tradeoff is visible in metrics
  instead of being absorbed silently.
- **Network.** The container reaches the model proxy and nothing else by
  default; a job needing more (package registries) declares it in config
  per repo, not per run.

**V1 failure killed.** V1's runners executed with broad host access and
long-lived credentials; the Dec 4/5 stalls showed the flip side of
permission coupling (one token's missing scope wedging the factory). V2's
answer is both directions at once: jobs get *less* ambient power (sandbox,
ephemeral tokens), and the server's steps degrade per-permission instead of
wedging (§3.11).

**Sources.** V1 analysis rec. 12 (containment beats supervision: per-job
scoped short-lived tokens, policy enforced outside the agent); DESIGN.md
(job container holds no secrets — already decided; this principle extends
it to the Mac runner reality Leo asked about).

**Open questions.** None on strength — **D4 is Leo’s guidance (Dec 6,
2026): Lima for all v0 jobs.** Remaining detail for the build: VM image
contents and reuse policy (fresh image per job vs snapshot-restore),
which is config, reviewed like code.

### 3.10 Principle 10 — Observable by default; every run reconstructable

**Statement.** Logs, metrics and traces are not instrumentation added
later: they are the history table (§3.2) read three ways. Any run — build,
review, merge, or a night of factory operation — can be reconstructed
end-to-end from records the system wrote while doing it.

**Mechanism.**

- **Structured records, always.** Every transition, decision (§3.1),
  job lifecycle change, gate evaluation and fault is a history row with
  actor, causation and payload. There is no "debug mode"; the record is the
  product of normal operation (V1 proved the value: the review-timeout
  diagnosis existed only because per-job metrics were recorded —
  analysis §1.7).
- **Decision records persist even when nothing acts on them.** Tier
  classification (files → tier → required gates) is stored per PR at
  decision time, including for auto-approved low-risk work (OpenHands:
  record the risk verdict whether or not policy acts on it). "Why was
  this allowed to merge?" is always answerable after the fact.
- **Metrics are derived from history**: cycle time (approve→merged), rework rate,
  cost per merged PR, CI minutes, lease expiry rate, drift latency — and
  **time-to-owner-awareness** for faults: both Dec 4/5 stalls were
  recorded promptly and *surfaced* hours late; recording was never the
  gap. A fault reaches Leo over a channel independent of the system being
  monitored (not the board, not the Worker — a direct out-of-band ping);
  an unacknowledged fault re-pings at 15 minutes and escalates at 60.
  These are the headline measures (`DESIGN.md` build order step 3;
  analysis rec. 19) — never PRs opened or tokens spent.
- **Condensation as an event.** A long model session that approaches its
  context limit appends a summary artifact and continues from it, instead
  of dying at a timeout with no verdict (V1's ~70-minute review jobs,
  1439/1440). **PROPOSED mechanism:** condensation is *runner-driven* —
  the runner checkpoints context at a token threshold and starts the
  continuation session from the summary. If the model session has to
  choose to condense, this is a prompt-level mitigation, not a mechanism,
  and §7's review row must say so. The summary is an artifact (§3.3):
  referenced by the job, hash-pinned, and the job's result still comes
  from the runner's structured record — condensation preserves context,
  it never *becomes* the verdict.
- **Replay.** Every job records its inputs (ticket hash, head SHA, config
  versions, prompt version, model). A failure's *inputs and state* are
  re-runnable exactly; a model re-run is a re-execution (a new sample),
  evaluated by the replay benchmark — not a replay. Model/harness changes
  are evaluated against a 20–30 ticket replay benchmark built from
  recorded jobs before adoption (analysis rec. 14, 20). Replay is a job
  type, not a side tool.

**V1 failure killed.** `tickQuietly` swallowing every tick error into a log
line; silent failure as a design habit (§2.3); cost blindness (§2.10);
debugging by memory and board archaeology.

**Sources.** OpenHands (verdicts persisted as events; condensation);
V1 analysis rec. 14/19/20.

**Open questions.** Reviewers: which metrics are *release-blocking* for
the cutover (§9) vs merely reported? Keep the blocking set at the three
`DESIGN.md` names: cycle time, rework rate, cost per merge.

### 3.11 Principle 11 — Compensation over wedging; the merge pipeline

**Statement.** Failure produces a compensating transition that restores a
consistent state — never a half-applied change left hanging, and never one
step's failure blocking unrelated steps. Merge, verify, mark and notify are
separate idempotent steps.

**Mechanism.**

- **Compensation is in the state machine, not in error handlers.**
  `MergeRefused` returns the ticket to `merge` (or parks it);
  `UpdateBranch` conflict routes to a build that resolves it; `PrClosed`
  parks the ticket and a new approval starts a *new* PR rather than
  resurrecting a closed one; `BuildEnvFail` retries the environment, not
  the work. Every failure class in `Ticket.tla` has a named next state —
  there is no "error" sink state.
- **Failure classification before action.** Every failed run is labelled
  by mechanism: `BASELINE` (unmodified main is red), `CHANGE` (this diff),
  or `ENVIRONMENT` (clone/sandbox/network/push-CAS — `failed_step` values).
  A red baseline quarantines the *host/repo*, never the tickets on it
  (analysis rec. 10). Classification is derived from the runner's
  structured result plus a scheduled validation of unmodified main —
  never from an agent's narrative.
- **Steps are separable.** Recording a merge, posting GitHub statuses, and
  notifying are distinct outbox effects (§1.2). A missing permission fails
  its own effect, writes a fault, and retries on its own budget — the
  merge it describes is already recorded in the history. This is the precise
  negation of Dec 5's board-368 coupling (merge-marking refused because a
  *status post* lacked permission; five PRs waited 446–643 minutes).
- **The v0 merge pipeline (per ticket).** CI runs on the exact head tree;
  strict base (branch up to date) is required by GitHub; the merge call is
  pinned to the head SHA. The gate therefore evaluates *the tree that will
  land* — the post-squash property (Gas Town) in v0 form, since v0 merges
  one PR at a time.
- **PROPOSED — spec change first (`Factory.tla`): the batch train.**
  When several tickets share main, promotion becomes a batch: trial-merge
  the batch, run CI on the combined result (the exact tree that lands),
  and on failure **bisect the batch** to isolate the offending PR instead
  of wedging the train (Gas Town Refinery; V1's staging train, analysis
  §1.6, is the proven shape). Level barriers ending in checkpoints, with
  **typed debt** (SWE-AF: partial failure becomes severity-rated data
  attached to downstream work, never a silent drop), belong to the same
  future spec — epics and dependencies are out of v0 scope (`DESIGN.md`).

**V1 failure killed.** The Dec 4 stall (7 PRs unmarked for want of a
Contents permission; waits 63–533 min) and the Dec 5 overnight stall
(board-368; §2.3); merge/verify/mark as one fused step; failed batches
wedging instead of bisecting.

**Sources.** Gas Town (post-squash gates + bisecting batches, steal-list
#12); SWE-AF (checkpoints + typed debt, steal-list #10); V1 analysis
rec. 11 (separate idempotent steps) — and V1's own staging train, which
worked and is kept in spirit.

**Open questions.** Reviewers: is per-ticket merge at v0 acceptable to
Leo given the staging train was a V1 strength? **D5 (§10)** — the choice
is v0 simplicity (DESIGN.md as written) vs carrying the train forward
immediately. This document follows DESIGN.md; flagging, not deciding.

### 3.12 Principle 12 — Declarative desired state; the loop converges

**Statement.** A ticket plus its approval *declares* the desired end state:
"this spec, implemented, reviewed, merged." Nobody scripts the steps. The
reconciler (§2) compares desired with actual every cycle and takes the one
next action that closes the gap — and keeps doing so as the world drifts
(§3.7) until the ticket settles.

**Mechanism.**

- **Desired state is data**: the ticket artifact (§3.3), its approval, and
  the spec's definition of done (`merged`, with `mrec` proving the merge
  met every gate). Intermediate states are not goals; they are the gap,
  made visible.
- **Convergence is a proved property, not a hope.** `Ticket.tla`'s
  `Settles`: every run ends `merged` or waiting on a human (no livelock,
  no deadlock). `Lease.tla`'s `AllSettle`: every job ends succeeded or
  parked despite crashes and zombies. A change that breaks a settle
  property fails CI — convergence regressions are build failures. Stated
  honestly: `Settles` proves the *machine* never livelocks — it does not
  prove work reaches a human's attention. Waiting on a human therefore
  carries a clock: a ticket in a human-waiting phase past its configured
  age (defaults: owner phase 4h — PR #395 sat 4h + 4h; approval wait 24h)
  raises a fault, which reaches Leo by §3.10's out-of-band rule. And one
  composition gap is open: `Settles` is proved for `Ticket.tla` alone,
  but `Lease.tla` can park a job (`MaxGen` out) with no Ticket action
  mapping job-parked → ticket-parked. **PROPOSED — spec change first:** a
  `JobParked` action (job parked ⇒ ticket → `parked`, reason
  `budget-leases`) or a composed `Factory.tla` before build-order step 2;
  until then `budget-leases` is an unspecced reason (§5.1).
- **Self-correction is the same loop.** Drift (§3.7), failures (§3.11) and
  budget exhaustion (§3.5) all re-enter as facts; the decider needs no
  special cases for them. There is exactly one place where "what happens
  next" is computed.
- **Humans change the declaration, not the machinery.** Approve, edit,
  stop, halt: each is a change to desired state or its budgets, recorded
  as an event. Nobody reaches inside a running loop — including Leo
  (whose override is *stronger* for being a recorded input, §3.6, Law 7).

**V1 failure killed.** Imperative drift: five subsystems each pushing
state around, a coordinator session improvising sequencing from prose,
and "waiting" states that were actually dead ends (PR #488's missing
review path). In V2 a ticket that is not merged and not waiting on a
named human or a named budget is a spec violation — by construction it
cannot exist.

**Sources.** Kubernetes-style reconciliation as built by Optio; Symphony's
control loop; the spec's own `Settles`/`AllSettle` properties.

**Open questions.** None at v0. Reviewers: `Settles` is proved within
TLC's small bounds (DESIGN.md, "What TLC proves") — state plainly in
review whether you accept bounded proof + runtime invariant checks as
sufficient, or want larger bounds for specific actions.

---

## 4. Gate integrity

The principles above assume the gates themselves work. V1's most repeated
silent failure was a green gate that never fired. Four mechanisms defend
the gates:

**A note on "tier" (v0.3).** The spec knows exactly one lane distinction:
`ownerLane`. Every other tier reference in §3 (risk-path tiers, per-tier
budgets, secret-touching tiers) names a classifier this document does not
yet define — no enum, no inputs, no binding to a spec guard. Until that
classifier is defined **as data** (file-path table → tier enum → per-tier
guard deltas) with spec actions for gate evaluation and CI timeout, read
every such reference as PROPOSED, and read v0 as having two lanes: owner
and non-owner. V1 imported its tier vocabulary into prose the same way
(§2.1 of the analysis); the vocabulary is not the mechanism.

1. **Mutation-tested safeguards (negative controls).** Already the repo's
   practice: `Ticket.nostrict`, `Ticket.nopin` and `Lease.nofence` each
   remove one safeguard and CI *requires* TLC to find the violation; if a
   control stops failing, its safeguard has become vacuous and CI fails.
   This is Cole Medin's and nicolasmelo1's mutation-testing applied to the
   spec layer — and it extends: every new gate (tier rule, budget,
   protected path) ships with the mutation that should make it fire,
   including an **INCONCLUSIVE** verdict: if the harness cannot tell
   (infra failure vs real failure), the gate reports inconclusive and
   blocks, rather than guessing pass or fail. CI flakiness is modelled in
   the spec (`CIDone` is nondeterministic); the *classification* of a CI
   result (test failure vs infrastructure failure) is mechanical, from
   the runner's structured record.
2. **Protected paths.** The merge gate refuses agent-driven merges that
   touch the factory's own governance — `spec/`, budget config, workflow
   config, this repo's `DESIGN.md`/`CLAUDE.md` — except through the owner
   lane (§3.6). The factory cannot rewrite its own rules and merge the
   rewrite. (Cole Medin's `protected_paths`, closing the incident class
   where a reviewed delivery rewrote the engineering rules and merged.)
3. **Tightening-only policy.** Gate configuration (budgets, tier lists,
   capability requirements) may be *tightened* by an ordinary change;
   *loosening* one is itself an owner-lane change. Direction is computed
   mechanically over the config diff (nicolasmelo1's `POLICY_ONLY_TIGHTENS`)
   — an agent cannot relax a rule to go green, and a reviewer need not
   spot the direction by eye. **PROPOSED until the config schema exists:**
   the per-key order relations (numeric budgets: numeric; tier lists: set
   inclusion; capability requirements: undefined today) must be enumerated
   per key before this is a mechanism rather than a direction.
4. **Holdout fence.** Acceptance scenarios for gate behaviour live outside
   the builder's reach: stored where build/review job containers cannot
   read them (separate store, runner-side only), run by a named runner-side
   holdout executor (a job kind of its own), and grown by one scenario per
   escaped defect. Holdouts are **never mounted** into a job container, so
   there is nothing to "observe" being read — a leak is defined
   mechanically: a holdout string appearing in a job artifact, checked at
   report time, is a fault. (Cole Medin's holdout fence; analysis rec. 8:
   acceptance tests live outside the builder's reach, and test-file diffs
   are judged separately from code diffs — test changes on gate-critical
   paths are risk-tier by default.)

---

## 5. State machines

Every machine below is drawn from `spec/*.tla`. The diagram is a picture;
the table is the contract. If they disagree, the spec wins and the doc is
wrong — say so in review.

### 5.1 Ticket lifecycle (`spec/Ticket.tla`)

Phases: `idle, build, ci, review, merge, owner, merging, merged, hold,
parked`. Busy phases (`build, ci, review, merge, merging`) imply a current
approval (`WorkNeedsApproval`). Rest phases (`idle, hold, parked, owner,
merged`) are done or a human's turn — waiting is always on a *named* human
or a *named* budget (§3.12).

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> build: Approve
    hold --> build: Approve
    parked --> build: Approve (new approval, budgets reset)
    build --> ci: BuildPush / BuildNoChange (PR open)
    build --> build: BuildFail rework / BuildEnvFail retry / BuildNoChange (no PR)
    build --> parked: budget out / PrClosed
    ci --> review: CiSeen pass, not reviewed
    ci --> merge: CiSeen pass, reviewed
    ci --> build: CiSeen fail, rework
    ci --> parked: PrClosed / CiSeen fail, budget out
    review --> merge: ReviewApprove, fresh
    review --> ci: verdict stale (head moved)
    review --> build: ReviewChanges, fresh
    review --> review: ReviewEnvFail retry
    review --> parked: budget out / PrClosed
    merge --> ci: MergeRecheck / UpdateBranch
    merge --> build: UpdateBranch conflict, rework
    merge --> review: MergeReview
    merge --> owner: ToOwner
    owner --> merge: FromOwner
    owner --> ci: MergeRecheck
    owner --> parked: PrClosed
    merge --> parked: PrClosed
    merge --> merging: RequestMerge
    merging --> merged: MergeOk
    merging --> merge: MergeRefused
    merging --> parked: MergeRefused, PR closed
    build --> hold: Edit / Stop
    ci --> hold: Edit / Stop
    review --> hold: Edit / Stop
    merge --> hold: Edit / Stop
    owner --> hold: Edit / Stop
    merged --> [*]
```

Transition table (action — actor — guard → effect):

| Action | Actor | From | Guard (essence) | To / effect |
|---|---|---|---|---|
| `Approve` | human | idle, hold, parked | approvals remain | → build; budgets reset; `revOk` cleared; a closed PR is abandoned, build opens a new one |
| `Edit` | human | any except merging, merged | edits remain | spec stale (`specOk = FALSE`); job cancelled; → hold (idle/parked stay) |
| `Stop` | human | any except merging, merged | approved; stops remain | approval withdrawn; job cancelled; → hold |
| `OwnerApprove` | code owner | (no phase change) | owner lane, PR open, not yet approved | `ownerOk = TRUE` for the current diff |
| `BuildPush` | runner fact | build | job fresh; PR not closed; push CAS won | → ci; CI pending; review/owner approvals cleared |
| `BuildNoChange` | runner fact | build | PR not closed | PR open → ci (current head stays the candidate); no PR → rework |
| `BuildFail` | runner fact | build | PR not closed | rework (→ build, `work+1`) or → parked at `MaxWork` |
| `BuildEnvFail` | runner fact | build | PR not closed | env retry (→ build, `envs+1`) or → parked at `MaxEnv` |
| `CIDone` | CI fact | (fact only) | CI was pending | `ci` := pass or fail (either may come — CI is flaky in the model) |
| `CiSeen` | factory | ci | PR open, CI finished | fail → rework; pass + reviewed → merge; pass + unreviewed → review job |
| `ReviewApprove` | runner fact | review | PR open | fresh → merge, `revOk` set under current approval; stale → ci |
| `ReviewChanges` | runner fact | review | PR open | fresh → rework; stale → ci |
| `ReviewEnvFail` | runner fact | review | PR open | env retry or → parked |
| `MergeRecheck` | factory | merge, owner | CI not pass | → ci |
| `MergeReview` | factory | merge | CI pass, review missing | → review job (defensive) |
| `UpdateBranch` | factory | merge | CI pass, reviewed, behind main | → ci (same diff, CI reruns; owner approval may be dismissed by GitHub); conflict → rework |
| `ToOwner` | factory | merge | all green, owner lane, owner approval missing | → owner |
| `FromOwner` | factory | owner | owner approved, CI pass | → merge |
| `RequestMerge` | factory | merge | CI pass, reviewed, up to date, owner satisfied | → merging; merge call pinned to head SHA |
| `PrClosed` | factory | build, ci, review, merge, owner | PR observed closed | → parked |
| `MergeOk` | GitHub answer | merging | PR open; pinned (if `PinnedMerge`); up to date (if `StrictBase`) | → merged; `mrec` records the gate facts at merge |
| `MergeRefused` | GitHub answer | merging | merge not allowed | → merge (PR open) or → parked |
| `OtherPush` | environment | (fact only) | PR open, not merged | head moved: job stale, review + owner approval cleared, CI pending |
| `MainAdvances` | environment | (fact only) | not merged | `upToDate = FALSE` |
| `OtherClose` | environment | (fact only) | PR open, not merged | `pr = closed` (then `PrClosed` parks the ticket) |

Invariants TLC checks (DESIGN.md has the full table): `MainGreen`,
`ReviewedMerge`, `OwnerMerge`, `ApprovedMerge`, `WorkNeedsApproval`,
`OneJob`, `MergeRecorded`, `Settles`, `MergedStays`.

**Reason-coded waiting.** A ticket at rest carries *why* it waits, as data:
`idle` (no approval), `hold` (human stopped/edited — which one, by event),
`parked` + reason (`budget-work`, `budget-env`, `pr-closed`,
`budget-leases` from §5.2), `owner` (named: the code owner), and
`no-runner` (queued work, zero eligible runners — the fleet is one laptop,
§1.3; a ticket waiting on a dead fleet must read as waiting, not busy).
Human-waiting phases carry a wait-age fault (§3.12). This is Terragon's
lesson — *why is this waiting* is a state, not a log search — applied
inside the spec's existing rest phases rather than as new phases.
**PROPOSED — spec change first:** none of the reason codes change
transitions; they are fact fields set by the last change. If reviewers
want them spec-visible, that is a small spec addition. Two honesty notes:
`budget-leases` is currently *unspecced* — the Ticket↔Lease composition
that produces it has no spec action yet (§3.12) — and `no-runner` is new
in v0.3, from the failure-modes review.

### 5.2 Lease / claim machine (`spec/Lease.tla`)

Per job: `st ∈ {queued, leased, succeeded, parked}`, generation `gen`,
live token `tok`, holder. Tokens come from one monotonic counter — no
token is ever reused, for any job.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> leased: Lease — idle runner, new token, gen + 1
    leased --> succeeded: Deliver ok — report token matches
    leased --> queued: Deliver fail or Expire — gen below MaxGen
    leased --> parked: Deliver fail or Expire — gen at MaxGen
    succeeded --> [*]
    parked --> [*]
```

| Action | Actor | Guard | Effect |
|---|---|---|---|
| `Lease(r, j)` | server | runner idle; job queued | → leased; fresh token; holder = r; `gen + 1` |
| `Finish(r, o)` | runner | runner holds a job | report `{job, tok, out}` enters `net` (may repeat/reorder); runner idle. Job state unchanged until `Deliver` |
| `Crash(r)` | runner | runner holds a job | runner forgets the job; the lease persists until `Expire` — this gap is where zombies come from |
| `LeaseLost(r)` | runner | live token ≠ runner's token | runner stops work on the job |
| `Expire(j)` | server | job leased | token released; → queued (`gen < MaxGen`) or → parked |
| `Deliver(m)` | server | `m ∈ net`; job leased; **token matches (if `Fenced`)** | ok → succeeded; fail → requeue or park; token released |

Properties: `OneLiveHolder`, `LeaseShape`, `LiveTokenIsHolders`,
`NoStaleAccept` (a report from a dead lease is *never* accepted — the
ghost flag `stale` can never become true), `AllSettle`, `SettledStays`.
Negative control: `Lease.nofence` removes the token check and TLC must
find a `NoStaleAccept` violation.

### 5.3 Job / attempt machine (composition of `Lease.tla` + the job contract)

A *job* is one unit of work for a ticket (build or review). An *attempt*
is one lease generation of that job. `Lease.tla` specifies the attempt
lifecycle; the outcome classification comes from `DESIGN.md`'s job
contract (the runner reports the mechanical step that failed). The
terminal-reason enum below is **PROPOSED as the reporting vocabulary** —
it names distinctions the spec and contract already make; adopting the
enum itself is a config/code decision, not a spec change.

The diagram is a **view**, not a machine: `running / reported / crashed /
expired` are runner-side and network states (`rjob`/`net` in `Lease.tla`)
projected onto the job, whose own states remain only `queued / leased /
succeeded / parked` (§5.2). A refused `Deliver` is *no transition* — the
job's state is whatever `st` says.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: leased (attempt n, token t)
    running --> reported: runner Finish — report in flight
    running --> crashed: runner dies, no report
    running --> expired: server Expire while runner still works (zombie)
    crashed --> queued: Expire, generations remain
    expired --> queued: re-lease to another runner
    reported --> succeeded: Deliver accepts, out = ok
    reported --> queued: Deliver accepts, out = fail (retry per class)
    reported --> reported: Deliver refuses — stale token or duplicate (no transition)
    queued --> parked: generations exhausted (MaxGen)
    succeeded --> [*]
    parked --> [*]
```

Attempt terminal reasons (each is a fact in the job's record):

| Reason | Meaning | Ticket-level consequence (per `Ticket.tla`) |
|---|---|---|
| `completed-pushed` | build pushed a commit (CAS won) | → ci |
| `completed-no-change` | build ended, nothing to push | → ci if a PR is open, else rework |
| `completed-verdict` | review reported approve/changes for its head | approve → merge path; changes → rework; stale head → ci |
| `failed-model` | session failed: timeout, crash, rejected output | rework (`MaxWork`) |
| `failed-env` | clone / push-CAS lost (sandbox and network failures report under the contract's `clone`/`push` steps — `DESIGN.md`'s contract has no sandbox/network values) | env retry (`MaxEnv`) |
| `crashed-no-report` | runner died mid-attempt | lease expires; job requeues (`MaxGen`) |
| `expired-zombie` | lease expired while runner still working | late report rejected by fencing |
| `report-rejected-stale` | report arrived with a dead token | none — dropped; recorded for metrics |
| `report-duplicate` | same report delivered twice | none — dropped by `Accepts` |

Job terminal states: `succeeded`, or `parked` with reason
`budget-work` / `budget-env` / `budget-leases` / `pr-closed` (the last via
the ticket, §5.1). A job never ends in an unnamed state.

### 5.4 Approval and hold flow

```mermaid
flowchart TB
    A["Ticket artifact<br/>spec text + acceptance + scope"] --> C{"Mechanical checks<br/>structure · citations · tier"}
    C -->|"defect"| A
    C -->|"pass"| W["idle — awaiting approval<br/>(desired state not yet declared)"]
    W -->|"Approve at spec_hash"| RUN["Loop runs (§5.1)<br/>approval current while hash unchanged"]
    RUN -->|"Edit — hash changes"| HOLD1["hold — approval stale<br/>job cancelled"]
    RUN -->|"Stop"| HOLD1
    HOLD1 -->|"Approve (new hash)"| RUN
    RUN --> D{"Diff touches<br/>owner paths?"}
    D -->|"no"| M["merge-eligible<br/>(review + CI gates, §5.5)"]
    D -->|"yes"| O["owner phase<br/>waits on Leo's GitHub approval<br/>of the current diff"]
    O -->|"OwnerApprove"| M
    O -->|"diff changes"| RUN
    H["FACTORY HOLD — HoldSet event<br/>(Leo, one action)"] -.->|"mode: propose-only<br/>observe + report, no leases, no merges"| RUN
    H -.->|"HoldCleared"| RUN
```

Notes: approvals are per-hash (§3.3); the owner gate is per-diff (§3.6);
the factory hold is a *mode of the reconciler*, not a state of any ticket —
tickets keep their phases and the board keeps updating while held, which
is the whole point of degrade-not-freeze. `OwnerApprove` is drawn at the
owner phase for readability, but its spec guard is only "owner lane, PR
open, not yet approved" — the approval fact can arrive any time after the
PR opens (including during `build`) and persists until a push clears it;
the owner phase is merely the phase that *waits* for it. An implementer
who discards an early owner approval has diverged from the spec.

### 5.5 Merge pipeline

v0 (per `Ticket.tla`, one PR at a time):

```mermaid
flowchart TB
    M["phase = merge"] --> G{"Guards — all must hold<br/>CI pass on exact head tree · revOk under<br/>current approval · up to date · owner satisfied"}
    G -->|"CI not pass"| CI["back to ci"]
    G -->|"behind main"| UB["UpdateBranch — same diff,<br/>CI reruns"]
    G -->|"owner lane, unapproved"| OW["owner phase"]
    G -->|"all hold"| RM["RequestMerge — merge call<br/>names the head SHA"]
    RM --> GH{"GitHub answers"}
    GH -->|"allowed"| OK["merged — mrec records<br/>tested · reviewed · owner · approved"]
    GH -->|"refused"| RF["merge (PR open) or parked (closed)<br/>— a fact, re-decided next cycle"]
    UB --> M
    CI --> M
    OW --> M
```

**PROPOSED — `Factory.tla`: the batch train.** Several approved
PRs promote together: trial-merge the batch onto main, run CI on the
combined tree (the exact tree that would land), promote all on green; on
red, bisect the batch, isolate the offending PR, re-run the remainder.
**Leo’s guidance (Dec 6, 2026): the train is the v0 shape** — per-ticket
merges into staging, batch promotion to main (the `Ticket.tla` loop above
is unchanged; it governs PR→staging, and promotion is the batch gate
below). Either way, the merge gate is CI on the trial-merged result at
the front of the queue (§3.5) — never a standing re-run of every waiting
PR on every advance of main.

```mermaid
flowchart TB
    B["Batch of approved PRs"] --> TM["Trial merge onto main"]
    TM --> GCI{"CI on combined tree"}
    GCI -->|"green"| P["Promote batch — main advances once"]
    GCI -->|"red"| BI["Bisect batch"]
    BI --> ISO["Isolate offending PR<br/>→ its ticket reworks (§5.1)"]
    BI --> RE["Re-run remainder as a smaller batch"]
    RE --> TM
```

### 5.6 Ticket dependencies — listeners on state change (PROPOSED)

**Leo's proposal (Dec 5, 2026, 23:43 EST).** A ticket can depend on another
ticket. The dependent registers a *listener* on the ticket it depends on;
when that ticket's state changes, the listeners fire and each dependent
learns what happened, then decides what to do. **Shape per Leo’s guidance
(Dec 5, 2026, 23:48 EST): the listener is data — structured data, never a
callback. Scope per Leo’s guidance (Dec 6, 2026, 00:04 EST): design now,
build one step at a time. PROPOSED — spec change first; `DESIGN.md` and
§8 still list dependencies as post-v0 scope and are updated by this
ruling.**

The V2-shaped version of the mechanism (the shape is what's proposed; the
review fight is over exactly this):

- **Registration is a fact, not code.** A listener is a record key on the
  depended-on ticket: `listener:<id>` → {subscriber entity, filter (which
  keys / change kinds it cares about — state changes at minimum),
  registered_by}. Registering and removing listeners are typed actions,
  recorded in history like everything else.
- **Firing is materialization, not callbacks.** When B's change commits,
  the reconciler writes what happened onto each subscriber as a fact on A
  (e.g. `dep:<B>:phase`, `dep:<B>:spec_hash`). No listener code runs inside
  B's write path. A then *decides* in its own next reconcile cycle, through
  its ordinary guards — the notification is data, the decision stays in
  the one place decisions are computed (§2). Arbitrary callback hooks are
  explicitly rejected: they would be logic outside the spec, untestable
  by TLC, unreplayable, and ordered by accident.
- **The decision set is spec actions.** What A may do on B's change is
  enumerated, not open-ended: B merged → A's dependency guard clears;
  B parked → A parks with reason `dependency-failed` (or waits, per the
  dependency's declared policy); B's `spec_hash` changed → A's dependency
  is stale and must be re-confirmed. New reactions are new spec actions.
- **Cycles are rejected at registration.** The dependency graph must stay
  a DAG; a registration that would close a cycle fails as an invariant
  violation (Law 6), it does not create a loop two tickets deadlock in.

Open for the fight: filter granularity (whole-entity vs per-key);
whether a dependency is satisfied only by `merged` or by other terminal
states; fan-out bound when a popular ticket has many dependents.

---

## 6. Data model

### 6.1 History table

One table, insert-only (§3.2). Every state change to any entity — ticket,
epic, initiative, job, lease, factory — appends one row. Change kinds —
one per spec action or fact, exactly one writer each:

| Kind group | Kinds | Writer |
|---|---|---|
| Human | `TicketApproved`, `TicketEdited`, `TicketStopped`, `HoldSet`, `HoldCleared` | server (from authenticated API calls) |
| Decisions | `ActionApplied` (action name, rule id, guard values, snapshot version) | server (reconciler) |
| Jobs | `JobQueued`, `JobLeased`, `JobReported`, `JobAccepted`, `JobRejectedStale`, `JobExpired`, `JobParked` | server |
| External facts | `BuildPushed`, `BuildNoChange`, `BuildFailed`, `BuildEnvFailed`, `ReviewReported`, `ReviewEnvFailed`, `CiFinished`, `OtherPushSeen`, `MainAdvancedSeen`, `PrClosedSeen`, `MergeAnswered` | server (from runner reports / webhooks / polls) |
| Jobs (additions) | `JobRequeued` | server |
| Gates | `TierClassified` **(PROPOSED — no spec action yet, §4)**, `GateEvaluated` (incl. INCONCLUSIVE) **(PROPOSED)**, `OwnerApprovalSeen` | server |
| Faults | `FaultRaised` (class: BASELINE / CHANGE / ENVIRONMENT), `InvariantViolated` | server |
| Lifecycle | `TicketCreated`, `TicketMerged`, `TicketArchived`, `CondensationAppended` **(PROPOSED — pending the runner-driven condensation mechanism, §3.10)** | server |

Payloads are small JSON with a `schema_v`; big content (spec text, diffs,
transcripts, summaries) lives in artifact storage (git / GitHub / object
store) referenced by id + SHA-256.

### 6.2 Entities

Current state for every entity below lives in the facts table (§3.2) —
the field lists are the key sets per entity, not separate tables, unless
a row says otherwise. Honest exception, stated plainly: `jobs`, `leases`,
`outbox`, and `factory_state` are physical tables with their own indexes,
because the dispatcher's real reads are scans over them (`jobs(state)`,
`outbox(state)`), not point lookups — §6.3 already indexes them as tables.
Versions live only on facts rows; there is no per-entity aggregate
version (`as_of_seq` was a v0.1 fold-model leftover, deleted in v0.3).

| Entity | Key fields | Notes |
|---|---|---|
| `facts` | entity_type, entity_id, key, value, version, updated_by, updated_at | The KV store itself (§3.2). State keys overwrite; record keys accumulate under their own ids |
| `history` | seq, ts, entity_type, entity_id, key, kind, old_value, new_value, actor, causation_seq | Insert-only (§6.1); read only for audit, debugging, rebuild |
| `tickets` | id, phase, waiting_reason, job kind, job_fresh, approved, spec_hash, spec_ok, pr (none/open/closed), pr_number, head_sha, diff_fingerprint, ci, up_to_date, owner_lane, owner_ok, rev_ok, rev_at, work_used, env_used | The ticket's keys in the facts table (versions live per key, §3.2). `diff_fingerprint` = hash of the PR's own diff (review binds to it, §3.6); head SHA is tracked separately because branch updates change SHA without changing the diff |
| `jobs` | id, ticket_id, kind (build/review), state (§5.3), attempt, lease_token, runner_id, head_sha_started, result (JSON per contract), failed_step, created_seq, settled_seq | Result written by the runner, accepted per §5.2 |
| `leases` | job_id, token, holder, gen, leased_seq, expires_at | Current leases only; history is in the history table |
| `runners` | id, capabilities[], model_family, lane, last_heartbeat, load | Liveness derived from heartbeats at snapshot time, never cached (§3.4) |
| `approvals` | ticket_id, spec_hash, actor, budgets granted, event_seq | Record keys on the ticket (§3.2); the table view exists so "who approved what, when" is one query |
| `artifacts` | id, kind (spec / plan / summary / holdout-ref), content_hash, storage_ref, ticket_id | The pointer target for §3.3 events |
| `faults` | id, ticket_id (nullable), class, detail, raised_seq, resolved_seq | A fault with no owner ping does not exist (Law 6) |
| `outbox` | id, event_seq, effect kind, payload, state (pending/sent/failed), attempts | Effects: lease job, GitHub merge call, status post, notify. Drained idempotently (§1.2) |
| `factory_state` | hold flag + hold event ref, config version, budget counters per lane | Single row set; config changes are events too |

Target: ~9 tables. V1 had 96 (analysis appendix). A new table needs the
same justification as a new spec: what question cannot be answered from
the facts and history tables?

### 6.3 Indexes and read paths

- `facts(entity_type, entity_id)` — the snapshot read; one entity's full
  current state is one indexed lookup.
- `history(entity_type, entity_id, seq)` — per-entity history and rebuild.
- `history(kind, seq)` — metrics, fault review.
- `jobs(state)`, `outbox(state)` — dispatcher and effect-drain scans.
- Board UI and summaries read the facts table only; they query history
  only for history views, and never write anything.

---

### 6.4 Client replica and optimistic writes (PROPOSED)

**Leo's direction (Dec 5, 2026, 23:55 EST).** The UI keeps a local copy of
the facts store. A change updates the local copy immediately — the UI
never waits on the server — and is sent to the server, which is the
master. When the server's answer comes back (seconds), a confirmed save
settles silently; a failed save notifies the user and offers a course of
action (save again, etc.). The local copy is a slave replica; consistency
is eventual, the server's state is truth.

The shape as proposed, with the failure semantics spelled out — they are
where this pattern lives or dies:

- **Sync is the history table.** The replica is keyed exactly like the
  server facts (§3.2), and the history `seq` is the sync cursor: the
  client holds "current through seq N," catch-up and reconnect are
  "everything after N," and server pushes are history deltas applied in
  order. No separate sync protocol exists to design — §3.2's shape pays
  for this section.
- **A rejected save is two different events.** *Transient failure*
  (network, server error): the change stays queued in a client-side
  outbox, retried in order — "save again" is automatic, the user is told
  only if it keeps failing. *Version conflict* (the server's key moved —
  another actor changed it): blind re-save would overwrite their change,
  so the optimistic value **rolls back** to the server's value for those
  keys, and the user sees what the server has and re-decides. Retrying a
  conflict and rolling back a transient failure are both wrong; the
  server's rejection must say which one it is (the CAS in §2/§3.2 already
  distinguishes them).
- **Pending is a visible state.** An unconfirmed change is marked pending
  in the UI, never rendered as settled fact — the user may be looking at
  a value that is about to roll back.
- **Commands are not optimistic.** Cosmetic and drafting edits (text,
  ordering, local view state) are fully optimistic. Commands that change
  what the factory will do — approve, stop, hold — display as *sent /
  pending* until the server records them, never as done: a halt the user
  believes took effect but hasn't reached the server is the one
  optimistic lie this system cannot afford. (The local copy may still
  update instantly for display, badged pending — the line is the badge,
  not the speed.)

Open for the fight: offline duration the client outbox tolerates before
it demands attention; whether rollback of one key must cascade to edits
the user made on top of it (v0 answer: per-key rollback + notice, no
cascade).

## 7. Failure modes: V1 incident → V2 mechanism

| V1 incident (analysis §2) | Mechanism that prevents it |
|---|---|
| 35 of 51 review rules doc-only; gates enforced by prose (§2.1) | Law 1; gates are spec actions, code, or GitHub settings (§4). A rule without a mechanism is rejected in review |
| `MERGED` self-reported by a session; dependency gate consumed it unverified (§2.1) | `merged` exists only as a server-written `MergeOk` history record after GitHub's answer (§3.2, §5.1) |
| Board-411: "I will not APPROVE at \<sha\>" parsed as Leo's approval (§2.2) | No prose is ever parsed. Verdicts and approvals are typed calls with enum payloads (§3.6) |
| PR #557: approval at prior head + register ceremony blocked a merge (§2.2) | Approvals bind to diff fingerprint; staleness degrades mechanically (`jobFresh`), never ceremonially (§3.6, §5.1) |
| PR #488: "owner lane: route to leo" — no review path at all (§2.2) | Owner lane is a phase (`owner`) with defined exits (`FromOwner`, `MergeRecheck`, `PrClosed`) (§5.1) — **and a clock**: waiting on a human past its configured age raises a fault (§3.12). The phase alone would only rename the dead end; the wait-age fault is what prevents the invisibility |
| Dec 4: merges unmarked for hours, missing Contents permission (§2.3) | Merge / mark / notify are separate outbox effects; a permission failure faults its own step only (§3.11) |
| Dec 5 overnight: board-368 coupled merge-marking to status posts; 5 PRs waited 446–643 min (§2.3) | Same as above; plus Law 6. Honest scope (v0.3): decoupled effects + a fault record deliver *detection* on the first cycle; *surfacing* depends on the out-of-band alert channel and escalation in §3.10 — a fault recorded in the board Leo isn't looking at is the incident verbatim |
| `tickQuietly` swallowed all tick errors; poisoned approval retried forever (§2.3) | Fail-stop + per-class retry budgets enforced by the dispatcher (§3.5); invariant violation parks and pings (§2) |
| Reviews re-ran the full suite in-session behind a global lock; 973/1,375 min wasted; jobs 1439/1440 died verdictless at ~70 min (§2.4) | Validation split decided once: build runs related tests; the gate is CI on the exact tree; no in-session full suites, no validation lock (analysis rec. 7). Condensation (§3.10) instead of timeout death |
| Board-398 vs board-414: three validation policies in one day (§2.4) | The split is in this document + config; changing it is a design change, not a same-day reversal |
| Test-guard pile-up: 5 PRs blocked on mandated test removals (§2.4) | Test-file diffs are a tier input (§4 item 4), and the judgment rule Leo set on Dec 5 is written into the tier inputs, not invented mid-pile-up: mandated removals on gate-critical paths route to the owner lane; mandated removals elsewhere clear on two independent reviews |
| Triage cap starved gating asks (8871/8904); failover depth 1 failed twice on PR #395; presence stale 19h (§2.5) | **Mitigated, not prevented at v0 (v0.3 downgrade):** failover is the reconciler re-leasing on expiry (§3.8) and presence comes from heartbeats with a stated bound (§3.8) — but the v0 runner pool has depth *one* (one laptop, §1.3), and the gating lane is a dispatch budget that cannot preempt a job already running. The full claim holds only post-`Factory.tla` (lanes + preemption or a second runner) |
| Coordinator bottleneck: 12 of 14 review tickets waiting on one session, Nov 19 (§2.5, §2.9) | The coordinator is code (§3.1). No human-shaped step exists in the routine path |
| Five status systems disagreeing; session PRs invisible on GitHub (§2.6) | One lifecycle; GitHub statuses are derived from the facts (§3.2) |
| Freeze required 90 API calls + D1 surgery; no owner override (§2.7) | `HoldSet` is one record — **once `Factory.tla` lands it (§3.6, PROPOSED)**; owner override is Law 7 as scoped there (specced human actions today; a general force-state is PROPOSED with its invariant cost stated) |
| PR #103 / #406 / #430: wrong-merge class (§2.7) | Typed approvals, evidence binding, pinned merge, owner lane (§3.6); relayed approvals do not exist as a type |
| PR #559: comment claimed expiry "never by text"; code compared timestamps as text (§2.1) | Comments carry no semantics (§4 extends the repo rule: docs generated from code or deleted, analysis rec. 9); the fact lives in a typed field with a test |
| Duplication: tier.py ×2, templates ×2 with dual golden digests, 46 MCP tools mirroring 102 routes (§2.8) | One implementation per rule; API surface generated from one schema (analysis rec. 3); duplication is a defect class in review |
| Actions burn: 1,802/2,000 minutes in ~25h, unmodelled (§2.10) | CI-minute and spend budgets are dispatcher-checked numbers (§3.5); cost per merged PR is a headline metric (§3.10). One hole found in review: `UpdateBranch` reruns were unbudgeted — the per-ticket CI counter is PROPOSED in §3.5 |

---

## 8. Non-goals and anti-accretion rules

**Not in v0** (from `DESIGN.md`, unchanged): dependencies between tickets,
epics, a design stage, several repositories, priorities, money budgets
(beyond the proxy spend cap), dashboards, chat. From the V1 analysis, also
explicitly out: catalog, design library, roadmap graph, initiatives layer,
feedback subsystem. Each returns — if it returns — as a spec first.

**Anti-accretion rules** (the defence every studied factory lacked):

Each rule below names its mechanism; a rule without one is prose and, by
Law 1, does not exist (v0.3 — the failure-modes review found three of
these stated as prose in v0.2):

- Text budget: enforced by `scripts/text-budget.sh` today; this document's
  exemption (D1, Leo’s guidance) is a dated budget entry in that script, expiring
  2027-06-30, not a precedent — exceptions that never expire are how V1's
  carve-outs became load-bearing.
- Prompts ≤ 60 lines, enforced by the same budget script. A prompt that
  grows is a design smell: the growth belongs in the ticket artifact or
  the spec.
- Module size: a CI file-size ceiling per module, labelled honestly as a
  *proxy* for "one concept per module" (the concept rule itself is
  unmeasurable and is deleted as a rule). (V1's `factory.ts`: 4,439
  lines, five subsystems — analysis §2.3.)
- Every new table, history kind, capability tag, or budget is a reviewed
  addition with a named question it answers (§6.2) — and the §6.2 table
  count is a CI assertion over the schema, so the count cannot drift
  silently.
- Features carry off switches: switches live in a registry the dispatcher
  consults, and CI flips each registered switch in a test. A feature that
  cannot be disabled is not merged.

---

## 9. Migration and cutover

V1's board is frozen (90 of 91 tickets blocked; the holding epic cannot
enter `blocked` by design — analysis appendix). The freeze stays until Leo
lifts it; nothing in this document unfreezes anything.

Cutover follows the V1 analysis §3.5:

1. **Archive, don't migrate.** V1 tickets archive to GitHub under the
   verified-archive model; V2 starts with an empty board and an empty
   history.
2. **Runner protocol is the bridge.** The Mac runner fleet carries over;
   it is the interface kept compatible longest.
3. **V1 stays read-only** until the cutover test passes.
4. **The cutover test (a metric, not a date), pre-registered before it
   starts:** V2 merges **20 consecutive tickets** — consecutive means 20
   tickets reaching `merged` in a row; a ticket that parks on budget
   exhaustion (the system working as designed) or that Leo stops does not
   break the streak, an invariant violation or a routine-path human rescue
   does — with **zero invariant violations** and **no human action beyond
   the initial `Approve` and owner-lane approvals** (approvals are the
   design's own gates, not interventions). Cost: at or below an absolute
   per-merged-PR ceiling **Leo sets before the test starts** — no V1
   per-PR baseline exists to derive one from (the December data gives a
   burn incident, not a per-PR number), so "at or below V1's baseline" is
   struck as unfalsifiable. Judged by §4's own standard, an unmeasurable
   gate returns INCONCLUSIVE forever. Until the test passes, V2 is a
   sandbox (build order step 2), then pointed at finance-harness measuring
   cycle time, rework rate and cost per merge (step 3).

---

## 10. Decisions needed from Leo

Carried from `DESIGN.md` (still open, restated for convenience): GitHub
plan for branch protection on private repos; two GitHub Apps installed;
model API key with monthly spend cap; hosting on Cloudflare Workers +
Durable Objects.

New from this document:

| # | Decision | Options / recommendation |
|---|---|---|
| D1 | Where does this document live? | **Leo’s guidance (Dec 6, 2026): formal exemption.** The document lives at `docs/architecture.md`; `scripts/text-budget.sh` carries the exemption (2,000-line cap, excluded from the 250-line total, **expiring 2027-06-30**, after which the normal budget applies until renewed) |
| D2 | Design stage timing | **Leo’s guidance (Dec 6, 2026): plan stage at v0 for risk-path and owner-lane tickets** (§3.3); low-risk stays ticket+approval as a scoped exception. Spec change (`Plan.tla` / `Ticket.tla` extension) precedes build |
| D3 | `MaxNoChange` no-progress budget | **Leo’s guidance (Dec 6, 2026): struck.** Every cycle back into a build already burns `MaxWork` or `MaxEnv` (review-traced, §3.5); Leo's condition — the cycles must stay auditable — is met by construction (every cycle is a history row; `work_used`/`env_used` are facts). The per-ticket CI counter survives only as the merge-queue backstop (§3.5) |
| D4 | Sandbox strength at v0 | **Leo’s guidance (Dec 6, 2026): Lima VMs for all v0 jobs** (§3.9). Docker rejected: v0's repos are the governance repos and the blast radius is the host's identities, which don't vary by tier |
| D5 | Merge shape at v0 | **Leo’s guidance (Dec 6, 2026): the staging train is the v0 shape** — per-ticket merges into staging, batch promotion to main, CI on the trial-merged result at the front of the queue (§3.5, §5.5) |
| D6 | Physical store (shape Leo’s guidance, Dec 5, 2026: key-value current state + history table, §3.2) | **Leo’s guidance (Dec 6, 2026): Durable Object SQLite storage.** Leo's reason, in his words: state change + history entry + effect queued must be one transaction — only DO storage makes that literally true (D1 is itself a single Durable Object behind an RPC, so it buys no scale and weakens the guarantee). The recommendation's condition rides with the decision: a built-and-tested owner break-glass (owner-authenticated force-write, recorded in history like any override, plus scheduled history export — both exercised in the §9 cutover test), because DO storage has no external SQL console and V1's freeze was finished by direct D1 writes. Future migration is accepted as painful but possible (Leo, same ruling): the path is history replay — export the history, replay it into the new store, verify with the storage-replay test (§3.2). Cloudflare KV is excluded (eventual consistency breaks CAS) |
| D7 | Ticket dependencies (Leo's listener proposal, Dec 5, 2026, §5.6) | **Leo’s guidance (Dec 6, 2026): design now, build one step at a time.** Shape was already decided (listener = structured data, §5.6); the listener spec rides with `Factory.tla`, and the build lands incrementally rather than as one graph-sized step |

**How to read the rulings in this table (Leo, Dec 6, 2026): they are
guidance, not locks.** Leo's guidance settles the default — work proceeds
on it — but any reviewer, agent or human, is explicitly invited to
disagree with evidence, in the open; the better argument wins, or Leo
arbitrates. A guidance overturned by a good argument is the process
working, not a ruling defied. Process decisions (priorities, scope,
money) remain Leo's alone.

---

## 11. Review guide for agents

You are reviewing a design, not code. Attack, in order of value:

1. **Invariant coverage.** Pick a V1 incident from §7. Trace the mechanism
   that claims to prevent it through §3/§5. If the trace needs a sentence
   that begins "the agent would…", the mechanism is prose — flag it.
2. **State machine completeness.** For each machine in §5: is every state
   reachable, does every state have an exit or a named human/budget it
   waits on, and does the table match `spec/*.tla` action for action?
   Disagreements with the spec are defects in this document — name the
   action.
3. **The decide step.** §2's precedence table: construct a snapshot where
   two actions are enabled and the order matters. If the document doesn't
   determine the outcome, that's a finding.
4. **Budget holes.** Find a loop — any loop — that no budget in §3.5
   bounds. (Known candidate: webhook/poll drift traffic. Are there
   others?)
5. **Exactly-once claims.** §3.8: find a crash point (between any two of
   append / project / outbox / effect / report) that duplicates or loses
   work. The design's claim is there are none; disprove it.
6. **Scope.** Anything in this document that is not tickets, jobs,
   reviews or promotions is a finding against §8 — including in this
   sentence's neighbours.
7. **Diagram ↔ table ↔ spec consistency.** The mermaid diagrams are
   pictures of the tables, which are pictures of the specs. Any drift
   among the three is a defect; say which two disagree.

Review format: findings as numbered items with section references, each
marked *defect* (contradicts spec/DESIGN.md or leaves a hole), *question*
(needs Leo, §10), or *suggestion* (better mechanism, same guarantees).
Verdicts: APPROVE / CHANGES_REQUESTED at the PR's head, as usual. Leo
merges; nobody else does.

---

## Appendix A — Primitive map (added Dec 6, 2026, for review)

Every object the system creates, its fields, and its enums/states, in one
diagram. Sources: §3.2, §5, §6, `DESIGN.md`'s job contract, `spec/*.tla`.
Items marked PROPOSED are not yet specced (in WaitingReason:
`dependency-failed` is PROPOSED with §5.6, `budget-leases` is unspecced
per §3.12, `budget-ci` is the §3.5 backstop; in EntityType, `epic` /
`initiative` are reserved for post-v0). Transitions for the state
enums live in §5.1–§5.3; this map is the data, §5 is the motion.

```mermaid
classDiagram
  direction LR

  class Fact {
    +EntityType entity_type
    +String entity_id
    +String key
    +JSON value
    +int version
    +String updated_by
    +Time updated_at
  }
  class HistoryRow {
    +int seq
    +Time ts
    +EntityType entity_type
    +String entity_id
    +String key
    +HistoryKind kind
    +JSON old_value
    +JSON new_value
    +String actor
    +int causation_seq
  }
  class Ticket {
    +String id
    +Phase phase
    +WaitingReason waiting_reason
    +String spec_hash
    +bool spec_ok
    +bool approved
    +PrState pr
    +int pr_number
    +String head_sha
    +String diff_fingerprint
    +CiState ci
    +bool up_to_date
    +bool owner_lane
    +bool owner_ok
    +bool rev_ok
    +Time rev_at
    +bool job_fresh
    +int work_used
    +int env_used
  }
  class Job {
    +String id
    +String ticket_id
    +JobKind kind
    +JobState state
    +int gen
    +String runner_id
    +String head_sha_started
    +JSON result
    +FailedStep failed_step
    +TerminalReason terminal_reason
    +int created_seq
    +int settled_seq
  }
  class Lease {
    +String job_id
    +int token
    +String holder
    +int gen
    +int leased_seq
    +Time expires_at
  }
  class Runner {
    +String id
    +String[] capabilities
    +String model_family
    +Lane lane
    +Time last_heartbeat
    +int load
  }
  class Approval {
    +String ticket_id
    +String spec_hash
    +String actor
    +int max_work
    +int max_env
    +int event_seq
  }
  class Verdict {
    +String diff_fingerprint
    +String sha
    +VerdictValue verdict
    +String findings_ref
  }
  class Plan {
    <<PROPOSED>>
    +String ticket_id
    +String plan_hash
    +PlanState state
    +String artifact_ref
  }
  class Artifact {
    +String id
    +ArtifactKind kind
    +String content_hash
    +String storage_ref
    +String ticket_id
  }
  class Fault {
    +String id
    +String ticket_id
    +FaultClass class
    +String detail
    +int raised_seq
    +int resolved_seq
  }
  class OutboxEffect {
    +String id
    +int event_seq
    +OutboxKind kind
    +JSON payload
    +OutboxState state
    +int attempts
  }
  class FactoryState {
    +bool hold
    +String hold_ref
    +FactoryMode mode
    +int config_version
    +JSON lane_budget_counters
  }
  class Listener {
    <<PROPOSED>>
    +String id
    +String on_ticket
    +String subscriber_ticket
    +String[] filter_keys
    +HistoryKind[] filter_kinds
    +String registered_by
  }
  class MergeBatch {
    <<PROPOSED>>
    +String id
    +String[] ticket_ids
    +BatchState state
    +String combined_sha
  }
  class ClientReplica {
    <<UI-side>>
    +int cursor_seq
    +OutboxEffect[] pending_writes
  }

  Ticket "1" --> "0..*" Job : spawns
  Job "1" --> "0..1" Lease : held under
  Job --> Runner : runs on
  Ticket --> Approval : current approval
  Ticket --> Verdict : reviewed by
  Ticket --> Plan : gated by (risk/owner lanes)
  Ticket --> Artifact : spec / summaries
  Job --> Artifact : produces summary
  OutboxEffect --> Ticket : acts on
  Fault --> Ticket : raised against
  Listener --> Ticket : subscriber → depended-on
  MergeBatch --> Ticket : promotes together
  ClientReplica ..> Fact : mirrors
  HistoryRow ..> Fact : every change to

  class EntityType {
    <<enumeration>>
    ticket
    epic
    initiative
    job
    lease
    factory
  }
  class Phase {
    <<enumeration>>
    idle
    build
    ci
    review
    merge
    owner
    merging
    merged
    hold
    parked
  }
  class WaitingReason {
    <<enumeration>>
    idle
    hold
    owner
    no-runner
    budget-work
    budget-env
    budget-ci
    budget-leases
    pr-closed
    dependency-failed
  }
  class PrState {
    <<enumeration>>
    none
    open
    closed
  }
  class CiState {
    <<enumeration>>
    pending
    pass
    fail
  }
  class JobKind {
    <<enumeration>>
    build
    review
  }
  class JobState {
    <<enumeration>>
    queued
    leased
    succeeded
    parked
  }
  class TerminalReason {
    <<enumeration>>
    completed-pushed
    completed-no-change
    completed-verdict
    failed-model
    failed-env
    crashed-no-report
    expired-zombie
    report-rejected-stale
    report-duplicate
  }
  class FailedStep {
    <<enumeration>>
    clone
    model
    push
  }
  class VerdictValue {
    <<enumeration>>
    approve
    changes
  }
  class FaultClass {
    <<enumeration>>
    BASELINE
    CHANGE
    ENVIRONMENT
  }
  class OutboxKind {
    <<enumeration>>
    lease-job
    merge-call
    status-post
    notify
  }
  class OutboxState {
    <<enumeration>>
    pending
    sent
    failed
  }
  class ArtifactKind {
    <<enumeration>>
    spec
    plan
    summary
    holdout-ref
  }
  class Lane {
    <<enumeration>>
    gating
    routine
  }
  class PlanState {
    <<enumeration>>
    draft
    checked
    approved
    stale
  }
  class BatchState {
    <<enumeration>>
    forming
    trial-merging
    ci
    promoted
    bisecting
    done
  }
  class FactoryMode {
    <<enumeration>>
    normal
    held-propose-only
  }
```

Enums too long for the diagram, listed here in full:

- **KeyKind** (§3.2 registry): `state` (overwrite) / `record` (accumulate
  under own id) / `transient` (history-exempt: `last_heartbeat`, `load`).
- **HistoryKind** (§6.1, one writer each — the server): Human
  (`TicketApproved`, `TicketEdited`, `TicketStopped`, `HoldSet`ᴾ,
  `HoldCleared`ᴾ) · Decisions (`ActionApplied`) · Jobs (`JobQueued`,
  `JobLeased`, `JobReported`, `JobAccepted`, `JobRejectedStale`,
  `JobExpired`, `JobParked`, `JobRequeued`) · External facts
  (`BuildPushed`, `BuildNoChange`, `BuildFailed`, `BuildEnvFailed`,
  `ReviewReported`, `ReviewEnvFailed`, `CiFinished`, `OtherPushSeen`,
  `MainAdvancedSeen`, `PrClosedSeen`, `MergeAnswered`) · Gates
  (`TierClassified`ᴾ, `GateEvaluated`ᴾ, `OwnerApprovalSeen`) · Faults
  (`FaultRaised`, `InvariantViolated`) · Lifecycle (`TicketCreated`,
  `TicketMerged`, `TicketArchived`, `CondensationAppended`ᴾ). ᴾ = PROPOSED,
  no spec action yet.
- **Tier** (§4 note): v0 has exactly two values in force — `owner` /
  `non-owner` (the spec's `ownerLane`). `risk-path` / `low-risk` are
  vocabulary awaiting a classifier defined as data.

*End of DRAFT v0.3.*
