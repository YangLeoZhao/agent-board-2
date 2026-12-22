# Agent Board V2: technical design

**Status: proposal for review, Dec 6, 2026.** Nothing here is approved until Leo says so.

This document describes every primitive in V2: what it is, its fields, its states,
and how the primitives work together. It is written to be built from.

**What is normative.** `spec/*.tla` decides every state transition, and TLC checks
it in CI. `DESIGN.md` states the rules. This document explains and adds the
concrete layer the specs abstract away: identifiers, fields, storage, interfaces.
Where this document and a spec disagree, the spec is right and this document has
a bug.

**Reading order.** §1 is the whole system on one page. §2 lists the primitives.
§3 describes each one. §4 is what each effect does on GitHub. §6 walks through
the scenarios end to end. §7 to §11 are the interfaces, storage, the runner,
GitHub and observability. §12 to §15 are failure handling, verification, the
build plan and the decisions needed.

---

## 1. The system on one page

The factory turns an approved ticket into a merged pull request.

It is one state machine with one writer. Everything that happens arrives as an
**event**: the owner approves, a runner reports, GitHub is observed, a timer
fires. The writer takes one event at a time and computes

```
step(state, event) -> (new state, effects)
```

`step` is a pure function. It is the TLA+ spec, translated action for action,
and a conformance test proves the two agree (§13). The new state, the event and
the effects are saved in one transaction. An **effect** is a request to the
outside world, such as "call the merge". Effects are carried out after the
transaction commits, and their results come back as new events.

```mermaid
flowchart LR
    Owner["Owner"] -- "commands" --> W
    GH["GitHub"] -- "webhooks (hints only)" --> W
    R["Runner<br/>one sandbox per job"] -- "lease, heartbeat, report" --> W
    subgraph Server["server/ on Cloudflare"]
        W["Worker<br/>auth, routing"] --> DO
        DO["Durable Object: the single writer<br/>events -> step() -> state + effects"]
        DO --> OB["Effect executor<br/>and observer"]
    end
    OB -- "merge, update branch, rerun CI,<br/>read PR state" --> GH
    OB -- "alert issues" --> GH
    OB -- "results as events" --> DO
    R -- "push branch, open PR<br/>(short-lived token)" --> GH
    R -- "model calls, on the subscription" --> M["Model API"]
```

Five rules shape everything below.

1. **One event at a time, and no network call inside `step`.** There is nothing
   for a decision to race with, so there is no snapshot to validate and no
   compare-and-swap on the state.
2. **GitHub is observed, never trusted from a message.** A webhook only says
   "look at this PR". The server then reads the PR's current state through the
   API, and that reading is the event. A periodic sweep does the same reading
   for every open PR, so a lost webhook costs a delay and nothing else.
3. **Every write to the outside world is pinned.** The merge names a head SHA,
   a push names the head it replaces, and a job report names its lease token.
   A stale actor fails mechanically.
4. **The model only does judgment.** A model session writes code or reviews a
   diff inside a sandbox whose only credential is its model login. The runner, not
   the model, writes
   every result the server reads.
5. **Waiting always has a name.** A ticket that is not merged is waiting on a
   named human, a named budget, a job, CI, the merge slot, or a halt. The name
   is computed from the state (§3.2), so it cannot go stale.

---

## 2. The primitives

| Primitive | What it is | Stored as | Spec |
|---|---|---|---|
| **Factory** | The one row of factory-wide state: the halt switch, the view of main | `factory` table, one row | `halted` in Ticket |
| **Ticket** | One unit of work, from text to merged PR | `tickets` table, one row each | Ticket |
| **Approval** | The owner's go-ahead for one exact version of a ticket's text | `Approved` event, latest copied onto the ticket | `approved`, `specOk` |
| **Job** | One piece of model work for a ticket: a build or a review | `jobs` table, one row each | `job` in Ticket; a job in Lease |
| **Lease** | A runner's time-limited claim on a job, with a fencing token | columns on the job row | Lease |
| **Runner** | A registered machine slot that executes one job at a time | `runners` table | `Runners` in Lease |
| **Result** | What a runner reports for a job: a push, a verdict, or a failed step | JSON on the job row | job outcomes in Ticket |
| **Observation** | A reading of one PR's current state from GitHub | payload of a `PrObserved` event | the "others" actions in Ticket |
| **Merge slot** | The right to update a branch and call the merge. One ticket holds it | `slot` column, unique index | `slot` in Ticket; Queue |
| **Event** | One thing that happened, with what the factory did about it | `events` table, append-only | one or more actions |
| **Effect** | One request to the outside world, with its retry state | `effects` table | none: effects carry out actions |
| **Fault** | Something that needs the owner, with its alert state | `faults` table | none |
| **Config** | Budgets, timeouts, models and repository settings | a file in the repo, hashed | the constants |

Seven tables: `factory`, `tickets`, `jobs`, `runners`, `events`, `effects` and
`faults`. Approvals, results, observations, leases and the queue are not
tables.

Identities are in §3.14. They are not stored state.

---

## 3. Each primitive

Field tables use these types: `int`, `text`, `bool`, `sha` (a 40-character git
commit id), `hash` (a SHA-256 in hex), `ts` (a UTC timestamp in milliseconds),
`seq` (the `seq` of an event), `enum`, `json`. `?` marks a field that can be null.

The **Spec** column names the TLA+ variable a field implements. A field with no
spec variable is concrete detail that the spec abstracts away. It never decides
a transition.

### 3.1 Factory

The single row of state that belongs to the factory as a whole.

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `halted` | bool | Nothing new starts while true | `halted` |
| `halt_reason` | enum? | `owner`, `baseline` or `invariant` | |
| `halt_seq` | seq? | The event that set the halt | |
| `main_sha` | sha? | The tip of main, as last observed | |
| `main_seen_at` | ts? | When that was read | |
| `baseline_sha` | sha? | The main commit the baseline verdict is about | |
| `baseline` | enum | `unknown`, `probing`, `green` or `red`: CI on `baseline_sha` | chooses `CiBlame` or `Baseline` |
| `next_token` | int | The next lease token. Never reused | `next` in Lease |
| `config_hash` | hash | The config the server is running | |
| `tick_at` | ts | When the timer last ran. Read by the health check. Written outside `step`, not logged: `rebuild` copies it from the source database (`UNLOGGED` in `server/store.ts`) | |

**States.** Two: running and halted.

| | Running | Halted |
|---|---|---|
| Jobs are leased to runners | yes | no |
| Jobs already running | continue | continue, and their reports are accepted |
| CI reruns are requested | yes | no |
| The merge slot is granted | yes | no |
| Branch updates and merge calls are issued | yes | no |
| A merge call already out | answered | answered |
| Observation, events, alerts, the status page | yes | yes |
| Owner commands on tickets | yes | yes |

A halt degrades the factory instead of freezing it. State keeps flowing to the
point where the next step would spend money or change the repository, and
stops there. `NoHaltBreach` proves no merge call is issued while halted, and
`Ticket.nohalt` proves that guard is the reason.

**What sets a halt.**

| Reason | Set by | Meaning |
|---|---|---|
| `owner` | the owner's `Halt` command | the stop button |
| `baseline` | `step`, on the `Baseline` action or a red main | main itself fails CI, so no ticket should be blamed or merged |
| `invariant` | the server, after `step` | a spec invariant was false after a transition: the code has a bug |

Only the owner's `Resume` clears a halt, whatever set it.

### 3.2 Ticket

A ticket is one unit of work: a title and a text saying what to change, and the
state of the attempt to change it. It has at most one open pull request at a time.

**Identity and text**

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `id` | int | Shown as `T<id>`. Never reused | |
| `title` | text | One line. Becomes the PR title | |
| `body` | text | The ticket text: what to change and how to tell it is done | |
| `spec_hash` | hash | SHA-256 of `title`, a newline, and `body` | compared with `approved_hash` to give `specOk` |
| `version` | int | Bumped by every edit. An edit must name the version it read | |
| `created_seq` | seq | | |
| `archived` | bool | Hidden from the default list. Changes nothing else | |

**The loop**

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `phase` | enum | Where the ticket is. See the phase table below | `phase` |
| `phase_seq` | seq | The event that entered this phase. Wait-age clocks start here | |
| `park_reason` | enum? | Why it parked: `budget-work`, `budget-env`, `pr-closed`, `merged-outside`, `workflow-change` | |
| `job_id` | int? | The job in flight | `job` is that job's kind, or `none` |
| `job_fresh` | bool | The head has not moved since the job was started | `jobFresh` |
| `slot` | bool | This ticket holds the merge slot | `slot` |
| `slot_seq` | seq? | The event that granted the slot. Null when the slot is not held. The merge decision waits for a reading after it | |
| `queued_seq` | seq? | When it entered `queued`. The queue is ordered by this | order of `queue` in Queue |
| `effect_id` | int? | A branch update or merge call that is out and unanswered | |

**Approval and budgets**

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `approved` | bool | The owner approved and has not stopped it since | `approved` |
| `approved_hash` | hash? | The `spec_hash` the owner approved. Cleared by every edit, so editing the text back does not revive an approval | `specOk` is `approved_hash = spec_hash` |
| `approval_no` | int | How many approvals this ticket has had | `nApprove`, unbounded here |
| `approved_by` | text? | | |
| `approved_seq` | seq? | | |
| `max_work` | int | Reworks this approval allows, copied from config at approval | `MaxWork` |
| `max_env` | int | Environment retries this approval allows | `MaxEnv` |
| `work_used` | int | | `work` |
| `env_used` | int | | `envs` |

**The pull request, as last observed**

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `pr` | enum | `none`, `open` or `closed` | `pr` |
| `pr_number` | int? | | |
| `pr_gen` | int | Counts the PRs this ticket has opened. A closed PR is abandoned | |
| `branch` | text? | `factory/T<id>-<pr_gen>` | |
| `head_sha` | sha? | The PR's head commit | changes are `OtherPush`, `BuildPush`, `UpdateBranch` |
| `up_to_date` | bool | The head contains the tip of main | `upToDate` |
| `diff_fp` | hash? | Fingerprint of the PR's own diff (§10.3) | decides "same diff" |
| `owner_lane` | bool | The diff touches a path CODEOWNERS gives to the owner | `ownerLane` |
| `owner_ok` | bool | The owner approved this diff on GitHub | `ownerOk` |
| `owner_reviews` | json? | `accepted`: the approval `OwnerApprove` took, the reviews' ids and the diff's fingerprint, kept across revokes and new heads so those reviews count again only for that diff; `seen`: the approvals already showing at the first owner-lane reading of the current diff, which never count as new for it (#180) | |
| `observed_at` | ts? | When the PR was last read | |
| `observed_seq` | seq? | The event that carried that reading | |
| `observe_due` | ts? | When to read it next | |

**CI, review and merge**

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `ci` | enum | `none`, `pending`, `pass`, `fail` or `error`, for `head_sha` | `ci` |
| `ci_retried` | bool | A failed run on this head was already run again | `ciRetried` |
| `ci_red` | bool | Current `ci` run was in flight during a red-main baseline; chooses `UpdateBranch` over `CiRetry` if behind | |
| `ci_since` | ts? | When `ci` became `pending`. The CI timeout starts here, or at the last rerun sent for the head (an effect's `started_at`, §3.11), whichever is later | |
| `ci_seen` | json? | The check-run ids of the last result consumed. A result is never consumed twice | |
| `rev_ok` | bool | The factory's review approved the current diff | `revOk` |
| `rev_at` | int | The `approval_no` under which that review ran | `revAt` |
| `pinned` | bool | A merge call is out for exactly `head_sha` | `pinned` |
| `merge_sha` | sha? | The merge commit on main, once merged | |
| `merge_rec` | json? | The gate facts at the moment of merge | `mrec` |

`merge_rec` is `{tested, reviewed, owner, approved}`, four booleans computed at
`MergeOk` exactly as the spec computes `mrec`. The four merge invariants are
"each of these is true". The server checks them at that moment (§13.4).

**Phases.** A ticket is in exactly one.

| Phase | Kind | Meaning | Leaves by |
|---|---|---|---|
| `idle` | rest | Never approved, or edited before any approval | `Approve` |
| `build` | busy | A build job is queued or running | the job's outcome, a hold, a closed PR |
| `ci` | busy | Waiting for CI on the head | CI's result, a hold, a closed PR |
| `review` | busy | A review job is queued or running | the job's outcome, a hold, a closed PR |
| `owner` | rest | CI passed and our review approved, but the owner's GitHub approval is missing | the owner's approval, a head move, a hold |
| `queued` | busy | Ready to merge. Waiting for the merge slot | the slot, a head move, a revoked approval, a hold |
| `merge` | busy | Holds the slot. The factory is deciding: update the branch, or call the merge | a branch update, the merge call, a hold |
| `merging` | busy | A merge call is out. Owner commands on this ticket are refused until it is answered, and the caller retries | GitHub's answer |
| `merged` | final | The PR is merged, and `merge_rec` records why that was allowed | never |
| `hold` | rest | The owner stopped it or edited its text mid-flight | `Approve` |
| `parked` | rest | A budget ran out, or the PR was closed. `park_reason` says which | `Approve` |

A **rest** phase waits on a human and costs nothing. A **busy** phase is the
factory's to move, and `Settles` proves it always does: every run ends at rest,
or halted. `ci` is also the phase of the slot holder while CI runs on its own
branch update. `slot` tells the two apart.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> build: Approve
    hold --> build: Approve
    parked --> build: Approve
    build --> ci: BuildPush, BuildNoChange
    build --> build: rework, env retry
    ci --> review: CiPass, not reviewed
    ci --> queued: CiPass, reviewed
    ci --> merge: CiPass, slot held
    ci --> build: CiBlame, UpdateBranch conflict
    review --> queued: ReviewApprove
    review --> ci: verdict for a stale head
    review --> build: ReviewChanges
    queued --> owner: ToOwner
    merge --> owner: ToOwner
    owner --> queued: FromOwner
    owner --> ci: Unqueue
    queued --> review: NeedReview
    merge --> review: NeedReview
    queued --> merge: SlotGrant
    queued --> ci: Unqueue
    merge --> ci: UpdateBranch, Unqueue
    merge --> build: UpdateBranch conflict
    merge --> merging: RequestMerge
    merging --> merged: MergeOk
    merging --> merge: MergeRefused, MergeError
    merged --> [*]
```

The diagram leaves out actions that do not change the phase, and three sets of
edges that apply almost everywhere: `Edit` and `Stop` go to `hold` from every
phase except `merging` and `merged`, and leave `idle` and `parked` where they
are. A closed PR goes to `parked` from `build`, `ci`, `review`, `owner`,
`queued` and `merge`, and from `merging` when GitHub answers the call. An
exhausted budget goes to `parked` from wherever the budget is charged.
`core/step.ts` has every action.

**What a ticket is waiting on** is a pure function of the ticket and the factory
row, `waitingOn(ticket, factory, job, seen)`, where `seen` is the runners seen
in the last 2 minutes. It is computed, never stored, so the status page cannot
disagree with the state.

| Condition | `waitingOn` |
|---|---|
| `merged` | `nothing` |
| `idle` | `owner:approve` |
| `hold`, not `approved` | `owner:approve` (stopped) |
| `hold`, `approved`, text changed | `owner:approve` (edited) |
| `parked` | `owner:approve` (`park_reason`) |
| `owner` | `owner:github-review` |
| any busy phase, factory halted, and the next step is gated | `owner:resume` (`halt_reason`) |
| `build` or `review`, job queued, no runner seen in the last 2 minutes | `runner:none-online` |
| `build` or `review`, job queued, and every runner seen is limited | `runner:model-limit` |
| `build` or `review`, job queued | `runner:busy` |
| `build` or `review`, job leased | `job:running` |
| `ci`, `ci = pending` | `ci` |
| `ci`, failed twice, `baseline` not yet known | `baseline-probe` |
| `queued` | `merge-slot` (position in line) |
| `merge` or `merging` | `github:merge` |

### 3.3 Approval

An approval is the owner's statement "build exactly this text". It is bound to
`spec_hash`: the command must carry the hash the owner was shown, and the
server rejects it if the text has changed since.

It is stored as an `Approved` event with payload `{ticket, spec_hash}` and actor
`owner:<id>`. `step` stamps the ticket with the approval number and the
budgets from config. Older approvals stay in the event log.

**States.** An approval is in one of three, computed from the ticket:

| State | Condition | Effect |
|---|---|---|
| current | `approved` and `approved_hash = spec_hash` | work may run. `WorkNeedsApproval` proves no busy phase exists without it |
| stale | `approved`, but the text was edited | an `Edit` from a running phase already moved the ticket to `hold` and cancelled its job |
| withdrawn | not `approved` | the `Stop` already moved the ticket to `hold` |

Each approval resets `work_used` and `env_used` to zero and clears `rev_ok`: a
new approval always needs a new review (`ReviewedMerge` checks the review ran
under the approval that is current at the merge).

The owner's approval of a diff on GitHub, for owner-lane tickets, is a
different thing. It is an observed fact (§3.8), not an Approval.

### 3.4 Job

A job is one piece of model work for one ticket. There are two kinds.

- A **build** job writes code: it starts from the PR head, or from main for a
  new PR, runs a model session, and pushes at most one commit.
- A **review** job judges the PR's diff against the ticket text and reports a
  verdict with findings.

A ticket has at most one live job, and the job's kind matches the ticket's
phase (`OneJob`). A job is created on `Approve`, on a rework, and when CI has
passed on an unreviewed head (`CiPass`, `NeedReview`). The spec calls all of
these `StartJob`. An environment retry is `StartJob` in the spec too, and here
it requeues the same job (see the table below).

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `id` | int | Shown as `J<id>` | a member of `Jobs` |
| `ticket_id` | int | | |
| `kind` | enum | `build` or `review` | `job` in Ticket |
| `approval_no` | int | The approval it runs under | |
| `cause` | enum | Why it exists. A build: `approve`, `review-changes`, `ci-failed`, `conflict`, `build-failed`, `no-change`. A review: `ci-passed` | |
| `inputs` | json | Everything the runner needs, fixed at creation (below) | |
| `state` | enum | `queued`, `leased`, `succeeded` or `parked` | `st` in Lease |
| `park_reason` | enum? | `budget-env` or `cancelled` | |
| `gen` | int | Leases issued so far | `gen` |
| `max_gen` | int | Leases allowed: 1 plus the ticket's unused environment retries at creation | `MaxGen` |
| `token` | int? | The live lease's fencing token | `tok` |
| `runner_id` | int? | The runner holding the live lease | `holder` |
| `leased_at` | ts? | | |
| `expires_at` | ts? | The lease dies at this time unless a heartbeat moves it. A heartbeat's move is written outside `step`, not logged: `rebuild` copies it from the source database (`UNLOGGED` in `server/store.ts`) | the moment of `Expire` |
| `head_at_lease` | sha? | The PR head when the lease was issued. The push must replace exactly this | |
| `result` | json? | The accepted report (§3.7) | |
| `outcome` | enum? | `pushed`, `no-change`, `model-failed`, `workflow-refused`, `approve`, `changes` | which Ticket action it became |
| `usage` | json? | Token counts and turns from Claude Code's own final report: `{input, output, cache_read, cache_write, turns}`. A metric. It limits nothing | |
| `created_seq` | seq | | |
| `settled_seq` | seq? | | |

The spec checks one `MaxGen` for all jobs. A job with a smaller `max_gen`
parks where the spec allows `Cancel`, which reaches the same state (`parked`,
token and holder released, `net` unchanged), so the safety properties carry
over to per-job bounds no larger than the checked one.

`inputs` is fixed when the job is created and never changes:

```json
{
  "ticket": {"id": 12, "title": "...", "body": "...", "spec_hash": "..."},
  "repo": "owner/name",
  "branch": "factory/T12-1",
  "pr_number": 57 | null,
  "prompt": {"file": "prompts/build.md", "hash": "..."},
  "model": "claude-opus-5-5",
  "limits": {"wall_s": 2700, "max_turns": 150, "max_files": 60, "max_bytes": 400000},
  "context": {"cause": "review-changes", "review_job": 31, "findings": [...]},
  "config_hash": "..."
}
```

`pr_number` is null until the ticket has a pull request.

`context` carries what a rework needs. Its shape depends on `cause`:

| `cause` | `context` |
|---|---|
| `approve`, `build-failed`, `no-change`, `ci-passed` | `{cause}` |
| `review-changes` | `{cause, review_job, findings}`: the review job's id and its findings |
| `ci-failed` | `{cause, sha, runs}`: the head that failed and its check-run ids |
| `conflict` | `{cause, main_sha}`: the main commit to merge in |

It is data for the model. It never decides anything.

**States** are the Lease spec's.

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> leased: Lease
    leased --> succeeded: Deliver ok
    leased --> queued: Deliver fail or Expire, leases remain
    leased --> parked: Deliver fail or Expire, no leases remain
    queued --> parked: Cancel
    leased --> parked: Cancel
    succeeded --> [*]
    parked --> [*]
```

| State | Meaning |
|---|---|
| `queued` | Waiting for a runner to ask for work |
| `leased` | A runner holds it. Exactly one live token exists (`LeaseShape`) |
| `succeeded` | A report was accepted. `outcome` says what it meant. This includes a model failure: the lease did its work and returned a result |
| `parked` | It will never run again: it ran out of leases, or the ticket no longer wants it |

**How a job ends, and what the ticket does.** This table is the composition of
Lease and Ticket. Each row is one event, and it is one action in each spec.

| What happened | Lease action | Ticket action | Budget charged |
|---|---|---|---|
| Report: pushed a commit, job fresh | `Deliver` ok | `BuildPush` | none |
| Report: pushed a commit, head had moved | `Deliver` ok | `BuildNoChange` | none |
| Report: nothing to push | `Deliver` ok | `BuildNoChange` | `work` if there is no PR yet |
| Report: build session failed | `Deliver` ok | `BuildFail` | `work` |
| Report: push refused for `.github/workflows/` (`failed_step: "workflow"`) | `Deliver` ok | `BuildWorkflow` | none; ticket parks with `workflow-change` |
| Report: verdict approve | `Deliver` ok | `ReviewApprove` | none |
| Report: verdict changes | `Deliver` ok | `ReviewChanges` | `work` |
| Report: failed before or after the session, or the review session failed | `Deliver` fail | `BuildEnvFail` or `ReviewEnvFail` | `envs` |
| Report: the session failed, and the runner's probe of the model account failed too (`failed_step: "account"`) | `Deliver` fail | `BuildEnvFail` or `ReviewEnvFail` | `envs`. The account was out of usage or refused, so the change is not charged |
| Lease expired | `Expire` | `BuildEnvFail` or `ReviewEnvFail` | `envs` |
| Owner held the ticket, or its PR closed | `Cancel` | `Edit`, `Stop` or `PrClosed` | none |

The two environment rows keep the same job: Lease moves it back to `queued`
under the next lease, and Ticket's `EnvRetry` runs "it" again. They agree on
when to stop because `max_gen` is set to one more than the retries the ticket
has left. The lease that would exceed it is the retry the ticket cannot afford,
and both specs park at the same event.

### 3.5 Lease

A lease is a runner's claim on a job for a limited time. It is not a row: it is
the `token`, `runner_id`, `leased_at`, `expires_at` and `head_at_lease` columns
of a leased job, and it is gone when they are null. Main's head as the grant
names it to the runner is in the `LeaseGranted` event (`main_sha`), which `step`
takes only if it is the factory's current main. A review's findings are checked
against the diff from that main, not today's, so a correct review stands when
main moves during the session.

- **Token.** Every lease gets a new number from `factory.next_token`. A report
  is accepted only if the job is leased and the report carries the live token
  (`Accepts` in Lease). A runner whose lease expired holds a dead token, and
  its late report is refused by comparison. `NoStaleAccept` proves this, and
  `Lease.nofence` proves the token is the reason.
- **Heartbeat.** The runner heartbeats every 30 seconds. Each one moves
  `expires_at` to now plus 120 seconds. The answer tells the runner whether its
  token is still the live one. If it is not, the runner kills the sandbox
  (`LeaseLost`).
- **Hard limit.** Whatever the heartbeats say, a lease ends at `leased_at` plus
  the job's wall-clock limit plus 5 minutes.
- **Expiry** is the timer noticing `expires_at` has passed. The spec lets the
  server expire a lease at any moment and still proves `AllSettle`, so these
  numbers affect speed and cost, never correctness.

A lease that expires while its runner is still working makes a zombie. The
zombie's report is refused. Its push, if it lands, is seen as someone else's
push (`OtherPush`): it clears the review and restarts CI. A zombie can waste
work. It cannot make a stale verdict count.

### 3.6 Runner

A runner is one registered execution slot. It asks the server for work, runs
one job at a time in a fresh sandbox, and reports. A machine that should run
three jobs at once registers three runners.

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `id` | int | | a member of `Runners` |
| `name` | text | For humans | |
| `token_hash` | hash | SHA-256 of the runner's credential. The owner's client makes the credential in the runner's credential file (`scripts/factory runner-add`); only the hash reaches the server, in `RunnerRegistered`'s payload, so `rebuild` restores it. No two runners share one | |
| `enabled` | bool | A disabled runner is refused work | |
| `last_seen_at` | ts? | Last lease request or heartbeat. Written outside `step`, not logged: `rebuild` copies it from the source database (`UNLOGGED` in `server/store.ts`) | |
| `limited` | bool | The runner says its model account cannot run sessions now: out of usage, rate limited, or its token refused | |
| `limited_since` | ts? | | |
| `version` | text? | The runner build, as it reports it. Written outside `step`, not logged: `rebuild` copies it from the source database (`UNLOGGED` in `server/store.ts`) | |

**States.** Computed, not stored: `idle` (no leased job), `working` (holds a
lease), `limited` (online, but its model account cannot run sessions),
`offline` (not seen for 2 minutes), `disabled`. The runner's current
job is the job whose `runner_id` is this runner and whose state is `leased`
(`rjob` in Lease). A unique index allows one.

Runners are interchangeable. There is no capability matching in version 0. A
job names its model, and any runner can run any job. Review independence comes
from the job, not the runner: a review job always gets a fresh sandbox, sees
only the ticket text and the diff, and uses the review model from config.

"No runner online" is a normal state. Jobs wait in `queued`, the status page
says `runner:none-online`, and a fault is raised if it lasts (§3.12).

So is a **limited** runner. Sessions run on a Claude subscription (§15, D11),
and a subscription runs out of usage for hours at a time. A limited runner
keeps asking for work with `limited: true`, the server gives it none, and the
status page says `runner:model-limit`. §9 says how the runner finds out and
how it recovers. No ticket is charged for the wait.

### 3.7 Result

A result is what the runner reports when a job ends. **The runner writes it
from what it mechanically observed. No field is copied from model output
except review findings, which are validated first.**

Build:

```json
{"pushed": "<sha>" | null, "pr_number": 57 | null,
 "failed_step": "clone" | "model" | "account" | "push" | "workflow" | null,
 "note": "..." | null, "usage": {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "turns": 0} | null,
 "leak": true | false}
```

Review:

```json
{"sha": "<sha reviewed>", "verdict": "approve" | "changes" | null,
 "findings": [{"path": "src/a.ts", "line": 40, "text": "..."}],
 "failed_step": "clone" | "model" | "account" | null, "note": "..." | null, "usage": {...} | null,
 "leak": true | false}
```

`leak` is required, and `true` only when the runner found the model token in what
the session produced: the tree (a file's contents, its name, a link's target), the
`note` or the findings. The search (`holdsToken` in `runner/account.ts`) checks raw,
URL-encoded, JSON-escaped, base64/base64url, hex, UTF-16LE, and contiguous runs of at
least 24 characters, and `Git.clone` writes `.git/info/attributes` to neutralize
in-tree `working-tree-encoding` before `git add`. It is a tripwire for accidents, not a
wall against a hostile session: compressed containers (gzip, zip, etc.), reversed,
ciphered or per-character-split forms are not covered.
With `leak: true`, the server requires a sealed result: `failed_step: "model"`, `note`
null or the fixed leak note, `pushed` null and `pr_number` equal to
`job.inputs.pr_number` (null for a first build) on builds, and `sha` equal to
`job.head_at_lease` with `verdict` null and no `findings` on reviews; any other shape is
refused with 400 and the lease stays leased. Accepting a `leak: true` report parks the
ticket (`park_reason: "token-leak"`), raises a `token-leak` fault on the job in the same
transaction (§3.12), and pauses the reporting runner from receiving new leases until the
owner acknowledges the fault (if it is the only runner, other tickets' jobs stay queued
until then).
Because the Worker refuses reports without `leak`, and the `RUNNER_PROTOCOL` check only
gates new leases (an in-flight runner that already holds a lease when the Worker switches
over can finish under the old report shape and have its report rejected with 4xx, which the
runner treats as final), upgrading across a wire-shape change follows a paired rollout:

1. **Halt and drain**: run `scripts/factory halt 'paired rollout'` so no new lease is
   granted, then wait until an authenticated `POST /factory/sql` read with
   `{"sql":"SELECT id, state FROM jobs WHERE state = 'leased'"}` returns `rows: []`
   (every active lease has reported or expired).
2. **Deploy Worker and wait**: run `scripts/deploy/deploy.sh deploy`, which bundles
   `BUILD_COMMIT` and waits until `GET /factory` reports that commit (if the wait times out,
   wait and re-read `scripts/factory get factory`; do not deploy twice).
3. **Reinstall runners from the same commit**: run `sudo scripts/runner-service/install.sh`
   on each runner host (set `RUNNER_USER=<user>` if not the default; pass `--server <url>`
   only on first install — writes `.commit` and restarts the service).
4. **Verify compatibility before resuming**: read `scripts/factory get factory` (confirm
   `commit` and every runner's `version` match, with a recent `last_seen_at`) and
   `scripts/factory get faults` (no open `config-mismatch` fault).
5. **Resume**: run `scripts/factory resume`.

`note` is the session's last message, cut to 2,000 characters. It is shown to
the owner beside the job and is never parsed. It is how a session says "I
could not do this because the ticket contradicts itself" without that
sentence deciding anything. V1 had the agent write `blocked: ...` to a file
that the runner then acted on.

| `failed_step` | Covers | Class |
|---|---|---|
| `clone` | anything before the model session: clone, sandbox start, fetching inputs | environment |
| `model` | the session: crash, wall-clock limit, turn limit, output the runner rejects, a diff over the size limit | the change, for a build. Environment, for a review |
| `account` | the session failed, and a probe of the model account then failed as well: out of usage, rate limited, or the token refused (§9) | environment |
| `push` | anything after the session: commit, the push losing its compare-and-swap, opening the PR | environment |
| `workflow` | GitHub refused the push because it changes `.github/workflows/` and the builder App lacks `workflows` permission (probe 17) | owner work (`BuildWorkflow`, `park_reason: "workflow-change"`) |

A failed review session is an environment failure because it produced no
verdict about the change. Charging the change for it would trigger a rebuild
with nothing to fix.

The server validates a result before it accepts it. A build result must have a
well-formed SHA or null. A review result must name `head_at_lease` as its
`sha`, must have at least one finding if the verdict is `changes`, and every
finding must point at a line the diff changed: the server reads the diff's lines
against main as the lease named it (`GitHubPort.changedLines`, §3.5) into the
report's event, and `step` checks them. A
result that fails validation is treated as `failed_step: "model"`.

### 3.8 Observation

An observation is one reading of a PR's current state, taken by the server
through the GitHub API. It is the only way GitHub facts enter the factory.

```json
{
  "pr_number": 57,
  "state": "open" | "closed",
  "merged": false, "merge_sha": null,
  "base_ref": "main",
  "head_ref": "factory/T12-1",
  "head_sha": "<sha>",
  "main_sha": "<sha>",
  "behind_by": 0,
  "diff_fp": "<hash>" | null,
  "files": ["src/a.ts", "..."],
  "owner_lane": true,
  "owner_review": {"state": "approved", "sha": "<sha>", "fp": "<hash>"} | null,
  "ci": {"sha": "<sha>", "state": "pending" | "pass" | "fail" | "error", "runs": [123, 124]}
}
```

A head with no checks reported yet reads as `pending`, by the rule of §10.2.
`head_ref` binds a first push to its ticket: a build's first report names the PR
it opened, and `step` takes it only if that PR is on the job's branch and its head
is the pushed commit. Later pushes are bound by the ticket's own `pr_number`.
`owner_review` is null unless the latest review by a code owner is an approval.

An observation is complete or it is not used: if any API call it needs fails,
no event is produced and the read is retried. `step` never sees half a reading.

`core/observe.ts` gives the rules that turn an observation into spec actions. In short, the
server compares the reading with the ticket row, and each difference is one
action by "someone else": the head moved, main advanced, the PR closed, CI
finished, the owner approved or withdrew.

**When PRs are observed.**

| Trigger | Delay |
|---|---|
| A webhook naming the PR, its head commit, or main | at once |
| The ticket is granted the merge slot | at once, and the merge decision waits for it |
| A branch update or merge call is answered | the answer carries a fresh reading |
| Sweep: ticket in `ci`, `queued`, `merge` or `owner` | every 60 seconds |
| Sweep: ticket in `build` or `review` with an open PR | every 5 minutes |
| Ticket in `idle`, `hold`, `parked` or `merged`, or PR closed | not observed |

Readings that change nothing are not logged. Only `observed_at` moves.

### 3.9 Merge slot and queue

The merge slot is the right to do three things once a ticket is ready: bring
main into its PR branch, run CI on the result, and call the merge. One ticket
holds it at a time. (A ticket in `ci` recovering from a `Baseline` halt may also
update its branch once if main moved.)

The queue is not a table. It is the tickets in phase `queued`, ordered by
`queued_seq`. The slot is the `slot` column, and a unique index allows one row
to have it.

- **Joining.** A ticket enters `queued` when CI has passed on its head, the
  factory's review approves its diff, and the owner has approved if the diff is
  owner-lane.
- **Waiting costs nothing.** Main can move any number of times while a ticket
  waits. The ticket is not updated and CI is not rerun. `CiLinear` proves a
  ticket is re-tested at most once per turn at the front, plus once for each
  merge made by someone outside the factory, and `Queue.noslot` shows that
  without the slot the bound fails with three tickets.
- **Granting.** When no ticket holds the slot and the factory is not halted,
  the oldest queued ticket gets it (`SlotGrant` in Ticket, `Grant` in Queue).
- **At the front.** The holder reads the PR once more. If its head is behind
  main it merges main in and waits for CI on the new head, still holding the
  slot. When CI has passed on a head that contains main, it calls the merge.
- **Giving it up.** The holder releases the slot when it merges, and whenever
  it leaves the front for any other reason: a conflict, a failed CI run, a head
  moved by someone else, a missing owner approval, a hold, a closed PR, an
  exhausted budget. `SlotShape` proves the slot is held only in `merge`,
  `merging`, and `ci` after the holder's own update. `NoStarve` proves every
  queued ticket gets the slot or leaves the queue.
- **Never held for a human.** The owner's GitHub approval is collected before
  a ticket joins the queue. If it is lost at the front, the ticket leaves the
  queue for `owner` and rejoins at the back when the owner approves again.

The cost is two CI runs for a typical ticket: one on its own head before
review, and one at the front if main has moved. A ticket whose head still
contains main at the front merges with no second run.

Throughput is one merge per CI run. Batching several tickets into one run is
left out of version 0 (§15, D4).

### 3.10 Event

An event is one thing that happened. The `events` table is append-only: a
trigger rejects updates and deletes. It is the history of every change.

| Field | Type | Meaning |
|---|---|---|
| `seq` | int | Order of arrival. The factory's clock |
| `ts` | ts | Wall-clock time, for humans and for timers |
| `kind` | enum | `EVENT_KINDS` in `core/types.ts`, handled in `core/step.ts` |
| `actor` | text | `owner:<id>`, `runner:<id>`, `github`, `timer` or `server` |
| `ticket_id` | int? | |
| `job_id` | int? | |
| `dedup` | text? | Unique when present. A second event with the same key is answered from the first |
| `payload` | json | The event's content: a command, a report, an observation |
| `actions` | json | The spec actions `step` applied for it, in order. Empty if no spec action was taken |
| `rejected` | text? | Why it was not applied: `stale-token`, `not-enabled`, `invalid`, `duplicate`, or `invariant`: rolled back for breaking an invariant or a constraint. A runner is told `stale-token` for the first and `invalid` for every other, `invariant` included: the factory has halted, resending the report gets the same answer, so the runner drops the work and its lease expires (`server/runner-api.ts`) |
| `ticket_after` | json? | The whole ticket row after the event, if it changed, or as it stood if `step` refused the event: the owner's answer names why from it (`ownerRefusal` in `core/step.ts`) |
| `config_hash` | hash | |

Three properties follow.

- **Current state is a lookup.** The `tickets` and `jobs` rows are the state.
  Nothing replays the log to answer "what is true now".
- **Every change is in the history.** The row change and its event are written
  in one transaction, so they cannot disagree. "Why is it in this state" is the
  list of events for that ticket, each naming the spec actions it caused.
- **The log implies the state, within one version.** Under one version of the
  code, the config and the prompts, feeding every event's `kind`, `actor` and
  `payload` through `step` from an empty database reproduces the tables: the
  simulation checks it at every restart and at the end of every seed (§13.3).
  Across versions it need not: a deploy may answer an old event differently. So
  nothing restores by replaying: a restore loads the export, a snapshot of
  every table, as data (§8).

### 3.11 Effect

An effect is one request to the outside world. `step` returns effects. The
server writes them in the same transaction as the state, and carries them out
afterwards. A crash between the two loses nothing: the effect row is still
there and is carried out on restart.

| Field | Type | Meaning |
|---|---|---|
| `id` | int | |
| `kind` | enum | `EFFECT_KINDS` in `core/types.ts`. What each does on GitHub is in `server/github/calls.ts` |
| `ticket_id` | int? | |
| `payload` | json | Everything needed to carry it out, including the SHAs it is pinned to |
| `state` | enum | `pending`, `running`, `done`, `failed` or `dropped`. This, `attempts`, `due`, `error`, `result_seq` and `started_at` are written by the executor, `server/effects.ts`, and not logged: `rebuild` copies them from the source database, so it never brings back as `pending` an effect that ran |
| `attempts` | int | |
| `due` | ts | Not before this time. Backoff sets it |
| `error` | text? | A code, never free text: `call-failed` (the call rejected, or passed its deadline), `answer-failed` (`apply` threw on its answer) |
| `created_seq` | seq | The event that produced it |
| `result_seq` | seq? | The event that recorded its result |
| `started_at` | ts? | When its last attempt started. A `RerunCi`'s is when the rerun was sent: the CI timeout of its head counts from it, so the time survives a restart |
| `fault_id` | int? | Once `failed`: the `effect-failed` fault raised for it (§3.12). Set by the alarm's fault read (`server/do.ts`), not logged: `rebuild` copies it from the source database (`UNLOGGED` in `server/store.ts`). The read visits only failed effects without one |

**States.**

| State | Meaning | Leaves by |
|---|---|---|
| `pending` | Waiting to be carried out, or to be retried after a transient failure | the executor picks it up |
| `running` | The call is out | the call returns, or the server restarts and it becomes `pending` again |
| `done` | A result was recorded as an event | never |
| `failed` | Attempts ran out. A failure event was recorded, and a fault raised | never |
| `dropped` | The ticket moved on before it ran, so it would do nothing useful | never |

Every effect is safe to carry out twice, because every write it makes is
pinned (`server/github/calls.ts` says how for each kind). Effects are independent: a failed status
post never delays a merge.

### 3.12 Fault

A fault is something that needs the owner's attention. Raising one always
produces an alert. The channel is a GitHub issue (§15, D7): the lowest-lift
choice, because the server already writes to GitHub.

| Field | Type | Meaning |
|---|---|---|
| `id` | int | |
| `class` | enum | See below |
| `subject` | text | What it is about: `T12`, `J31`, `effect:88`, `factory` |
| `detail` | json | Codes and ids. No free text |
| `raised_seq` | seq | |
| `acked_seq` | seq? | The owner saw it |
| `resolved_seq` | seq? | The condition ended |
| `notified_at` | ts? | Last alert sent. This and the two below are written when an alert is sent, and not logged: `rebuild` copies them from the source database |
| `notify_count` | int | |
| `issue_number` | int? | The alert issue opened for this fault |

One fault is open per `(class, subject)`. A condition that repeats does not
stack alerts.

| Class | Raised when | Resolved when |
|---|---|---|
| `parked` | a ticket parks | it is approved again or archived |
| `halted` | the factory halts for any reason but `owner` or `invariant` (an invariant halt raises `invariant` alone: one cause, one alert) | the owner resumes |
| `invariant` | a spec invariant was false after `step` | the owner resumes |
| `wait-owner` | an unarchived ticket has been in `owner` for 4 hours, or for `wait_unverified_s` (optional, default 300 s) with no reading able to vouch for its diff (reason `diff-unverified`, #201) | it leaves `owner`, that diff is vouched for, or it is archived |
| `wait-approve` | an unarchived ticket has been in `hold` for 24 hours | it leaves `hold` or is archived |
| `no-runner` | a job has been queued for 10 minutes with no runner seen | a runner asks for work |
| `model-account` | a runner reports itself limited | that runner asks for work without `limited` |
| `effect-failed` | an effect ran out of attempts | the owner acknowledges it |
| `merged-outside` | a PR was merged by someone other than the factory | the owner acknowledges it |
| `stuck` | a busy ticket has had no event for 60 minutes and the factory is not halted | it gets an event |
| `config-mismatch` | a runner's `config_hash` on `/runner/lease` differs from the server's or a queued job's | the runner asks for work with the matching hash or is disabled, or the mismatched job leaves `queued` |
| `export-failed` | the scheduled export to object storage fails (§8) | the next scheduled export succeeds |
| `token-leak` | the server accepts a sealed report with `leak: true` (§3.7), once per job: subject `J<id>`, detail the job, ticket and runner; the ticket parks (`token-leak`) and that runner is paused from new leases (other tickets' jobs wait in the queue if it is the only runner) | the owner rotates the token on the runner (re-read per job) and runs `scripts/factory ack <fault>` |
| `builds-failing` | two tickets in a row park because a job failed (`BuildFail`, `BuildEnvFail`, `ReviewEnvFail`; not a review's changes, not CI), at or after migration 6, with no build job that ended `pushed` or `no-change` between them (#259): subject `R<id>`, the runner of the later ticket's last failed attempt, detail each ticket's last failed attempt; that runner is paused from new leases (spec Lease `Trip`) | the owner fixes the runner and runs `scripts/factory ack <fault>`; not raised again for the same tickets, but a further such park raises it again |
| `slow-query` | the slowest database call since the previous fault sweep took `SLOW_QUERY_MS` (500) or more, or the one that read most rows read `SLOW_QUERY_ROWS` (50,000) or more, where the platform counts them (#292, server/sql.ts `timedSql`; kept in memory only): subject `factory`, detail the milliseconds or rows read and the statement's text without its values | the owner runs `scripts/factory ack <fault>`; the same measurement is not raised again, a later slow call is |

**States.** `open`, `acked`, `resolved`. An open fault is alerted at once,
again after 15 minutes, and again every 60 minutes until it is acknowledged or
resolved. Acknowledging stops the alerts. It does not resolve the fault.
`alerts.repeat_s` holds the offsets from the raise, then the period: `[900, 3600]`
alerts at 0, 15, 60, 120 minutes and so on. The first alert is the raise's
`Notify` effect; the repeats are sent by the alarm (`server/faults.ts`,
`server/do.ts`), from the raise's time whether or not the first went out, and a
repeat that fails is tried again a minute later. A failed `Notify` raises
`effect-failed` with the subject `effect:Notify`, so a channel that is down raises
one fault, not a chain.

**The alert is a GitHub issue.**

| Moment | What happens on GitHub |
|---|---|
| A fault is raised | The reviewer App opens an issue titled `ALERT: <class> <subject>` in the repository named by `alerts.repo`. The body holds the fault's class, subject and codes, and mentions the owner, which is what makes GitHub notify his phone |
| It is due again | A comment on the same issue, mentioning the owner again |
| The owner acknowledges it | He closes the issue. The server reads that the issue is closed, the same way it reads a pull request, and records `FaultAcked` |
| The condition ends first | The server comments that it is resolved and closes the issue |

The body and comments are built from codes and ids. No text from a model
goes into them, except a `model-account` fault's note, which is quoted as a
note.

The trade is stated: the channel rides on GitHub. If GitHub is down there is
no alert, and nothing can merge either. The fault machinery does not change if
the channel is swapped later: it sits behind `AlertPort`.

The alarm reads these conditions from live rows only, each table through a partial index of
them (`server/schema.sql`): unsettled tickets, queued jobs, open faults, failed effects not
yet alerted, and the last `InvariantViolated`. Of the history, only tickets merged outside
the factory stay in the read once archived, with their `merged-outside` faults.

`stuck` is the backstop. `Settles` proves the machine never stalls, so a stuck
ticket means the code or the world is not behaving as the spec assumes.

The factory cannot report its own death. A separate scheduled Worker reads
`factory.tick_at` every 5 minutes. If it is more than 5 minutes old, that
Worker opens the `ALERT: factory down` issue itself, with its own copy of the
GitHub sign-in code and nothing else from the server.

### 3.13 Config

One JSON file in the factory's own repository, loaded at deploy. Changing it is
a pull request on owner paths. Its SHA-256 is `config_hash`, recorded on every
event and job.

```json
{
  "repo": {"name": "owner/name", "main": "main", "required_checks": ["ci"], "merge_method": "squash"},
  "budgets": {"max_work": 2, "max_env": 2},
  "models": {"build": "claude-opus-5-5", "review": "claude-opus-5-5", "effort": "high"},
  "agent": {
    "max_turns": 150,
    "build": ["claude", "-p", "--setting-sources", "user", "--strict-mcp-config",
              "--output-format", "stream-json", "--verbose",
              "--model", "{model}", "--effort", "{effort}", "--max-turns", "{max_turns}",
              "--permission-mode", "acceptEdits",
              "--allowedTools", "Bash", "Read", "Edit", "Write", "Glob", "Grep",
              "--no-session-persistence", "--", "{prompt}"],
    "review": ["claude", "-p", "--setting-sources", "user", "--strict-mcp-config",
               "--output-format", "stream-json", "--verbose",
               "--model", "{model}", "--effort", "{effort}", "--max-turns", "{max_turns}",
               "--permission-mode", "acceptEdits",
               "--allowedTools", "Bash", "Read", "Write", "Glob", "Grep",
               "--no-session-persistence", "--", "{prompt}"],
    "probe": ["claude", "-p", "--setting-sources", "user", "--strict-mcp-config",
              "--output-format", "stream-json", "--verbose", "--model", "{model}",
              "--max-turns", "1", "--", "Reply with the single word ok."],
    "probe_s": 300
  },
  "prices": {"claude-opus-5-5": {"input": 4000000, "output": 20000000, "cache_read": 200000, "cache_write": 5000000}},
  "limits": {
    "build": {"wall_s": 2700},
    "review": {"wall_s": 1200},
    "diff": {"max_files": 60, "max_bytes": 400000}
  },
  "timers": {
    "heartbeat_s": 30, "lease_ttl_s": 120, "ci_timeout_s": 3600, "ci_start_s": 600,
    "sweep_active_s": 60, "sweep_job_s": 300,
    "wait_owner_s": 14400, "wait_approve_s": 86400, "no_runner_s": 600, "stuck_s": 3600
  },
  "alerts": {"repo": "owner/name", "mention": "<owner's GitHub login>", "repeat_s": [900, 3600]}
}
```

The deployment loads `factory.deploy.json`: this file with the repository,
`alerts.repo` and `alerts.mention` filled in, and nothing else different
(`server/deploy.test.ts`). The runner on the Mac hashes the same file.

**Models.** Both job kinds default to Claude Opus 5.5, `claude-opus-5-5`
(Leo, Dec 6, 2026). `effort` is set explicitly because that model's own
default is medium.

**Prices.** Sessions are paid for by a flat subscription (§15, D11), so
`prices` bills nothing. It is used to estimate what the same work would cost
per token, which is the only way to compare one ticket's cost with another's.
The values are millionths of a dollar per million tokens, at the list prices
when this was written: $4 in, $20 out, $0.20 for a cache read, and $5 for
a cache write, taken as 1.25 times the input price, an assumption to confirm
against the current price list.

With one model for both, a review shares more of the builder's blind spots
than a second model family would. Its independence is structural instead: a
fresh sandbox that sees only the ticket text and the diff (§9). `models.review`
can name another model at any time. The measure that says whether to is
escaped defects: changes the review approved that later had to be fixed.

The numbers are starting values, to be tuned from measurements. The spec's
`MaxWork` and `MaxEnv` are these budgets. TLC checks them at 2 and 1. The
properties do not depend on their size, because a budget only ever decides
between "retry" and "park".

The worst case for one approval is `max_work + 1` builds, as many reviews, and
`max_env` retries (a first run plus `max_env` retries; the config sets 2): at most
8 job runs, each under its own time and turn limits. A push to the PR by someone else can add a review on top.

### 3.14 Identities

| Identity | Held by | Can | Cannot |
|---|---|---|---|
| **Owner** | Leo | Every owner command (`server/owner.ts`). Approve code-owner paths on GitHub | |
| **Builder App** | Private key on the server. A 1-hour token, limited to one repository, is handed to the runner with each build lease. Permissions: Contents and Pull requests, read and write; Actions, read | Push PR branches, open PRs, download failed CI job logs. Server-side, it also makes the branch-update merge commit | Approve a PR, merge to main, push to main |
| **Reviewer App** | Private key on the server only. Permissions: Contents, Pull requests, Commit statuses, Actions and Issues, read and write, and Checks, read. Actions is what lets it rerun CI. Issues is what lets it open alerts | Approve a PR, call the merge, rerun CI, open and close alert issues | Leave the server. No runner ever holds it |
| **Runner** | One credential per runner | Ask for work, heartbeat, report, for its own leases | Read tickets it does not hold, send owner commands |
| **Model login** | A Claude subscription token, in a file on the runner's host that only the runner's user can read. The runner passes it into the sandbox for the length of a job | Run model sessions on the subscription | Reach GitHub or the server: the sandbox has no network route to either |

The subscription token is the one real credential inside a sandbox, and code a
model wrote runs beside it. §9 says what protects it and what does not.

A compromised runner holds a builder token for at most an hour. With it, it can
push to PR branches. It cannot approve or merge, because GitHub requires an
approval from someone other than the PR's author, and only the server can give
one (§10.1).

---

## 4. The transition function

`core/step.ts` is the transition function. `server/effects.ts` carries out its
effects, `server/do.ts` runs the timers, and `server/github/calls.ts` carries
out the GitHub calls.

## 6. How the primitives work together

Each scenario lists events in order, the spec actions each one becomes, and the
state afterwards. `T` is a ticket, `J` a job, `R` a runner.

### 6.1 The straight path

```mermaid
sequenceDiagram
    participant O as Owner
    participant S as Server
    participant R as Runner
    participant G as GitHub
    O->>S: create T12, then approve at its spec_hash
    Note over S: Approve. J40 build queued. T12 in build
    R->>S: lease
    S-->>R: J40, token 91, inputs, builder token
    Note over S: Lease
    R->>G: push factory/T12-1, open PR 57
    R->>S: report J40 token 91, pushed abc
    S->>G: read PR 57
    Note over S: Deliver, BuildPush. T12 in ci, ci pending
    G-->>S: webhook, checks finished on abc
    S->>G: read PR 57
    Note over S: CIDone pass, CiPass. J41 review queued. T12 in review
    R->>S: lease
    S-->>R: J41, token 92, read-only token
    R->>S: report J41 token 92, approve, findings
    Note over S: Deliver, ReviewApprove. T12 queued. SlotGrant. T12 in merge
    S->>G: read PR 57, head is abc and not behind main
    Note over S: RequestMerge. pinned abc. T12 in merging
    S->>G: approve PR 57 at abc, then merge at abc
    G-->>S: merged as def
    Note over S: MergeOk. T12 merged. Slot free
```

| # | Event | Actions | T12 after |
|---|---|---|---|
| 1 | `TicketCreated` | | `idle` |
| 2 | `Approved` | `Approve` | `build`, J40 queued, budgets 0 of 2 and 0 of 3 |
| 3 | `LeaseGranted` | `Lease` | J40 leased to R1, token 91 |
| 4 | `JobReported` | `Deliver`, `BuildPush` | `ci`, PR 57 open at `abc`, `ci = pending` |
| 5 | `PrObserved` | `CIDone`, `CiPass` | `review`, J41 queued |
| 6 | `LeaseGranted` | `Lease` | J41 leased, token 92 |
| 7 | `JobReported` | `Deliver`, `ReviewApprove`, `SlotGrant` | `merge`, `rev_ok`, `slot` |
| 8 | `PrObserved` | `RequestMerge` | `merging`, `pinned_sha = abc` |
| 9 | `MergeAnswered` | `MergeOk` | `merged`, `merge_rec` all true |

One CI run, two jobs, nine events. Step 8's reading changed nothing on the
ticket, but it unblocked `RequestMerge`, so it is logged.

### 6.2 The review asks for changes

4 as above. 5: CI passes, review job J41 starts. Then:

| # | Event | Actions | T12 after |
|---|---|---|---|
| 7 | `JobReported` J41: `changes`, two findings | `Deliver`, `ReviewChanges` | `build`, `work_used = 1`, J42 queued with `cause: review-changes` and the findings |
| 8 | `JobReported` J42: pushed `abd` | `Deliver`, `BuildPush` | `ci`, `rev_ok = false`, `ci = pending` |
| 9 | `PrObserved` | `CIDone`, `CiPass` | `review`, J43 queued |
| 10 | `JobReported` J43: `approve` | `Deliver`, `ReviewApprove`, `SlotGrant` | `merge` |

If J43 had asked for changes again, `work_used` would be 2. A third time finds
the budget spent, and the ticket parks with `budget-work`. A `parked` fault
alerts the owner, who reads the findings and either edits the ticket or
approves again for a fresh budget.

### 6.3 A runner dies, and comes back as a zombie

T12 already has an open PR, and J40 is a rework build.

| # | Event | Actions | State after |
|---|---|---|---|
| 1 | `LeaseGranted` J40 to R1, token 91 | `Lease` | J40 leased |
| 2 | R1 loses its network. No heartbeat for 120 seconds | | |
| 3 | `LeaseExpired` J40 token 91 | `Expire`, `BuildEnvFail` | J40 queued again, `gen = 1`, `env_used = 1`. T12 still `build` |
| 4 | `LeaseGranted` J40 to R2, token 95 | `Lease` | J40 leased, `gen = 2` |
| 5 | R1 returns and reports J40 with token 91 | rejected: `stale-token` | nothing changes. R1 is told its lease is gone |
| 6 | R1 had also pushed commit `zzz` before reporting | | |
| 7 | `PrObserved`: head is `zzz`, which nobody was told about | `OtherPush` | `job_fresh = false`, `ci = pending` |
| 8 | R2's push fails: the branch is no longer where it started | | |
| 9 | `JobReported` J40 token 95, `failed_step: push` | `Deliver` fail, `BuildEnvFail` | J40 queued, `gen` still 2, `env_used = 2`, `job_fresh` true again |
| 10 | `LeaseGranted` J40 to R2, token 96 | `Lease` | J40 leased, `gen = 3`. It builds on top of `zzz` |

The zombie cost one environment retry and nothing else. If R1's push had not
landed, step 5 would be the whole story.

### 6.4 Two tickets and a moving main

T12 and T13 are both reviewed and queued, T12 first. Both heads were built on
main at `m0`.

| # | Event | Actions | After |
|---|---|---|---|
| 1 | T12's review approves | `ReviewApprove`, `SlotGrant` | T12 `merge`, holds the slot |
| 2 | T13's review approves | `ReviewApprove` | T13 `queued`. The slot is taken |
| 3 | T12 is read: not behind | `RequestMerge` | T12 `merging` |
| 4 | `MergeAnswered` T12: merged | `MergeOk`, then `SlotGrant` for T13 | T12 `merged`. Main is `m1`. T13 `merge`, holds the slot |
| 5 | T13 is read: behind main by one | `MainAdvances` | T13 `up_to_date = false`. Effect `UpdateBranch` |
| 6 | `BranchAnswered` T13: updated, new head `h2`, same diff | `UpdateBranch` | T13 `ci` with the slot, `ci = pending`, `rev_ok` still true |
| 7 | `PrObserved` T13: CI passed on `h2` | `CIDone`, `CiPass`, `RequestMerge` | T13 `merging` |
| 8 | `MergeAnswered` T13: merged | `MergeOk` | T13 `merged`. Main is `m2` |

T13 was re-tested once, on the exact tree that landed. While it waited in step
2 to 4 it cost nothing. With ten tickets queued behind T12, step 4 would still
cause exactly one branch update, not ten.

If T13's CI had failed at step 7 it would be run again once (`CiRetry`). A
second failure with main green is `CiBlame`: T13 gives up the slot and goes
back to `build` with the failed checks as context, and the next ticket in line
takes the slot.

### 6.5 A ticket on the owner's paths

T14 changes a file CODEOWNERS assigns to the owner.

| # | Event | Actions | T14 after |
|---|---|---|---|
| 1 | `JobReported`: pushed. The reading says `owner_lane = true` | `BuildPush` | `ci` |
| 2 | CI passes, the review approves | `ReviewApprove`, `ToOwner` | `owner`. `waitingOn` is `owner:github-review` |
| 3 | 4 hours pass | `FaultRaised` `wait-owner` | an alert |
| 4 | The owner approves PR on GitHub. `PrObserved` | `OwnerApprove`, `FromOwner`, `SlotGrant` | `merge` |
| 5 | T14 is read: behind main. Then `BranchAnswered`: GitHub's merge of main left the diff as it was. If its reading still shows the review T14 accepted, on whichever commit | `MainAdvances`, then `UpdateBranch` with `owner_ok` kept (`clean-kept`) | `ci` with the slot; `CiPass`, merged: asked once |
| 6 | If it shows none (dismissed) | `UpdateBranch` with `owner_ok := false` (`clean-dismissed`), then `CiPass`, `ToOwner` | `owner`; the owner approves again |

GitHub has done both across its own merge of main: kept the approval and
reported it on the new head (Dec 10, and the deployed log of Dec 15), and
dismissed it (the probes run of Dec 17, #207). The factory does not take
GitHub's word for which diff a review covers (#180). In two sentences: an
approval counts for the diff the factory first saw it appear on, and for
nothing else; where GitHub no longer shows that approval, the owner is asked
again. In detail: `OwnerApprove` records
the reviews and the diff's fingerprint (`owner_reviews.accepted`), and the approval
stands exactly while GitHub still counts those reviews as approving and the
diff is the recorded one, on whatever commit GitHub reports them. A changed
diff needs a later review: one that appeared after the factory read that
diff without it (`owner_reviews.seen`), since GitHub may move an approval it
keeps onto a new head; nothing trusts GitHub's commit or time for a review.
A dismissed one ends it, and the merge call refuses itself unless the
accepted approval stands on its own reading (`server/effects.ts`). So
"one ask per change" holds wherever GitHub keeps the approval, and also on a
repository that never dismisses. A person's push that changes the diff
(`OtherPush`) always asks again. An approval already showing at the first
reading of a diff never counts: in normal running that needs the owner to
approve in the minute between a person's push (or a compare that lagged) and
the factory's next reading, since the factory reads its own pushes as the build
reports them; at the deploy of migration 3, every open owner-lane PR asks
again. With code owners of separate paths, one ask per change holds for one
owner; when one of several re-approves after an update, all are asked again
(`ToOwner`, then the wait-owner fault). Probe 6 records each case with main's
review rules; the fakes keep, move and dismiss (`REVIEW_ACROSS`).

### 6.6 CI fails: four different causes

| Cause | What the factory sees | Actions | Cost to the ticket |
|---|---|---|---|
| A flaky test | `fail`, then `pass` on the rerun | `CIDone` fail, `CiRetry`, `CIDone` pass, `CiPass` | none |
| The change is wrong | `fail` twice, and main is green | `CiRetry`, `CiBlame` | one rework |
| Main is broken | `fail` twice (or any `fail` once main is known red) | `CiRetry`, `Baseline` | none. The factory halts and alerts; `Baseline` drops the result (`ci = none`). After the owner resumes, `UpdateBranch` brings main in if main moved (otherwise `CiAgain` asks for CI once more) |
| CI itself broke: timed out, cancelled, never started | `error` | `CiEnv`; behind main, `UpdateBranch` instead (#303) | one environment retry; a conflict, one rework |

Main is also read on its own schedule. If it turns red while no ticket is
failing, `MainObserved` halts the factory before any ticket is tested against
it.

### 6.7 The owner intervenes

- **Stop** while J40 is building T12: `Stopped` becomes `Stop` and `Cancel`.
  T12 is `hold`, J40 is `parked` with `cancelled`. R1's next heartbeat is told
  the lease is gone, and it kills the sandbox. If R1 had already pushed, the
  next approval's build starts from that head.
- **Edit** while T12 is `queued`: `spec_hash` changes, T12 is `hold`, the
  approval is stale. `Approve` must name the new hash. The new approval clears
  `rev_ok`, so the existing PR is rebuilt against the new text and reviewed
  again.
- **Stop while a merge call is out**: the command is answered "merging, try
  again". The call is answered within 60 seconds. If it merged, there is
  nothing to stop. If it did not, the retry applies.
- **Halt**: `Halted` sets `factory.halted`. Running jobs finish and report.
  Tickets advance until their next step is gated: a queued job is not leased,
  a failed CI run is not rerun, the slot is not granted, a branch is not
  updated, a merge is not called. `waitingOn` shows `owner:resume`. `Resumed`
  settles every busy ticket, and work continues from the same states.

### 6.8 Crashes and lost answers

- **The server restarts after commit, before an effect ran.** The effect row is
  `pending`. The next alarm carries it out.
- **The server restarts while a merge call is out.** The effect is `running`,
  and becomes `pending` on restart. Carrying it out again starts by reading
  the PR. If the first call merged it, the answer is `merged`. If not, the
  merge is called again for the same pinned SHA.
- **The merge response is lost.** Same as above, inside one attempt.
- **A runner's report is lost.** The runner repeats it until it gets an
  answer. The first copy is applied. Later copies have the same `dedup` key and
  get the first answer.
- **A webhook is lost.** The sweep reads the PR within 60 seconds.
- **GitHub is unreachable.** Observations fail whole and are retried. Effects
  back off. Nothing is decided on a partial reading. Tickets wait where they
  are, and `stuck` alerts if it lasts an hour.

### 6.9 Someone else touches the PR

- **A person pushes a commit.** `OtherPush`: the review and the owner's approval
  are cleared, CI starts over, a running job's result will not count as fresh.
  A queued ticket leaves the queue (`Unqueue`) and comes back through CI and a
  new review.
- **A person closes the PR.** `OtherClose`, then `PrClosed`: job cancelled, slot
  released, parked with `pr-closed`. The next approval opens a new branch and
  PR.
- **A person merges the PR on GitHub.** Treated as closed, parked with
  `merged-outside`, and a fault. The factory did not gate that merge and does
  not claim it.
- **A person merges something else into main.** `MainAdvances` on each ticket
  as it is next read. Waiting tickets ignore it; only the slot holder (or a
  ticket in `ci` recovering from a `Baseline` halt) acts on it.

---

## 7. Interfaces

### 7.4 Model access

There is no model route on the server in version 0. A session talks to the
model API directly from its sandbox, on the subscription token (§9). The
server never sees a model call and holds no model credential.

What that gives up is metering by the server: there is no per-job spend limit
and no monthly cap, because a subscription has no price per call. The bounds
on a job are its wall clock and its turn limit, and the bound on the whole
factory is the subscription's own usage limit, handled in §9. A proxy with
per-call metering returns with an API key (§16).

---

## 8. Storage

The schema is `server/schema.sql`. One transaction around `step` is `server/store.ts`.

Schema upgrades are numbered migrations (`server/migrations.ts`) applied in order, each in a transaction, when the Durable Object starts, with applied numbers recorded in `schema_migrations`. A new database is created from `schema.sql` and stamped at the latest number. Start refuses a database whose version is newer than the code knows or whose resulting schema differs from `schema.sql`. Text enumerations live in `BEFORE INSERT` / `BEFORE UPDATE` triggers (`BEFORE INSERT` only on append-only `events`), so a migration extends an enumeration by dropping and recreating triggers without rebuilding any foreign-key parent or rewriting `events`. Migrations never rewrite `events`; `rebuild` is the simulation's log-agreement check, not a recovery or the upgrade path.

The export (`server/export.ts`) is a snapshot of the whole database at one seq, at the object's first alarm after a start and then hourly, once the log holds an event: every table's rows in chunks stored under their SHA-256, and a manifest, written last, that names them. An export cut short leaves the last manifest whole; a chunk the bucket holds is not written again. An export only extends the history the bucket holds: a database that does not hold the last manifest's events (its storage lost, or restored from an older export), or that has events when the manifest has none, is refused, and nothing in the bucket is written or deleted. The first export after a start, and then one a day, reads back every chunk, and only that makes it verified (`verified_at`, apart from `last_ok_at`, in the owner's `GET /factory`). A restore (`scripts/restore.ts`) reads only what a manifest names, checks every hash, and loads the rows as data: no `step`, no config, no prompts, so no deploy changes what it gives back. An export at another migration number is refused: the commit at that number restores it, and the next start migrates it. The import (`server/import.ts`, `scripts/factory import <prefix>`) puts an export into a factory whose storage was lost: only into an empty one (no row but its factory row and migrations), so it never writes over a history. It loads one chunk per transaction into copies of the tables, then, in one transaction, moves the rows in and logs `Halted` (reason `owner`, a note naming the prefix, seq and export time) through `step`, so no merge call, branch update or CI rerun starts on an hour-old belief; the owner resumes once its pull requests were read again. An owner's `Halted` on a factory already halted is taken and changes nothing, so a snapshot that was halted keeps its halt and reason, and the log still records the import. No event is taken and the alarm does nothing while it runs; a restart midway leaves the factory empty. Ids go on from the snapshot's, so it refuses while GitHub holds a `factory/T<n>` branch or open pull request for a ticket above the snapshot's, or an open alert issue no fault of the snapshot holds: a restored factory would push to, or adopt, what it does not know. Each refusal names the command that clears it. Its export then goes on under the restored history's own prefix, which refuses it if a newer backup is there (issue #211). The rehearsal's replay check (`scripts/e2e/replay.ts`) starts from a snapshot read at the start of its run and decides again only that run's events.

---

## 9. Runner and sandbox

`runner/` is the reference for the runner: its file headers carry the trust
boundary, the steps, how a session's outcome is read, and the model account
(`runner/account.ts`).

---

## 10. GitHub

### 10.1 Repository settings

The factory relies on GitHub to enforce what GitHub can. Each setting is a
second, independent lock on something the spec also guards.

| Setting on main | What it guarantees, even if the factory is wrong | Spec property |
|---|---|---|
| Changes only by pull request. No direct or force pushes | main moves only by a merge | |
| Required status checks, listed in `required_checks` | an untested head cannot merge | `MainGreen` |
| Branches must be up to date before merging | a head tested on an older main cannot merge | `MainGreen`. `Ticket.nostrict` and `Queue.nostrict` show it is needed |
| One approving review required, and not from the PR's author | a runner holding a builder token cannot merge by itself: the builder App authored the PR and cannot approve it | |
| Approvals are dismissed when new commits are pushed | nobody can add a commit after an approval and merge it | |
| Review from code owners required | owner paths need the owner | `OwnerMerge` |
| Squash merging only | with an up-to-date head, the tree that lands is exactly the tree CI tested | `MainGreen` |
| A `CODEOWNERS` file on main | defines the owner's paths. In every repository the factory works on it lists `.github/`, so a build cannot change the workflow file without the owner (probe 15). What the workflow runs (scripts, `package.json`, test configs) is outside `.github/`: a change to it is the review's, like a loosened test (§13.6). In the factory's own repository it also lists `spec/`, `core/`, `scripts/`, the config and the prompts | `ownerLane` |
| CI runs on pull requests and on pushes to main | every head and every main commit has a result to read | `Baseline` |

One more setting is on in the sandbox and was not planned for: **every review
conversation must be resolved before merging.** It is harmless as long as the
factory never opens a review thread, which is why findings are posted as one
ordinary comment (`server/github/calls.ts`). Probe 14 checks both halves.

Where the repository belongs to an organization, one more rule exists: only
the reviewer App may merge into main. The sandbox is on Leo's personal
account (§15, D6), where GitHub does not offer it. So a person with write
access can merge around the factory. The factory detects that and reports it
as `merged-outside`. It cannot prevent it.

Protecting a branch of a private repository needs a paid GitHub plan. That is
`DESIGN.md`'s open decision 1, and it still decides whether this section
applies as written.

---

## 11. Observability

Everything observable is a query over `events`, `jobs` and `effects`. There is
no separate metrics pipeline to disagree with the state.

| Measure | Definition |
|---|---|
| Cycle time | from `Approve` to `MergeOk`, per ticket |
| Rework rate | reworks per merged ticket, split by cause: `review-changes`, `ci-failed`, `conflict`, `build-failed`, `no-change` |
| Cost per merge | an estimate: the token counts in `usage` over a merged ticket's jobs, at the list prices in config. The subscription itself is a flat cost |
| CI runs per merge | times `ci` became `pending`, per merged ticket. The slot's purpose is to keep this near 2 |
| Environment failure rate | env retries per job, split by `failed_step` and lease expiry |
| Time waiting, by `waitingOn` | where tickets spend their time: runner, CI, slot, owner |
| Unattended merges | merged tickets whose only owner events are approvals |
| Time to awareness | from a fault raised to its acknowledgement |

The first three are `DESIGN.md`'s headline numbers. A scheduled summary may
describe them in prose. It controls nothing.

The status page shows, for every ticket that is not archived: its phase, what
it is waiting on, its budgets, its PR, and its last events with the actions
each one caused.

---

## 12. Failure handling

Every failure has a mechanical detector, a response that is a spec action, and
a bound. Nothing is retried without a budget, and nothing fails silently.

| Failure | Detected by | Response | Bound |
|---|---|---|---|
| Runner dies or hangs | lease expiry | `BuildEnvFail` or `ReviewEnvFail`: same job, next lease | `max_env`, then park |
| Zombie runner reports | dead token | rejected | |
| Zombie runner pushes | observation | `OtherPush`: review cleared, CI restarts | |
| Model session fails or runs long, and the account probe passes | runner: exit code, final status, wall clock | build: `BuildFail`. Review: `ReviewEnvFail` | `max_work` or `max_env` |
| Model output is malformed | runner or server validation | as a failed session | as above |
| Review asks for changes forever | work budget | park with `budget-work` | `max_work` |
| Push loses its compare-and-swap | runner | `BuildEnvFail` | `max_env` |
| Flaky test | first CI failure on a head | `CiRetry` | once per head |
| The change breaks tests | second failure, main green | `CiBlame` | `max_work` |
| Main is broken | second failure and main red, or main read directly | halt with `baseline` | waits for the owner |
| CI hangs or is cancelled | `error` conclusion, or the CI timeout (`ci_start_s` for a head behind main with no run) | `CiEnv`, or `UpdateBranch` if behind main | `max_env`; a conflict, `max_work` |
| Head moves under a job, a review, or the queue | observation | `OtherPush`, then `Unqueue` | |
| Main moves under the slot holder | observation, or the merge refused | `UpdateBranch`, or `MergeRefused` | one re-test per turn, plus one per outside merge |
| Merge refused for an unmodelled reason | the answer plus a fresh reading | `MergeError` | `max_env` |
| Branch update fails | the answer | `UpdateError` | `max_env` |
| Merge conflict with main | the answer | `UpdateBranch` conflict: rework | `max_work` |
| The conflict build leaves a conflict marker | runner, after the session: a file git marked still holds one, or main's label is in a file the session changed (`runner/job.ts`) | as a failed session: `BuildFail` | `max_work` |
| Merge answer lost, or server restarts mid-call | the effect is still `running` | carried out again. It reads the PR first | |
| Webhook lost | sweep | read within 60 seconds | |
| GitHub unreachable | observation fails whole | wait and retry. `stuck` fault after an hour | |
| A missing permission on a side action | the effect fails | fault. The merge is unaffected: effects are independent | 5 attempts |
| No runner online | job queued with no runner seen | `no-runner` fault | |
| Owner does not answer | wait-age clocks | `wait-owner`, `wait-approve` faults, repeated | |
| Code disagrees with the spec | invariant check, or a `CHECK` constraint | transaction rolled back, halt with `invariant` | waits for the owner |
| The subscription is out of usage, rate limited, or its token is refused | the account probe fails after a failed session | `failed_step: "account"`: env retry. The runner is limited and probes every 5 minutes. `model-account` fault | one env retry for the job in flight. Waiting tickets are not charged |
| The subscription token turns up in a commit or a report | the host's search before commit and before report | the job fails as `model`, a fault is raised, nothing is pushed or sent | |
| The factory itself is down | external health check | alert on the same channel | |

---

## 13. Verification

### 13.1 The specs

Three specs, ten configurations. Seven must fail: each removes one safeguard,
and TLC must find the violation it guards against.

| Configuration | Expect | Distinct states |
|---|---|---|
| `Ticket` | pass: 10 invariants, `Settles`, `MergedStays` | see CI: about 5 million |
| `Ticket.nostrict` | violates `MainGreen` | |
| `Ticket.nopin` | violates `ReviewedMerge` | |
| `Ticket.nohalt` | violates `NoHaltBreach` | |
| `Ticket.reach` | violates `NeverOwnerMerge`: an owner-lane merge is reachable | |
| `Lease` | pass: 5 invariants, `AllSettle`, `SettledStays` | about 20 thousand |
| `Lease.nofence` | violates `NoStaleAccept` | |
| `Queue` | pass: 4 invariants, `NoStarve`, `AllSettle`, `SettledStays` | about 1 million |
| `Queue.noslot` | violates `CiLinear` | |
| `Queue.nostrict` | violates `MainGreen` | |

TLC's coverage report shows every action in all three specs fires. No action
is dead, so no guard is accidentally unsatisfiable.

**What the specs do not prove.** They are checked within small bounds: two
approvals, two reworks, three tickets. The composition of Ticket with Lease
(§3.4) and with Queue (`core/step.random.test.ts`) is stated as a mapping and tested in simulation
(§13.3). It is not model-checked as one system. Everything concrete, such as
SHAs, fingerprints, the reading of GitHub and the timers, is below the specs
and is covered by the tests in §13.2 to §13.5.

### 13.2 Conformance: the code is the spec

`core/` exports one function per spec action, with the action's name. Each
takes an abstract state, the spec's variables and nothing else, and returns
the next state or "not enabled".

The test: TLC writes the full state graph of a configuration with
`-dump dot,actionlabels`. For every state in the graph and every action, the
set of next states `core/` computes must equal the set of edges TLC has with
that label. A missing transition fails. An extra transition fails.

- **Choices.** Where the spec picks a value, such as `upToDate' \in BOOLEAN` in
  `BuildPush`, the function takes it as a parameter and the test enumerates
  the parameter.
- **Model-only bounds.** The counters that only bound TLC's search, like
  `nPush`, do not exist in the code, and the comparison drops them. An action
  they guard has a `bound` over the raw TLC state, such as `nPush < MaxPush`.
  Where it is false the code is not run and TLC must have no edge with that
  label.
- **Stuttering.** When the config has `PROPERTIES`, TLC also writes a dashed,
  unlabelled self-loop on every state. The reader drops exactly those.
- **Size.** A configuration with one approval and one rework, and every other
  bound at 1, has 702,160 states and 3,813,302 edges in 4,515,462 lines, an
  840 MB file. All 36 Ticket actions fire in it. TLC writes it in under two
  minutes.

The same is done for Lease and Queue.

The concrete layer, which turns events into actions (`core/step.ts`, `core/observe.ts`), is small and
has no spec. It gets property tests: for random sequences of events, every
action it emits is enabled in the abstract state it is applied to.

### 13.3 Simulation

The whole server runs in one process against a fake GitHub, fake runners and a
virtual clock. A seeded random schedule drives it:

- owner commands at random moments, including edit, stop and halt mid-flight
- runners that crash, stall, return as zombies, and send reports twice
- pushes, closes and merges by "other people", and main advancing
- CI that passes, fails, flakes, errors and never answers
- GitHub refusing calls and failing them
- a server restart between any two steps, including between a commit and its
  effects, and in the middle of an effect

After every step the test asserts every invariant in §13.4. At the end of every
run it asserts that each ticket is at rest or the factory is halted. The fake
GitHub keeps its own record of what each merged tree was tested against, so
`MainGreen` is checked against ground truth and not against the factory's own
belief. Every run's event log is then replayed from an empty database and must
rebuild the same tables, and the run's exports must restore to them (§8).

Thousands of seeds run in CI. A failing seed is a reproducible bug.

### 13.4 Invariants at runtime

Checked inside the transaction, after `step`, on every row it changed. A
failure rolls back, records `InvariantViolated`, and halts the factory.

| Invariant | Check |
|---|---|
| `OneJob` | the ticket has a live job exactly in `build` or `review`, of the matching kind |
| `WorkNeedsApproval` | a ticket in a busy phase or `owner` has a current approval |
| `SlotShape` | the slot is held exactly as the spec allows, and by at most one ticket |
| `FrontTested` | a ticket in `merge` has CI passed on its head |
| `MergeRecorded` | `merged` exactly when `merge_rec` is set |
| `MainGreen`, `ReviewedMerge`, `OwnerMerge`, `ApprovedMerge` | at `MergeOk`, all four fields of `merge_rec` are true |
| `NoHaltBreach` | no `MergePr` effect is written while halted |
| `LeaseShape` | a job is leased exactly when it has a token and a runner |
| `OneLiveHolder` | a job's live lease has one holder: one `runner_id` per leased job, and at most one leased job per runner |
| `MergedStays` | a merged ticket's phase does not change |

### 13.5 Two more checks

- **GitHub probes** (`scripts/github-probes/`): the assumptions about GitHub,
  run against a real repository. They run from a GitHub Actions workflow
  started by hand, with a second private key per App kept as secrets of an
  Actions environment that releases them only to runs from main. The keys the
  server uses are write-only in Cloudflare's secret store and cannot be read
  by a script.

### 13.6 What the review is, and is not

The review can block, is required (`ReviewedMerge`) and is never sufficient:
CI on the exact tree and the owner's approvals are required too. It is also
the only defence against three things. A build can loosen or delete a test
until it passes (Leo, Dec 8, 2026, issue #61): accepted until build issue 17
shows how often, when telling the reviewer which test files a diff removes or
shrinks is revisited. A conflict build can drop main's side of a conflict: the
runner refuses leftover markers (§12), and no mechanism can judge a resolution.
`package.json`, `package-lock.json`, the vitest configs and `tsconfig.json` are
accepted risk, not owner paths (Leo, Dec 14, 2026, issue #90 point 3): CI runs
them, and the review catches an unwanted change to dependencies or test
configuration, like a loosened test.

---

## 14. Build plan

Each milestone ends with a mechanical test. When it lands, the sections it
implements are deleted from this document.

| | Builds | Done when | Deletes |
|---|---|---|---|
| **M0** | The specs and this design. This pull request | TLC passes all ten configurations. Leo has ruled on §15 | |
| **M1** | `core/`: the abstract reducers for Ticket, Lease and Queue, `waitingOn`, and the conformance test | conformance passes for all three specs in CI | §5.1, §5.2, §5.4 |
| **M2** | `server/`: the schema, `step`'s wrapper, events, effects, timers, faults, the owner and runner interfaces, against a fake GitHub. The simulation harness | 10,000 seeds pass, with restarts. Replay rebuilds every run | §3 field tables, §4, §8 |
| **M3** | The GitHub adapter: observation, the fingerprint, the CODEOWNERS matcher, the five write calls, the webhook. The probes | all probes pass on a sandbox repository | §5.3, §10 |
| **M4** | `runner/`, the model-account handling, the two prompts | on the sandbox repository, each scenario of §6 is driven end to end by a script and ends in the stated state | §7.4, §9 |
| **M5** | Alerts, the health check, the status page, the export | the cutover test below | §11, §12 |

**Where the code goes.** One file per section of this document, so that each
pull request adds a file and deletes the section it replaces.

| Path | Holds | Replaces |
|---|---|---|
| `core/lease.ts`, `core/ticket.ts`, `core/queue.ts` | one pure function per spec action | §5.2, §5.1, §5.4 |
| `core/observe.ts` | a reading compared with a ticket row, giving actions | §5.3 |
| `core/step.ts` | `step`: events to actions, settle, grant, `waitingOn`, the event and effect types | §4.1, §4.2 |
| `server/schema.sql` | the tables and constraints | §8 |
| `server/store.ts` | one transaction around `step`, with the runtime invariant checks | §13.4 |
| `server/export.ts` | the export and its restore, and the read-only query | §8 |
| `server/import.ts` | the import of an export into an empty factory | §8 |
| `server/effects.ts` | the effect executor | the catalogue and rules of §4.3, which issue 07 deleted |
| `server/do.ts` | the Durable Object: event intake, the alarm, faults | §4.4, which issue 07 deleted |
| `server/owner.ts`, `server/runner-api.ts` | the two HTTP interfaces | §7.1, §7.2 (deleted) |
| `server/github/` | the adapter: `observe.ts`, `calls.ts`, `webhook.ts` | §4.3, §7.3, §10.2, §10.3 |
| `server/sim/` | the simulation harness, fake GitHub and fake runners | §13.3 |
| `runner/` | the runner daemon, `job.ts`, and the Lima sandbox | §9 |
| `prompts/` | `build.md` and `review.md` | |
| `scripts/github-probes/` | the 14 probes | |

**The cutover test**, fixed before it starts: 20 tickets in a row reach
`merged` on a real repository with no owner action other than approvals, and
no invariant violation. The cost ceiling is $20 per merge, against the
estimate from token counts at list prices. Leo set it on Dec 6, 2026 and does
not expect it to bind, since sessions run on a subscription. What a
subscription does run out of is usage, so the run also reports how long the
runner was limited.
A ticket that parks on a budget does not break the streak. A rescue does.

**Order of risk.** M1 is first because the whole approach rests on conformance
working. If equality against a 700-thousand-state graph is impractical, that
should be known in a week, before any server exists. M3's probes come before
the runner for the same reason: they are the cheapest way to find out that
GitHub does not behave as §10 assumes.

---

## 15. Decisions

Leo ruled all but D10 on Dec 6, 2026. D10 is open, with a recommendation.

| # | Decision | Status | Outcome, and why |
|---|---|---|---|
| D1 | Where runners run | **Ruled** | Leo's Mac for now, one Lima VM per job (§9). The factory builds only while the Mac is awake, and says so. An always-on runner can be added later without a design change |
| D2 | How state is stored | **Ruled** | One typed row per ticket, with the spec's variables as columns, plus the append-only event log. Current state is a lookup, and every change is in a history written in the same transaction |
| D3 | A plan stage in version 0 | **Ruled** | None. The approved ticket text is the plan |
| D4 | The shape of merging | **Ruled** | The serial merge slot, as specified here. Batching returns only if measured CI time makes one merge per run too slow |
| D9 | Where this document lives | **Ruled** | `research/`, shrinking as the milestones land |
| D5 | Dismiss approvals on new commits | **Ruled** | On, and applied to the sandbox. With it on, GitHub dismisses an approval on a content push (probe 5). On its own clean merge of main it has done both: kept the approval and reported it on the new head (probe 6, Dec 10, run 48451353472, measured on the reviewer App; the owner's review in the deployed log of Dec 15) and dismissed it (probe 6, Dec 17, run 49958154690), #207. The factory binds the owner's approval to the reviews and diff it accepted (§6.5, #180): a second ask only after a dismissal or a changed diff, whatever commit GitHub reports the review on |
| D6 | GitHub plan, and personal or organization repository | **Ruled** | Leo's personal account on a paid plan. Every rule of §10.1 applies except "only the reviewer App may merge", which GitHub offers to organizations only |
| D7 | The alert channel | **Ruled** | A GitHub issue, for now: the lowest lift (§3.12). It rides on GitHub, which Leo accepts |
| D8 | Models and the agent program | **Ruled** | Claude Opus 5.5 for build and for review, by default (§3.13). The program is Claude Code in headless mode, as in V1, started from a command template in config (§9) |
| D10 | PR 1 | Open | Recommended: keep it as the record of the review, and do not merge it as the architecture. Its findings that survive are in the specs here |
| D11 | How model sessions are paid for | **Ruled** | A Claude subscription token, as in V1, for now. Consequences, all in §9: the token sits inside the sandbox, so it is fenced instead of absent. There is no per-job spend limit, only time and turn limits. Usage limits are found by a probe session. For scale: V1's recorded token counts for 22 merged tickets would price out at a median of about $2 and a 90th percentile of about $5 per merged ticket on an API key at Opus 5.5 list prices, taking a cache write at 1.25 times the input price |

---

## 16. Not in version 0

From `DESIGN.md`, unchanged: dependencies between tickets, epics, a design
stage, several repositories, priorities, money budgets, dashboards and chat.

Considered for this design and left out. Each returns as a spec change first,
when a measurement asks for it.

| Left out | What would bring it back |
|---|---|
| An API key behind a server-side proxy, with per-job spend limits and no real credential in the sandbox | leaving the subscription |
| Batching several tickets per CI run | queue wait dominating cycle time |
| Priorities in the queue | a ticket that must jump the line |
| Capability matching of runners | a second kind of runner |
| Holdout scenarios and mutation testing of the target repository's tests | escaped defects that CI and review both passed |
| Summarize-and-continue for long sessions | sessions that hit the wall clock while still making progress |
| A replay benchmark for model and prompt changes | the first proposed model or prompt change |
| A client-side copy of state with optimistic writes | a status page that feels slow |
| Tiers beyond owner and non-owner paths | a class of change that needs a different gate |
