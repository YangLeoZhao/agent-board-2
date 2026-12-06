# Agent Board V2: technical design

**Status: proposal for review, Dec 6, 2026.** Nothing here is approved until Leo says so.

This document describes every primitive in V2: what it is, its fields, its states,
and how the primitives work together. It is written to be built from.

**What is normative.** `spec/*.tla` decides every state transition, and TLC checks
it in CI. `DESIGN.md` states the rules. This document explains and adds the
concrete layer the specs abstract away: identifiers, fields, storage, interfaces.
Where this document and a spec disagree, the spec is right and this document has
a bug. `scripts/doc-check.py` fails CI if a spec action is missing from the
tables in §5, or if those tables name an action no spec has.

**This document shrinks.** When a milestone in §14 lands, the sections it
implements are deleted, and the code becomes the reference. A section that a
file replaces carries a `delete-when` marker naming the file, and the same
script fails CI if the file exists while the section does. The pull request
that adds the file deletes the section.

**Reading order.** §1 is the whole system on one page. §2 lists the primitives.
§3 describes each one. §4 and §5 are the transition function. §6 walks through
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
| `tick_at` | ts | When the timer last ran. Read by the health check | |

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
| `park_reason` | enum? | Why it parked: `budget-work`, `budget-env`, `pr-closed`, `merged-outside` | |
| `job_id` | int? | The job in flight | `job` is that job's kind, or `none` |
| `job_fresh` | bool | The head has not moved since the job was started | `jobFresh` |
| `slot` | bool | This ticket holds the merge slot | `slot` |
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
| `owner_review_sha` | sha? | The commit the owner's approval was given at | |
| `observed_at` | ts? | When the PR was last read | |
| `observe_due` | ts? | When to read it next | |

**CI, review and merge**

| Field | Type | Meaning | Spec |
|---|---|---|---|
| `ci` | enum | `none`, `pending`, `pass`, `fail` or `error`, for `head_sha` | `ci` |
| `ci_retried` | bool | A failed run on this head was already run again | `ciRetried` |
| `ci_since` | ts? | When `ci` became `pending`. The CI timeout starts here | |
| `ci_seen` | json? | The check-run ids of the last result consumed. A result is never consumed twice | |
| `rev_ok` | bool | The factory's review approved the current diff | `revOk` |
| `rev_at` | int | The `approval_no` under which that review ran | `revAt` |
| `rev_fp` | hash? | The `diff_fp` that review approved | |
| `rev_job_id` | int? | The review job that approved it | |
| `pinned` | bool | A merge call is out for exactly `head_sha` | `pinned` |
| `pinned_sha` | sha? | The SHA that call named | |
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
    ci --> build: CiBlame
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
exhausted budget goes to `parked` from wherever the budget is charged. §5.1
has every action.

**What a ticket is waiting on** is a pure function of the ticket and the factory
row, `waitingOn(ticket, factory, job)`. It is computed, never stored, so the
status page cannot disagree with the state.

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
| `expires_at` | ts? | The lease dies at this time unless a heartbeat moves it | the moment of `Expire` |
| `head_at_lease` | sha? | The PR head when the lease was issued. The push must replace exactly this | |
| `result` | json? | The accepted report (§3.7) | |
| `outcome` | enum? | `pushed`, `no-change`, `model-failed`, `approve`, `changes` | which Ticket action it became |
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
of a leased job, and it is gone when they are null.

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
| `token_hash` | hash | Hash of the runner's credential. The credential is shown once, at registration | |
| `enabled` | bool | A disabled runner is refused work | |
| `last_seen_at` | ts? | Last lease request or heartbeat. Not logged as an event | |
| `limited` | bool | The runner says its model account cannot run sessions now: out of usage, rate limited, or its token refused | |
| `limited_since` | ts? | | |
| `version` | text? | The runner build, as it reports it | |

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
 "failed_step": "clone" | "model" | "account" | "push" | null,
 "note": "..." | null, "usage": {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "turns": 0} | null}
```

Review:

```json
{"sha": "<sha reviewed>", "verdict": "approve" | "changes" | null,
 "findings": [{"path": "src/a.ts", "line": 40, "text": "..."}],
 "failed_step": "clone" | "model" | "account" | null, "note": "..." | null, "usage": {...} | null}
```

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

A failed review session is an environment failure because it produced no
verdict about the change. Charging the change for it would trigger a rebuild
with nothing to fix.

The server validates a result before it accepts it. A build result must have a
well-formed SHA or null. A review result must name `head_at_lease` as its
`sha`, must have at least one finding if the verdict is `changes`, and every
finding must point at a line the diff changed. A result that fails validation
is treated as `failed_step: "model"`.

### 3.8 Observation

An observation is one reading of a PR's current state, taken by the server
through the GitHub API. It is the only way GitHub facts enter the factory.

```json
{
  "pr_number": 57,
  "state": "open" | "closed",
  "merged": false, "merge_sha": null,
  "base_ref": "main",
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
`owner_review` is null unless the latest review by a code owner is an approval.

An observation is complete or it is not used: if any API call it needs fails,
no event is produced and the read is retried. `step` never sees half a reading.

§5.3 gives the rule that turns an observation into spec actions. In short, the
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

The merge slot is the right to do three things: bring main into a PR branch,
run CI on the result, and call the merge. One ticket holds it at a time.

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
| `kind` | enum | See the catalogue in §4.2 |
| `actor` | text | `owner:<id>`, `runner:<id>`, `github`, `timer` or `server` |
| `ticket_id` | int? | |
| `job_id` | int? | |
| `dedup` | text? | Unique when present. A second event with the same key is answered from the first |
| `payload` | json | The event's content: a command, a report, an observation |
| `actions` | json | The spec actions `step` applied for it, in order. Empty if it changed nothing |
| `rejected` | text? | Why it was not applied: `stale-token`, `not-enabled`, `invalid`, `duplicate` |
| `ticket_after` | json? | The whole ticket row after the event, if it changed |
| `config_hash` | hash | |

Three properties follow.

- **Current state is a lookup.** The `tickets` and `jobs` rows are the state.
  Nothing replays the log to answer "what is true now".
- **Every change is in the history.** The row change and its event are written
  in one transaction, so they cannot disagree. "Why is it in this state" is the
  list of events for that ticket, each naming the spec actions it caused.
- **The state can be rebuilt.** Feeding every event's `kind`, `actor` and
  `payload` through `step` from an empty database must reproduce the tables. A
  CI test does this on every recorded run of the simulation tests (§13.3).

### 3.11 Effect

An effect is one request to the outside world. `step` returns effects. The
server writes them in the same transaction as the state, and carries them out
afterwards. A crash between the two loses nothing: the effect row is still
there and is carried out on restart.

| Field | Type | Meaning |
|---|---|---|
| `id` | int | |
| `kind` | enum | See the catalogue in §4.3 |
| `ticket_id` | int? | |
| `payload` | json | Everything needed to carry it out, including the SHAs it is pinned to |
| `state` | enum | `pending`, `running`, `done`, `failed` or `dropped` |
| `attempts` | int | |
| `due` | ts | Not before this time. Backoff sets it |
| `error` | text? | A code, never free text |
| `created_seq` | seq | The event that produced it |
| `result_seq` | seq? | The event that recorded its result |

**States.**

| State | Meaning | Leaves by |
|---|---|---|
| `pending` | Waiting to be carried out, or to be retried after a transient failure | the executor picks it up |
| `running` | The call is out | the call returns, or the server restarts and it becomes `pending` again |
| `done` | A result was recorded as an event | never |
| `failed` | Attempts ran out. A failure event was recorded, and a fault raised | never |
| `dropped` | The ticket moved on before it ran, so it would do nothing useful | never |

Every effect is safe to carry out twice, because every write it makes is
pinned (§4.3 says how for each kind). Effects are independent: a failed status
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
| `notified_at` | ts? | Last alert sent |
| `notify_count` | int | |
| `issue_number` | int? | The alert issue opened for this fault |

One fault is open per `(class, subject)`. A condition that repeats does not
stack alerts.

| Class | Raised when | Resolved when |
|---|---|---|
| `parked` | a ticket parks | it is approved again or archived |
| `halted` | the factory halts for any reason but `owner` | the owner resumes |
| `invariant` | a spec invariant was false after `step` | the owner resumes |
| `wait-owner` | a ticket has been in `owner` for 4 hours | it leaves `owner` |
| `wait-approve` | a ticket has been in `hold` for 24 hours | it leaves `hold` |
| `no-runner` | a job has been queued for 10 minutes with no runner seen | a runner asks for work |
| `model-account` | a runner reports itself limited | that runner asks for work without `limited` |
| `effect-failed` | an effect ran out of attempts | the owner acknowledges it |
| `merged-outside` | a PR was merged by someone other than the factory | the owner acknowledges it |
| `stuck` | a busy ticket has had no event for 60 minutes and the factory is not halted | it gets an event |

**States.** `open`, `acked`, `resolved`. An open fault is alerted at once,
again after 15 minutes, and again every 60 minutes until it is acknowledged or
resolved. Acknowledging stops the alerts. It does not resolve the fault.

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
  "budgets": {"max_work": 2, "max_env": 3},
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
    "heartbeat_s": 30, "lease_ttl_s": 120, "ci_timeout_s": 3600,
    "sweep_active_s": 60, "sweep_job_s": 300,
    "wait_owner_s": 14400, "wait_approve_s": 86400, "no_runner_s": 600, "stuck_s": 3600
  },
  "alerts": {"repo": "owner/name", "mention": "<owner's GitHub login>", "repeat_s": [900, 3600]}
}
```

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
`max_env` retries: with the values above, at most 9 job runs, each under its
own time and turn limits. A push to the PR by someone else can add a review on top.

### 3.14 Identities

| Identity | Held by | Can | Cannot |
|---|---|---|---|
| **Owner** | Leo | Every owner command (§7.1). Approve code-owner paths on GitHub | |
| **Builder App** | Private key on the server. A 1-hour token, limited to one repository, is handed to the runner with each build lease. Permissions: Contents and Pull requests, read and write | Push PR branches, open PRs. Server-side, it also makes the branch-update merge commit | Approve a PR, merge to main, push to main |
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

### 4.1 `step`

<!-- delete-when: core/step.ts -->

`core/` exports `step(state, event)`. It reads only its arguments, and it
returns the new rows, the effects to request, and the list of spec actions it
applied. The server wraps it:

```
on event e:
  begin transaction
    1. dedup      if e.dedup was seen, return the first answer
    2. apply      turn e into spec actions for one ticket, or for the factory (§4.2)
                  each action's guard must hold, or e is recorded as rejected
    3. settle     for that ticket, apply the enabled factory action, and repeat
                  until none is enabled or one is waiting on an effect
    4. grant      if no ticket holds the slot and the factory is not halted,
                  give it to the oldest queued ticket, and settle that ticket
    5. check      every invariant in §13.4, on every row that changed
                  a failure rolls the transaction back and halts the factory
    6. write      rows, the event with its actions, and the effects
  commit
  carry out the effects (§4.3)
```

**Settle is deterministic.** For any ticket state at most one factory action is
enabled. The spec's guards are mutually exclusive by phase and by the value of
`ci`, with two exceptions that are settled by facts, not by choice:

- `CiBlame` or `Baseline`, when CI failed twice. Which one is decided by whether
  main is green or red. If that is not known for the current tip of main,
  settle requests a `ProbeMain` effect and stops. The answer arrives as a
  `MainObserved` event, and settle runs again.
- `UpdateBranch` merges cleanly or conflicts, or `UpdateError`. GitHub
  decides. Settle requests the `UpdateBranch` effect and stops. The answer is
  the event that carries the action.

So the order of events fully determines the outcome. There is no precedence
table, because two actions never compete.

**Settle terminates.** Every factory action either ends in a rest phase, waits
on an effect or a job, or moves strictly towards the merge. `Settles` is the
proof. The loop also has a hard limit of 16 actions per event, and exceeding it
is treated as an invariant failure.

**Halt and resume re-settle everything.** After `Resumed`, and after a
`MainObserved` that changes `baseline`, settle runs on every busy ticket,
because actions that were gated may now be enabled.

### 4.2 Event catalogue

<!-- delete-when: core/step.ts -->

Every event kind, where it comes from, and the spec actions it can become.
"Settle" means the factory actions of §5.1 that follow in the same transaction.

**From the owner** (§7.1). `dedup` is the request's idempotency key.

| Kind | Payload | Becomes |
|---|---|---|
| `TicketCreated` | `{title, body}` | a new row in `idle`. No spec action: this is `Init` |
| `TicketEdited` | `{ticket, version, title, body}` | `Edit`, if the text changed and `version` is current |
| `Approved` | `{ticket, spec_hash}` | `Approve`, if `spec_hash` is the ticket's current hash |
| `Stopped` | `{ticket}` | `Stop` |
| `Halted` | `{reason, note?}` | `Halt` |
| `Resumed` | `{}` | `Resume` |
| `TicketArchived` | `{ticket}` | sets `archived`. Allowed only at rest |
| `FaultAcked` | `{fault}` | marks the fault acknowledged. Also produced by the server when it reads that the fault's alert issue was closed |
| `RunnerRegistered`, `RunnerDisabled` | `{name}` / `{runner}` | a runner row |

**From runners** (§7.2).

| Kind | Payload | dedup | Becomes |
|---|---|---|---|
| `LeaseGranted` | `{job, runner, token, head_at_lease}` | | `Lease` in Lease. No Ticket action |
| `RunnerLimited`, `RunnerRecovered` | `{runner}` | | sets or clears the runner's `limited` flag. No spec action |
| `JobReported` | `{job, token, result, observation?}` | `report:<job>:<token>` | `Deliver` in Lease, and one job outcome in Ticket (§3.4). A build that pushed carries a reading of the PR taken by the server before the event is processed |

**From timers** (§4.4).

| Kind | Payload | dedup | Becomes |
|---|---|---|---|
| `LeaseExpired` | `{job, token}` | `expire:<job>:<token>` | `Expire` in Lease, and `BuildEnvFail` or `ReviewEnvFail` |
| `CiTimedOut` | `{ticket, head_sha}` | `citimeout:<ticket>:<head>:<ci_since>` | `CIDone` with `error` |
| `FaultRaised` | `{class, subject, detail}` | | a fault row and a `Notify` effect |
| `FaultResolved` | `{fault}` | | marks the fault resolved, and a `Notify` effect |

**From GitHub, by observation** (§3.8).

| Kind | Payload | Becomes |
|---|---|---|
| `PrObserved` | an observation | zero or more of `OtherClose`, `OtherPush`, `MainAdvances`, `OwnerApprove`, `OwnerRevoke`, `CIDone`, in that order (§5.3) |
| `MainObserved` | `{main_sha, ci}` | updates `main_sha` and `baseline`. A red main becomes `Halt` with reason `baseline`. `ci` is `"pending" \| "pass" \| "fail" \| "error"`: the state of main's required checks by the rule of §10.2, where `fail` is reported only after the one rerun |

**Answers to effects** (§4.3). `dedup` is `effect:<id>`.

| Kind | Payload | Becomes |
|---|---|---|
| `BranchAnswered` | `{ticket, outcome, sha?, observation}` | `updated`: `UpdateBranch`, merged cleanly. If the diff fingerprint changed, `OtherPush` instead. `conflict`: `UpdateBranch`, conflict. `error`: `UpdateError` |
| `MergeAnswered` | `{ticket, outcome, merge_sha?, observation?}` | `merged`: `MergeOk`. `refused` or `error`: `MergeRefused` or `MergeError` (§5.1) |
| `EffectFailed` | `{effect, kind, code}` | for `RerunCi`: `CIDone` with `error`. Others: a fault only |

**From the server itself.**

| Kind | Payload | Becomes |
|---|---|---|
| `InvariantViolated` | `{invariant, ticket, event}` | `Halt` with reason `invariant` |

An event whose action is not enabled is recorded with `rejected` set and
changes nothing. That is how a duplicate report, a report under a dead token,
an approval of outdated text and a stop of a merged ticket are all handled:
one rule, no special cases.

### 4.3 Effect catalogue

<!-- delete-when: server/effects.ts -->

| Kind | Requested by | Payload | Answer |
|---|---|---|---|
| `MergePr` | `RequestMerge` | `{ticket, pr, sha, method}` | `MergeAnswered` |
| `UpdateBranch` | settle, when `UpdateBranch` is enabled | `{ticket, branch, head_sha, main_sha}` | `BranchAnswered` |
| `RerunCi` | `CiRetry`, `CiEnv`, `CiAgain` | `{ticket, sha, runs}` | none: the next observation shows CI pending, then done |
| `ProbeMain` | settle, when `baseline` is unknown | `{main_sha}` | `MainObserved` |
| `Notify` | a fault raised or due again | `{fault}` | none |
| `PostStatus` | any phase change | `{ticket, sha, phase, review_job}` | none |

**`MergePr`** is the only effect that changes main.

1. Read the PR. If it is already merged at `sha`, answer `merged`. This makes
   a retry after a lost response safe.
2. As the reviewer App, approve the PR at `sha` if no approval of ours at that
   commit exists.
3. Call the merge with `sha` and `method`. GitHub refuses if the head is not
   `sha`, if the head is behind main, if a required check is not green, or if a
   required review is missing.
4. On success answer `merged` with the merge commit. On a refusal answer
   `refused`. On a timeout or server error, retry up to 3 times over 60 seconds
   from step 1, then answer `error`.
5. Every answer except `merged` carries a fresh observation, so `step` can tell
   "the PR changed under us" (`MergeRefused`) from "GitHub failed for a reason
   we do not model" (`MergeError`).

The owner part of that observation, rules 4 and 5 of §5.3, is applied after
the answer's action, when the ticket is out of `merging` and owner changes
are enabled again. A dismissed owner approval then costs one `MergeError` and
sends the ticket to `owner`. Without this ordering it would be dropped, and
the merge retried until the environment budget was gone.

**`UpdateBranch`** merges main into the PR branch as the builder App, with
GitHub's merge-a-branch call. The call is synchronous: it returns the new merge
commit, or "nothing to merge", or a conflict. The server then takes an
observation and answers `updated`, `conflict`, or after 3 failed tries over 60
seconds `error`. If the diff fingerprint is unchanged the review stands.
Retrying is safe: a second call finds nothing to merge, and the observation
reports the head that the first call made.

**`RerunCi`** asks GitHub to run the failed required checks again on `sha`.
**`ProbeMain`** reads the required checks on the tip of main. If they failed,
it reruns them once before reporting red, so one flaky run on main does not
halt the factory. **`Notify`** opens, comments on or closes a fault's alert
issue (§3.12). **`PostStatus`** sets a commit status named `factory` on the
head and, when `review_job` is not null, posts that review job's findings as
one ordinary PR comment. `review_job` is null when there are none to post. It
never opens a review thread: the branch rules require every thread to be
resolved, so a thread would block the merge. Neither is ever waited on.

**Rules for every effect.**

- `MergePr` and `UpdateBranch` always produce an answer, `error` at worst, so
  the ticket is never left waiting on them. The other kinds are attempted 5
  times with backoff of 5, 15, 60 and 300 seconds, then become `failed` with
  an `EffectFailed` event and a fault.
- While a ticket has a `MergePr` or `UpdateBranch` out (`effect_id` is set),
  observations of that ticket are not applied. The answer is applied first.
  This is what makes a branch update atomic from the ticket's point of view,
  as the spec models it.
- An answer whose action is no longer enabled, because the ticket has left
  the phase it was requested in or the factory was halted meanwhile, is
  applied as a plain observation. The owner may stop a ticket while its
  branch update is out. The update still happened, and it is then just a head
  that moved.

### 4.4 Timers

<!-- delete-when: server/do.ts -->

The Durable Object has one alarm. Each run does the following, each as ordinary
events through `step`, then sets the next alarm for the earliest due time or 15
seconds, whichever is sooner.

| Task | Produces |
|---|---|
| Leases whose `expires_at` or hard limit has passed | `LeaseExpired` |
| Tickets whose `ci` has been `pending` longer than `ci_timeout_s` | `CiTimedOut` |
| Tickets whose `observe_due` has passed | an observation, and `PrObserved` if it changes anything |
| Main not read for 60 seconds while any ticket is busy | `MainObserved` if it moved |
| Effects that are `pending` and due | their answers |
| Fault conditions (§3.12) that started or ended, and alerts that are due | `FaultRaised`, `FaultResolved`, `Notify` |
| Always | `factory.tick_at := now` |

Timers decide when something is noticed. They never decide what happens.

---

## 5. Every transition

Each table lists every action of one spec. `scripts/doc-check.py` compares the
first column with the spec.

### 5.1 Ticket (`spec/Ticket.tla`)

<!-- delete-when: core/step.ts -->

"Rework" means: if `work_used < max_work`, add one and start a new build job;
otherwise park with `budget-work`. "Env retry" means: if `env_used < max_env`,
add one, requeue the same job and set `job_fresh` again; otherwise park with
`budget-env`. Starting or
ending a job always releases the slot.

**The owner**

<!-- actions:Ticket -->
| Action | Carried by | From | Guard | Effect on the ticket |
|---|---|---|---|---|
| `Approve` | `Approved` | `idle`, `hold`, `parked` | the command names the current `spec_hash` | `approved`, `approved_hash := spec_hash`, `approval_no + 1`, budgets reset, `rev_ok := false`, new build job, phase `build`. If the PR was closed: `pr := none`, `pr_gen + 1`, every PR field reset (`ci := none`, `up_to_date` true, `ci_retried`, `owner_lane`, `owner_ok`, `pinned` false), and the build will open a new one |
| `Edit` | `TicketEdited` | any but `merging`, `merged` | the text changed | `spec_hash` changes and `approved_hash` is cleared, so the approval is stale. The job is cancelled and the slot released. Phase `hold`, except `idle` and `parked` stay |
| `Stop` | `Stopped` | any but `merging`, `merged` | `approved` | `approved := false`. Job cancelled, slot released. Phase `hold`, except `idle` and `parked` stay |
| `Halt` | `Halted`, `InvariantViolated`, a red `MainObserved` | any | the factory is running | `factory.halted := true`. No ticket changes |
| `Resume` | `Resumed` | any | the factory is halted | `factory.halted := false`. Every busy ticket is settled again |
| `OwnerApprove` | `PrObserved` | any but `merged` | PR open, `owner_lane`, not `owner_ok`, and the reading shows a code owner's approval on a commit with the current `diff_fp` | `owner_ok := true` |
| `OwnerRevoke` | `PrObserved` | any but `merging`, `merged` | PR open, `owner_lane`, `owner_ok`, and the reading shows no such approval | `owner_ok := false` |

**Job outcomes** (see §3.4 for which report becomes which)

| Action | Carried by | From | Guard | Effect on the ticket |
|---|---|---|---|---|
| `BuildPush` | `JobReported` | `build` | `job_fresh`, PR not closed | `pr := open`, `head_sha := pushed`, `ci := pending`, `ci_retried := false`, `up_to_date`, `owner_lane` and `diff_fp` from the report's reading, `owner_ok`, `rev_ok`, `pinned` all false. Phase `ci` |
| `BuildNoChange` | `JobReported` | `build` | PR not closed | PR open: phase `ci`, and the current head stays the candidate. No PR: rework |
| `BuildFail` | `JobReported` | `build` | PR not closed | rework |
| `BuildEnvFail` | `JobReported`, `LeaseExpired` | `build` | PR not closed | env retry |
| `ReviewApprove` | `JobReported` | `review` | PR open | fresh: `rev_ok := true`, `rev_at := approval_no`, `rev_fp := diff_fp`, phase `queued`. Not fresh: phase `ci` |
| `ReviewChanges` | `JobReported` | `review` | PR open | fresh: rework, with the findings as context. Not fresh: phase `ci` |
| `ReviewEnvFail` | `JobReported`, `LeaseExpired` | `review` | PR open | env retry |
| `CIDone` | `PrObserved`, `CiTimedOut`, `EffectFailed` of a `RerunCi` | any | `ci = pending` | `ci := pass`, `fail` or `error` |

**The factory's own steps**, taken during settle. Every action in this table
except `PrClosed` also requires the PR to be open.

| Action | Carried by | From | Guard | Effect on the ticket |
|---|---|---|---|---|
| `CiPass` | settle | `ci` | PR open, `ci = pass` | not `rev_ok`: new review job, phase `review`. `rev_ok` and `slot`: phase `merge`. `rev_ok`, no slot: phase `queued` |
| `CiRetry` | settle | `ci` | `ci = fail`, not `ci_retried`, not halted | `ci := pending`, `ci_retried := true`. Effect `RerunCi` |
| `CiBlame` | settle | `ci` | `ci = fail`, `ci_retried`, and `baseline = green` | rework, with the failed checks as context |
| `Baseline` | settle | `ci` | `ci = fail`, `ci_retried`, and `baseline = red` | the factory halts with reason `baseline`. `ci := none`, `ci_retried := false`. The ticket is not charged |
| `CiEnv` | settle | `ci` | `ci = error` | budget left and not halted: `env_used + 1`, `ci := pending`, effect `RerunCi`. Budget spent: park with `budget-env` |
| `CiAgain` | settle | `ci` | PR open, `ci = none`, not halted | `ci := pending`. Effect `RerunCi` |
| `Unqueue` | settle | `queued`, `owner`, `merge` | PR open, `ci` is not `pass` | phase `ci`, slot released |
| `NeedReview` | settle | `queued`, `merge` | `ci = pass`, not `rev_ok` | new review job, phase `review` |
| `ToOwner` | settle | `queued`, `merge` | `ci = pass`, `rev_ok`, `owner_lane`, not `owner_ok` | phase `owner`, slot released |
| `FromOwner` | settle | `owner` | `ci = pass`, `owner_ok` | phase `queued`, at the back of the line |
| `SlotGrant` | grant | `queued` | `ci = pass`, `rev_ok`, owner satisfied, not halted, no ticket holds the slot, and this is the oldest queued ticket | `slot := true`, phase `merge`, observe now |
| `UpdateBranch` | `BranchAnswered` | `merge` | `ci = pass`, `rev_ok`, owner satisfied, not `up_to_date`, not halted | merged cleanly: `head_sha := new`, `up_to_date := true`, `ci := pending`, `ci_retried := false`, `pinned := false`, `owner_ok` as the reading shows, phase `ci`, slot kept. Conflict: rework |
| `UpdateError` | `BranchAnswered` | `merge` | as `UpdateBranch`, and GitHub failed to do it | budget left: `env_used + 1`, and settle requests the update again. Budget spent: park with `budget-env` |
| `RequestMerge` | settle | `merge` | `ci = pass`, `rev_ok`, `up_to_date`, owner satisfied, not halted, and the PR was read since the slot was granted | `pinned := true`, `pinned_sha := head_sha`, phase `merging`. Effect `MergePr` |
| `PrClosed` | settle | `build`, `ci`, `review`, `owner`, `queued`, `merge` | `pr = closed` | job cancelled, slot released, park with `pr-closed` |

**GitHub's answer to the merge call**

| Action | Carried by | From | Guard | Effect on the ticket |
|---|---|---|---|---|
| `MergeOk` | `MergeAnswered` | `merging` | GitHub merged `pinned_sha` | phase `merged`, `pinned := false`, `merge_sha`, `merge_rec` computed, slot released |
| `MergeRefused` | `MergeAnswered` | `merging` | not merged, and after applying the answer's reading the PR is closed, its head is not `pinned_sha`, or it is behind main | `pinned := false`. PR open: phase `merge`, slot kept, and settle decides again. PR closed: `parked` |
| `MergeError` | `MergeAnswered` | `merging` | not merged, and the reading shows nothing changed | `pinned := false`. Budget left: `env_used + 1`, phase `merge`. Budget spent: park with `budget-env` |

**Everyone else**, all read from an observation

| Action | Carried by | From | Guard | Effect on the ticket |
|---|---|---|---|---|
| `OtherPush` | `PrObserved` | any but `merged` | PR open, and the reading's head is not `head_sha` | `head_sha := new`, `ci := pending`, `ci_retried := false`, `up_to_date`, `owner_lane`, `diff_fp` from the reading, `owner_ok`, `rev_ok`, `pinned`, `job_fresh` all false |
| `MainAdvances` | `PrObserved` | any but `merged` | `up_to_date`, and the reading says the head is behind main | `up_to_date := false` |
| `OtherClose` | `PrObserved` | any but `merged` | PR open, and the reading says it is closed, merged by someone else, or retargeted | `pr := closed`. `park_reason` will be `pr-closed` or `merged-outside` |
<!-- /actions -->

Some guards in these tables are stricter than the spec's. Each only delays or
refuses an action the spec allows. None adds a transition. `Approve` and
`Edit` check the hash and the version first. `SlotGrant` adds "oldest, and no
other holder", which is the Queue spec's `Grant`. `RequestMerge` waits for one
reading taken after the grant. `CiBlame` and `Baseline` wait until main's
state is known.

### 5.2 Lease (`spec/Lease.tla`)

<!-- delete-when: core/step.ts -->

<!-- actions:Lease -->
| Action | Carried by | Guard | Effect |
|---|---|---|---|
| `Lease` | `LeaseGranted`, written when a runner asks for work | the runner holds no job and is not limited, a job is `queued`, the factory is not halted | job `leased`, `gen + 1`, `token := factory.next_token`, which then increases, `runner_id`, `leased_at`, `expires_at`, `head_at_lease := ticket.head_sha` |
| `Finish` | runner side: the runner sends its report | the runner holds a job | a report is in flight. It may be delayed, repeated or reordered. The server learns of it only at `Deliver` |
| `Crash` | runner side: the runner dies | the runner holds a job | nothing reaches the server. The lease stays live until `Expire` |
| `LeaseLost` | the answer to a heartbeat | the runner's token is not the job's live token | the runner kills the sandbox and drops the job |
| `Expire` | `LeaseExpired` | job `leased`, and the event's token is the live one | token released. Leases remain: job `queued`. None remain: job `parked` with `budget-env` |
| `Cancel` | the same event as the Ticket action that ended the job: `Edit`, `Stop`, `PrClosed` | job `queued` or `leased` | job `parked` with `cancelled`, token released |
| `Deliver` | `JobReported` | job `leased`, and the report carries the live token | an environment failure: as `Expire`. Anything else: job `succeeded`, `result` and `outcome` stored, token released |
<!-- /actions -->

The Lease spec lets the server expire a lease at any moment. The halt guard
and the limited guard on `Lease` are extra. They remove fairness while they
hold and affect no safety property.

### 5.3 From an observation to actions

<!-- delete-when: core/observe.ts -->

`PrObserved` and the readings inside `JobReported`, `BranchAnswered` and
`MergeAnswered` all go through one function. It compares the reading `o` with
the ticket row `t` and emits actions in this fixed order. Each is applied only
if its spec guard holds.

| # | If | Emit |
|---|---|---|
| 1 | `t.pr = open` and `o` is closed, merged by someone else, or no longer targets main | `OtherClose` |
| 2 | `t.pr = open` and `o.head_sha != t.head_sha` | `OtherPush`, with `up_to_date := (o.behind_by = 0)`, `owner_lane := o.owner_lane`, `diff_fp := o.diff_fp` |
| 3 | `t.up_to_date` and `o.behind_by > 0` | `MainAdvances` |
| 4 | `t.owner_lane`, not `t.owner_ok`, and `o.owner_review` is an approval whose `fp` equals `o.diff_fp` | `OwnerApprove` |
| 5 | `t.owner_lane`, `t.owner_ok`, and `o.owner_review` is not an approval whose `fp` equals `o.diff_fp` | `OwnerRevoke` |
| 6 | `t.ci = pending`, `o.ci.sha = t.head_sha`, `o.ci.state` is final, and `o.ci.runs` is not `t.ci_seen` | `CIDone` with that state, and `ci_seen := o.ci.runs` |

Things an observation can show that are deliberately ignored:

- **A closed PR reopened.** A closed PR is abandoned. The next approval opens a
  new branch and a new PR.
- **CI results changing after they were final**, for example a person pressing
  "re-run" on GitHub. The factory reads CI for a head once per time it set
  `ci` to `pending`. GitHub's own required checks still guard the merge.
- **Labels, titles, comments, drafts.** No transition depends on them.

Rule 6's last condition matters after a rerun. A reading taken before GitHub
has registered the rerun still shows the old, final result. Without the check
that the runs are new, that stale result would be consumed a second time and
a flaky test would be blamed on the change.

How `o.ci.state` is computed from the required checks is in §10.2.

### 5.4 Queue (`spec/Queue.tla`)

<!-- delete-when: core/step.ts -->

Queue abstracts a ticket to seven states and proves what holds between
tickets. This table maps its actions onto Ticket's.

<!-- actions:Queue -->
| Action | In Ticket terms | Effect in Queue |
|---|---|---|
| `Ready` | a ticket enters `queued`: `ReviewApprove`, `CiPass` or `FromOwner` | joins the back of the queue, tested on the main its head contains, which may already be behind |
| `Grant` | `SlotGrant` | the oldest waiter takes the free slot |
| `Update` | `UpdateBranch`, merged cleanly | the head now contains main, and CI runs on it. Counted by `upd` |
| `Conflict` | `UpdateBranch`, conflict | slot released. Rework, or park |
| `CiPass` | `CiPass` with the slot held | tested on current main, back to deciding |
| `CiFail` | `CiBlame` with the slot held | slot released. Rework, or park |
| `Leave` | an exit that comes back by itself: `Unqueue`, `NeedReview`, `ToOwner`, a head moved during the re-test | leaves the line or the front, slot released. Returns through `Ready`. Queue bounds how often with its rework budget. Ticket charges nothing for these |
| `Request` | `RequestMerge` | the merge call is out |
| `Merged` | `MergeOk` | main advances by one, slot released |
| `Refused` | `MergeRefused` because main moved | back to deciding, slot kept |
| `Failed` | `MergeRefused` because the head moved, or `MergeError` with budget left | back to deciding, slot kept |
| `Outside` | someone else merges into main. Seen later as `MainAdvances` | main advances by one |
| `Stop` | an exit that waits for a human: `Edit`, `Stop`, `PrClosed`, a budget running out, and from a merge call `MergeRefused` on a closed PR or `MergeError` with the budget spent | leaves for good, slot released |
<!-- /actions -->

Queue follows a ticket through one approval, and its state is a function of the
Ticket phase: `work` is `build`, `review`, `owner`, and `ci` without the slot.
`queued` is `queued`. `front` is `merge`. `testing` is `ci` with the slot.
`merging` and `merged` are themselves. `parked` is `hold` and `parked`. A new
approval starts over as a new Queue ticket, and `idle` is before the first.

`Baseline` changes nothing in Queue: the holder stays in `testing` with the
slot. The halt it sets stops the line, so `NoStarve` holds between halts, not
across one.

---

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
| 5 | T14 is read: behind main. Then `BranchAnswered`, and its reading shows GitHub dismissed the owner's approval | `MainAdvances`, then `UpdateBranch` with `owner_ok := false` | `ci` with the slot |
| 6 | CI passes | `CiPass`, `ToOwner` | `owner`. The slot is released for the next ticket |
| 7 | The owner approves again | `OwnerApprove`, `FromOwner` | `queued`, at the back. `SlotGrant` follows when the slot is free |

Steps 5 to 7 are the cost of GitHub dismissing approvals when a branch is
updated. Whether it does depends on a repository setting (§10.1). The spec
allows both, so the factory is correct either way. The setting decides how
often the owner is asked twice.

### 6.6 CI fails: four different causes

| Cause | What the factory sees | Actions | Cost to the ticket |
|---|---|---|---|
| A flaky test | `fail`, then `pass` on the rerun | `CIDone` fail, `CiRetry`, `CIDone` pass, `CiPass` | none |
| The change is wrong | `fail` twice, and main is green | `CiRetry`, `CiBlame` | one rework |
| Main is broken | `fail` twice, and main is red | `CiRetry`, `Baseline` | none. The factory halts and alerts. After the owner resumes, `CiAgain` asks for CI once more |
| CI itself broke: timed out, cancelled, never started | `error` | `CiEnv` | one environment retry |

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
  as it is next read. Only the slot holder acts on it.

---

## 7. Interfaces

### 7.1 Owner commands

<!-- delete-when: server/owner.ts -->

HTTP on the Worker. The status page sits behind Cloudflare Access with the
owner's identity. A command-line client uses a bearer token. Every `POST` and
`PUT` carries an `Idempotency-Key` header, which becomes the event's `dedup`.

| Request | Body | Event | Refused with |
|---|---|---|---|
| `POST /tickets` | `{title, body}` | `TicketCreated` | |
| `PUT /tickets/:id` | `{version, title, body}` | `TicketEdited` | `409 version` if the ticket changed since it was read. `409 merging` |
| `POST /tickets/:id/approve` | `{spec_hash}` | `Approved` | `409 hash` if the text changed since it was read. `409 phase` unless `idle`, `hold` or `parked` |
| `POST /tickets/:id/stop` | | `Stopped` | `409 merging`. `409 phase` if not approved |
| `POST /tickets/:id/archive` | | `TicketArchived` | `409 phase` unless at rest |
| `POST /factory/halt` | `{note?}` | `Halted` | `409` if already halted |
| `POST /factory/resume` | | `Resumed` | `409` if not halted |
| `POST /faults/:id/ack` | | `FaultAcked` | |
| `POST /runners` | `{name}` | `RunnerRegistered` | answers with the credential, once |
| `DELETE /runners/:id` | | `RunnerDisabled` | |

A refusal is recorded as a rejected event, so a refused approval is as visible
in the history as an accepted one.

Reads, all side-effect free: `GET /tickets`, `GET /tickets/:id` (the row, its
`waitingOn`, its events), `GET /jobs/:id`, `GET /factory`, `GET /faults`,
`GET /events?after=<seq>`, `GET /healthz`. The status page is one page built on
these. It holds no state of its own.

### 7.2 Runner protocol

<!-- delete-when: server/runner-api.ts -->

Runners call the server. The server never calls a runner, so a runner needs no
open port.

**`POST /runner/lease`** `{limited}` waits up to 25 seconds for work. It answers
`204`, or:

```json
{
  "job": 40, "token": 91, "kind": "build",
  "inputs": { "...": "as in §3.4" },
  "head_at_lease": "<sha>" | null,
  "main_sha": "<sha>",
  "github": {"token": "<installation token>", "expires": 1796684400000},
  "heartbeat_s": 30
}
```

The job chosen is the oldest queued review job, or if there is none the oldest
queued build job. Reviews go first because a review is short and its ticket is
one step from the queue. The GitHub token is created before the transaction
that issues the lease, so a failure to create one never spends a lease. For a
build it can write to the repository's branches and pull requests. For a
review it can only read.

A runner that sends `limited: true` is recorded as limited and always gets
`204`. The first request without it clears the flag. The model login is not
in the grant: it never leaves the runner's host.

**`POST /runner/heartbeat`** `{job, token}` answers `{live: true, github}`,
where `github` is null unless a fresh GitHub token is being handed over
because the old one is within 10 minutes of expiring, or `{live: false}`. On `false` the runner kills the sandbox and discards the work.

**`POST /runner/report`** `{job, token, result}` answers
`{accepted: true}`, or `{accepted: false, reason}` where the reason is
`stale-token`, `invalid` or `duplicate`. Any `5xx` or timeout means "send it
again". The runner keeps heartbeating until the report is answered.

### 7.3 GitHub webhook

<!-- delete-when: server/github/webhook.ts -->

`POST /github/webhook`, verified by signature. The payload is used for exactly
one thing: finding which PR to read. A `pull_request`, `pull_request_review`,
`check_run`, `check_suite` or `status` delivery sets `observe_due` to now on
the ticket with that PR number or that head SHA. A `push` to main triggers a
read of main. An `issues` delivery triggers a read of the open alert issues.
No field of any payload reaches `step`.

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

<!-- delete-when: server/schema.sql -->

One SQLite database inside the Durable Object. The row change, the event and
the effects of one `step` are one transaction.

Enumerations are `CHECK` constraints. The invariants that can be stated over a
single row are `CHECK` constraints too, so the database refuses a row the spec
forbids even if the code has a bug. The same invariants are checked by `step`'s
wrapper (§13.4) and proved by TLC: three independent copies.

```sql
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
  observe_due   INTEGER,

  ci            TEXT NOT NULL DEFAULT 'none'
                CHECK (ci IN ('none', 'pending', 'pass', 'fail', 'error')),
  ci_retried    INTEGER NOT NULL DEFAULT 0,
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
  -- OneJob: a job exactly in the two job phases (its kind is checked in code)
  CHECK ((phase IN ('build', 'review')) = (job_id IS NOT NULL)),
  -- WorkNeedsApproval
  CHECK (phase NOT IN ('build', 'ci', 'review', 'owner', 'queued', 'merge', 'merging')
         OR (approved = 1 AND approved_hash = spec_hash)),
  -- MergeRecorded
  CHECK ((phase = 'merged') = (merge_rec IS NOT NULL)),
  -- budgets
  CHECK (work_used BETWEEN 0 AND max_work),
  CHECK (env_used BETWEEN 0 AND max_env),
  CHECK ((phase = 'parked') = (park_reason IS NOT NULL)),
  CHECK ((pr = 'none') = (pr_number IS NULL))
);
-- one ticket holds the merge slot
CREATE UNIQUE INDEX one_slot ON tickets (slot) WHERE slot = 1;
CREATE INDEX queue ON tickets (queued_seq) WHERE phase = 'queued';
CREATE INDEX due ON tickets (observe_due) WHERE pr = 'open';
CREATE UNIQUE INDEX pr_of ON tickets (pr_number) WHERE pr = 'open';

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
                ('stale-token', 'not-enabled', 'invalid', 'duplicate')),
  ticket_after  TEXT,
  config_hash   TEXT NOT NULL
);
CREATE INDEX ticket_events ON events (ticket_id, seq);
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
  result_seq    INTEGER
);
CREATE INDEX effects_due ON effects (due) WHERE state = 'pending';

CREATE TABLE faults (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class         TEXT NOT NULL CHECK (class IN
                ('parked', 'halted', 'invariant', 'wait-owner', 'wait-approve',
                 'no-runner', 'model-account', 'effect-failed', 'merged-outside', 'stuck')),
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
```

**Order of writes.** `one_slot` is checked at each statement. When one event
releases the slot and grants it, as in §6.4 step 4, the row giving it up is
written first.

**Size.** A ticket's whole life is on the order of 20 to 60 events. At 50
merges a day that is a few thousand rows a day, far inside what one SQLite
database handles. `ticket_after` is the largest column, at about 1 KB.

**Getting the data out.** A Durable Object has no external SQL console. Two
things replace it, and both are built by milestone 5 and exercised in the
cutover test: a scheduled export of `events` to object storage, and an
owner-only `POST /factory/sql` that runs a read-only query. There is no
write path around `step`. An owner who needs to force a state does it with a
command the spec has, and if the spec lacks the command, that is a spec change.

---

## 9. Runner and sandbox

<!-- delete-when: runner/job.ts -->

The runner is a small daemon. For each lease it creates a fresh sandbox, runs
one model session inside it, and reports what it mechanically observed.

**Trust boundaries.** The host process holds the GitHub token, the runner
credential and the model subscription token, and is trusted to do git
correctly. The sandbox holds the checked-out tree and, in the agent's
environment, the subscription token. Nothing the model writes is executed by
the host, and nothing the model says is copied into a field the server acts
on.

**The sandbox**

- One per lease, started from a prepared image, destroyed after the report
  is accepted. The image already holds the toolchain and a pinned version of
  Claude Code, because a job's network cannot reach an installer.
- The agent runs as a guest user that cannot become root. Lima's default
  guest user can, so it is not that user. The network rule is set by root
  before the agent starts, and the agent cannot change it. Without this the
  fence around the token is a suggestion.
- One credential, the model subscription token. No GitHub token, no server
  credential, no access to the host's files.
- Network: the model API's hosts, and the package registries the repository's
  config lists. Nothing else: not GitHub, not the server.
- It gets a copy of the tree with its own throwaway `.git`, so the model can
  use git inside. The host never reads that `.git`. The host keeps its own
  clone and moves only file contents between the two. This matters because git
  metadata written inside the sandbox, such as hooks and config, would
  otherwise run on the host under the host's token.

**A build job**

1. Clone the repository on the host. New PR: branch `factory/T<id>-<pr_gen>`
   from `main_sha`. Existing PR: check out `head_at_lease`. If `cause` is
   `conflict`, merge main in and leave the conflict markers in the tree.
2. Copy the tree into a new sandbox, leaving out the files named under
   "Keeping the repository's own configuration out" below.
3. Write `/job/ticket.md` and `/job/context.json`, and start the agent
   program with `prompts/build.md`. Enforce the wall-clock limit. Heartbeat throughout.
4. Copy the tree back, ignoring those same files. Search what changed for the
   subscription token: a match is `failed_step: "model"` and a fault. If
   nothing changed, report `pushed: null`.
5. If the change exceeds the diff limits, report `failed_step: "model"`.
6. Commit on the host with a fixed author and message: `T<id>: <title>`, and
   trailers naming the ticket, job and approval number.
7. Push with a compare-and-swap: the branch must still be at `head_at_lease`.
   A ticket with no PR yet has nothing to protect: the branch is the
   factory's own, so the push overwrites whatever an earlier lease left
   there. Without that, a lease that died between its push and its report
   would block every retry. Then open the PR if there is none. Looking for an
   existing PR on the branch first makes this safe to repeat.
8. Report `pushed: <sha>` and `pr_number`.

A failure in steps 1 to 2 is `clone`. In 3 to 5, `model`. In 6 to 8, `push`.

**A review job**

1. Clone on the host and check out `head_at_lease`. Compute the PR's own diff:
   the changes since the head's merge base with main.
2. Copy the tree, the diff and the ticket text into a new sandbox. The tree is
   read-only. There is no build transcript, no earlier review, and no GitHub
   access.
3. Write `/job/ticket.md` and `/job/diff.patch`, and start the agent program
   with `prompts/review.md` and the review model. It writes one file,
   `/job/review.json`.
4. Validate the file on the host: the schema, the verdict, and that every
   finding names a path and line the diff changed. An invalid file is
   `failed_step: "model"`.
5. Report `{sha: head_at_lease, verdict, findings}`.

**The agent program.** The model session is Claude Code in headless mode, one
fresh process per job, started inside the sandbox. This is what V1's runner
does, and V1's best idea here is kept: **the command is data.** `agent.build`
and `agent.review` in config (§3.13) are argument lists with four
placeholders, `{prompt}`, `{model}`, `{effort}` and `{max_turns}`, each
filling one whole argument. Any other brace is a config error. Changing how
the agent is started is a config change with a diff, and a test can swap in a
scripted program with the same interface.

Its environment inside the sandbox is exactly:

| Variable | Value |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | the subscription token, made once with `claude setup-token` |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `1`: no updates, no telemetry, so the network can be limited to the model API |
| `PATH`, `HOME`, `LANG`, `TERM` | plain values |

Nothing is inherited from the host. As in V1, setting `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL` for the agent is a start-up
error: each would take precedence over the subscription and bill somewhere
else without anyone noticing.

**Instructions and data are kept apart.** The `{prompt}` argument is the
prompt file, word for word. Everything that varies is a file under `/job/`
that the prompt points at: `ticket.md`, `context.json`, and for a review
`diff.patch`. A ticket's text, a reviewer's findings and a CI log are data
the model reads. They are never spliced into the instruction.

**Reading the outcome.** The runner looks at three mechanical things and
nothing else:

| The runner sees | It concludes |
|---|---|
| exit code 0, and the last line of output is a `result` message with `subtype: "success"` | the session finished. A build: look at the tree. A review: validate `review.json` |
| any other exit code or subtype, no `result` line, or the wall clock ran out | the session failed. Probe the model account (below) to tell whose fault it was |
| the `result` message's final text, and its token counts | the `note`, cut to 2,000 characters, and `usage` |

`usage` is what Claude Code reports about itself. With a subscription there is
nothing else to measure by, so it is a metric and never a limit.

**When the model account says no.** A subscription runs out of usage, gets
rate limited, and its token can expire. Claude Code reports those only as
text. V1 matched phrases in that text and parsed the reset time out of it.
V2 does not read the text. It asks the account:

1. After any failed session, the runner runs the `probe` command: one turn,
   "reply ok", on the same token, in the same sandbox before it is destroyed.
   Claude Code never runs on the host: the runner's macOS user is reused from
   V1 and its home may hold old Claude configuration.
2. The probe succeeds: the account works, so the session failed on its own
   merits. `failed_step: "model"`.
3. The probe fails: the account is the problem. `failed_step: "account"`,
   which is an environment failure, so the change is not charged. The runner
   becomes **limited**.
4. A limited runner takes no work. It tells the server so on every lease
   request, and repeats the probe every `probe_s` seconds, each time in a
   fresh sandbox. The first probe that succeeds ends the limit.

A limit costs one environment retry for the job that ran into it, and nothing
for the tickets that wait. A `model-account` fault alerts Leo once, with the
session's last message attached for him to read: it usually says when the
limit resets.

**Keeping the repository's own configuration out.** The repository under work
is untrusted: its files were written by earlier model sessions and by anyone
with push access. Headless Claude Code would otherwise run the hooks in a
project's `.claude/settings.json` and connect the servers in its `.mcp.json`.
Two locks stop that:

- The host leaves `.claude/settings.json`, `.claude/settings.local.json` and
  `.mcp.json` out of the copy it puts in the sandbox, and ignores them when
  copying back. A build therefore cannot change them. That is owner work.
- The command template loads user settings only and no project MCP servers.

A review goes further. Its copy of the tree also leaves out every
`CLAUDE.md` and the whole `.claude/` directory, so the change under review
cannot instruct its own reviewer. The reviewer still sees those files'
changes in `diff.patch`, as data.

A build does load the repository's `CLAUDE.md`. That is the project's own
guidance on how to work in it, and like the prompt it is judgment input: the
factory depends on nothing in it.

**What protects the subscription token, and what does not.** The token is a
year-long login to the whole subscription, and it sits in the environment of
a process that runs model-written code. A session that is tricked, by a
ticket, a file or a CI log, could read it. The design assumes that and
limits where it can go:

| Way out | Closed by |
|---|---|
| The network | the sandbox reaches only the model API and the listed package registries |
| A commit | before committing, the host searches the changed files for the token, raw and in common encodings. A match fails the job as `model` and raises a fault |
| The `note`, the findings, any text the runner reports | the same search, before anything is sent |
| The disk | the token is passed to the agent process only. The virtual machine is destroyed after the job |
| A later job | every job gets a new virtual machine |

What stays open: a package registry that accepts uploads is a network path
out, so keep that list short. And nothing stops a session from misusing the
subscription itself while it runs. If the token is ever suspected, revoke it
and make a new one. A token from an account used only by the factory limits
what a leak exposes.

An API key behind a proxy would keep every real credential out of the
sandbox. That is the trade Leo made in D11, for now.

**From V1, kept and changed.**

| V1's runner | V2 |
|---|---|
| Claude Code headless, started from an argument template in config | kept |
| A scripted stand-in agent for drills | kept, as the test double |
| An explicit tool list and a turn limit | kept |
| The agent holds a GitHub token and a board key, and pushes, opens PRs, merges and posts by itself | the agent holds neither. The runner does git. Nothing a model can reach talks to GitHub or the server |
| The agent reports its own result in a file: a PR URL, `MERGED <sha>`, `blocked: ...` | the runner reports what it observed. The agent's words are the `note` |
| Policy lives in a 69,500-character workflow file the session is told to read and obey | none. The prompt is 60 lines and carries no rule the system depends on |
| Isolation by a separate macOS user per account | one virtual machine per job |
| A subscription token in the agent's environment | kept, by Leo's ruling (D11), and fenced: no network but the model API, and a search for the token in everything that leaves |
| Usage limits detected by matching phrases in the agent's output, with the reset time parsed from it | a probe session. The runner asks the account instead of reading the message |
| Token counts read from the agent's own output | kept, as a metric only |

**Prompts.** `prompts/build.md` and `prompts/review.md`, at most 60 lines each
under the text budget. A prompt gives the model its task and judgment guidance.
It never contains a rule the system depends on. Its hash is in the job's
`inputs`, so every job records exactly which prompt it ran.

**What the review is, and is not.** The review can block: `changes` sends the
ticket back to `build` on the work budget. Its approval is required
(`ReviewedMerge`) and is never sufficient: CI on the exact tree, the up-to-date
check, the owner's approval on owner paths and the owner's ticket approval are
all required too. An over-strict reviewer costs reworks, which the budget
bounds and the metrics show. An over-lenient one is caught by CI or not at all,
which is why the merge gate is execution.

**Where the runner runs.** On Leo's Mac for now (§15, D1). The sandbox there
is one Lima virtual machine per job, as Leo confirmed on Dec 6, 2026: a job
that escapes a container on the Mac would reach the host's identities, and a
VM boundary is the stronger one. VM start time counts inside the job's
wall-clock limit, so its cost shows in the metrics. Measured on this Mac, an
Intel MacBook Pro: 53 seconds from a cached image.

The runner holds a `caffeinate` assertion for as long as it runs, as V1's
runner did, so the Mac stays awake until Leo stops the runner. It runs as the
macOS user `fafactoryctory`, reused from V1 by Leo's choice. V1's own runner
must not be loaded on the same Mac: after each job it kills every process of
its job user, which would include V2's runner and its virtual machines.

The consequence is stated, not hidden: the factory builds and reviews only
while the Mac is awake. That is the normal `runner:none-online` state (§3.6),
with the `no-runner` fault after 10 minutes. Everything on the server keeps
working without a runner: observation, the merge of a ticket that is already
through review, owner commands, alerts. The protocol does not change when an
always-on runner is added later. It is one more row in `runners`.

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
| A `CODEOWNERS` file on main | defines the owner's paths. In the factory's own repository it lists `spec/`, `core/`, `scripts/`, the config and the prompts | `ownerLane` |
| CI runs on pull requests and on pushes to main | every head and every main commit has a result to read | `Baseline` |

One more setting is on in the sandbox and was not planned for: **every review
conversation must be resolved before merging.** It is harmless as long as the
factory never opens a review thread, which is why findings are posted as one
ordinary comment (§4.3). Probe 14 checks both halves.

Where the repository belongs to an organization, one more rule exists: only
the reviewer App may merge into main. The sandbox is on Leo's personal
account (§15, D6), where GitHub does not offer it. So a person with write
access can merge around the factory. The factory detects that and reports it
as `merged-outside`. It cannot prevent it.

Protecting a branch of a private repository needs a paid GitHub plan. That is
`DESIGN.md`'s open decision 1, and it still decides whether this section
applies as written.

### 10.2 What the server reads and writes

<!-- delete-when: server/github/observe.ts -->

| Purpose | Call | As |
|---|---|---|
| PR state, head, base, merged | get a pull request | reviewer App |
| Behind main, changed files, patches | compare `main...head` | reviewer App |
| CI on a commit | list check runs and statuses for a ref | reviewer App |
| Owner approval | list reviews for a pull request | reviewer App |
| Owner paths | get `CODEOWNERS` from main, never from the PR | reviewer App |
| Approve at a SHA | create a review | reviewer App |
| Merge at a SHA | merge a pull request, naming `sha` | reviewer App |
| Bring main into a branch | merge a branch | builder App |
| Run CI again | rerun failed jobs of a workflow run | reviewer App |
| Status and findings | create a commit status, create a PR comment | reviewer App |
| Tokens for runners | create an installation token, limited to one repository and to the permissions the job kind needs | builder App |

**CI state for a head.** For each name in `required_checks`, take the latest
check run or status with that name on the head.

| If | State |
|---|---|
| any is missing or not completed | `pending` |
| otherwise, any concluded `failure` | `fail` |
| otherwise, any concluded `timed_out`, `cancelled`, `startup_failure`, `stale` or `action_required` | `error` |
| otherwise | `pass` |

`fail` means a run judged the code and said no. `error` means no judgment was
made. That distinction is mechanical, and it is what decides between the work
budget and the environment budget.

### 10.3 The diff fingerprint

<!-- delete-when: server/github/observe.ts -->

`diff_fp` identifies "the PR's own changes", independent of which main they sit
on. It decides whether an approval given at one commit still covers another.

It is the SHA-256 of, for each changed file in `compare main...head`, sorted by
name: the status, the name, the previous name, and the patch with the line
numbers removed from every hunk header. A binary file contributes its blob id.
Merging main into the branch changes the head SHA and the line numbers, and
leaves the fingerprint alone.

If GitHub truncates the comparison, the fingerprint is null. A null
fingerprint equals nothing, so it fails closed: the review is asked for again.
The build's diff limits keep ordinary PRs far below GitHub's truncation limits.

It is used in three places: an owner approval counts only if its commit has
the current fingerprint, a branch update keeps the review only if the
fingerprint is unchanged, and `rev_fp` records what a review approved.

### 10.4 Assumptions about GitHub, as tests

<!-- delete-when: scripts/github-probes/ -->

The design assumes specific GitHub behaviour. Each assumption is a probe: a
script that sets up the situation on a sandbox repository and asserts the
outcome. They run in milestone 3, and again whenever a setting changes.

| # | Assumption |
|---|---|
| 1 | A merge call naming a SHA that is not the head is refused |
| 2 | A merge of a head that is behind main is refused |
| 3 | A merge without the required approval is refused, also for the builder App |
| 4 | An App cannot approve a PR it authored, and an approval by another App counts as the required review |
| 5 | A new commit dismisses earlier approvals |
| 6 | Whether a clean merge of main into the branch dismisses a code owner's approval. The design works either way. The answer sets how often §6.5's second ask happens |
| 7 | "Merge a branch" returns the new commit at once, and reports a conflict as a distinct answer |
| 8 | A squash merge of an up-to-date head produces a tree identical to the head's |
| 9 | Rerunning failed jobs turns the check to pending and then to a final state, on the same SHA, under new check-run ids |
| 10 | The fingerprint is equal before and after a clean branch update, and differs after any content change |
| 11 | The CODEOWNERS matcher agrees with GitHub on a set of sample paths |
| 12 | An installation token can be limited to one repository and to read-only |
| 13 | A timed-out or cancelled workflow reports a conclusion other than `failure` |
| 14 | With "conversations must be resolved" on, an ordinary PR comment does not block a merge, and an unresolved review thread does |

A probe that fails is a design bug found before it is a production incident.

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
| CI hangs or is cancelled | `error` conclusion, or the CI timeout | `CiEnv` | `max_env` |
| Head moves under a job, a review, or the queue | observation | `OtherPush`, then `Unqueue` | |
| Main moves under the slot holder | observation, or the merge refused | `UpdateBranch`, or `MergeRefused` | one re-test per turn, plus one per outside merge |
| Merge refused for an unmodelled reason | the answer plus a fresh reading | `MergeError` | `max_env` |
| Branch update fails | the answer | `UpdateError` | `max_env` |
| Merge conflict with main | the answer | `UpdateBranch` conflict: rework | `max_work` |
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
(§3.4) and with Queue (§5.4) is stated as a mapping and tested in simulation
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

The concrete layer, which turns events into actions (§4.2, §5.3), is small and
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
rebuild the same tables.

Thousands of seeds run in CI. A failing seed is a reproducible bug.

### 13.4 Invariants at runtime

Checked inside the transaction, after `step`, on every row it changed. A
failure rolls back, records `InvariantViolated`, and halts the factory.

| Invariant | Check |
|---|---|
| `OneJob` | the ticket has a live job exactly in `build` or `review`, of the matching kind |
| `WorkNeedsApproval` | a ticket in a busy phase or `owner` has a current approval |
| `SlotShape` | the slot is held exactly as the spec allows, and by at most one ticket |
| `MergeRecorded` | `merged` exactly when `merge_rec` is set |
| `MainGreen`, `ReviewedMerge`, `OwnerMerge`, `ApprovedMerge` | at `MergeOk`, all four fields of `merge_rec` are true |
| `NoHaltBreach` | no `MergePr` effect is written while halted |
| `LeaseShape` | a job is leased exactly when it has a token and a runner |
| `OneLiveHolder` | a job's live lease has one holder: one `runner_id` per leased job, and at most one leased job per runner |
| `MergedStays` | a merged ticket's phase does not change |

### 13.5 Two more checks

- **GitHub probes** (§10.4): the assumptions about GitHub, run against a real
  repository. They run from a GitHub Actions workflow started by hand, with
  a second private key per App kept as secrets of an Actions environment
  that needs Leo's approval for every run. The keys the server uses are
  write-only in Cloudflare's secret store and cannot be read by a script.
- **`scripts/doc-check.py`**: this document's action tables against the specs,
  on every push.

---

## 14. Build plan

Each milestone ends with a mechanical test. When it lands, the sections it
implements are deleted from this document.

| | Builds | Done when | Deletes |
|---|---|---|---|
| **M0** | The specs and this design. This pull request | TLC passes all ten configurations. Leo has ruled on §15 | |
| **M1** | `core/`: the abstract reducers for Ticket, Lease and Queue, `waitingOn`, and the conformance test | conformance passes for all three specs in CI | §5.1, §5.2, §5.4 |
| **M2** | `server/`: the schema, `step`'s wrapper, events, effects, timers, faults, the owner and runner interfaces, against a fake GitHub. The simulation harness | 10,000 seeds pass, with restarts. Replay rebuilds every run | §3 field tables, §4, §7.1, §7.2, §8 |
| **M3** | The GitHub adapter: observation, the fingerprint, the CODEOWNERS matcher, the five write calls, the webhook. The probes | all probes pass on a sandbox repository | §5.3, §7.3, §10 |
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
| `server/effects.ts` | the effect executor | §4.3 |
| `server/do.ts` | the Durable Object: event intake, the alarm, faults | §4.4 |
| `server/owner.ts`, `server/runner-api.ts` | the two HTTP interfaces | §7.1, §7.2 |
| `server/github/` | the adapter: `observe.ts`, `calls.ts`, `webhook.ts` | §7.3, §10.2, §10.3 |
| `server/sim/` | the simulation harness, fake GitHub and fake runners | §13.3 |
| `runner/` | the runner daemon, `job.ts`, and the Lima sandbox | §9 |
| `prompts/` | `build.md` and `review.md` | |
| `scripts/github-probes/` | the 14 probes | §10.4 |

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
| D5 | Dismiss approvals on new commits | **Ruled** | On, and applied to the sandbox. The cost is §6.5's second ask of the owner, if probe 6 shows a branch update dismisses code-owner approvals |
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
