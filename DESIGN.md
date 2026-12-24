# agent-board-2: design

A software factory that turns an approved ticket into a merged pull request.
Version 0 is the core loop only. Each later feature arrives as a spec change first.
Background: the v1 analysis and factory studies in `research/`. Every primitive,
field and interface is detailed in `research/v2-tech-design.md`.

## Rules

1. **Code does the mechanics; the model does judgment.** The model writes code
   and reviews diffs. Git, GitHub, CI, leases, retries and merges are code.
2. **The spec comes first.** Every state transition is a TLA+ action in `spec/`,
   checked by TLC in CI. Code mirrors the spec action for action, and a test
   proves it (see "Spec to code").
3. **CI on a clean machine is the only evidence.** No agent's report counts.
4. **Use GitHub for what GitHub does:** required checks, branch protection,
   CODEOWNERS, app identities, and merges pinned to the head SHA.
5. **Prose is budgeted.** `scripts/text-budget.sh` fails CI past its limits.

## The core loop (`spec/Ticket.tla`)

```
approve -> build -> ci -> review -> queued -> merge -> merged
             ^       |       |                  |
             +-------+-------+------------------+   rework, within budget
```

| Phase | Waiting for | Next |
|---|---|---|
| idle, hold, parked | a human | Approve starts a build |
| build | the build job | push, or no change on an open PR: ci. Fail: rework |
| ci | CI on the head | pass: review, or on towards the merge if reviewed |
| review | the review job | approve: queued. changes: rework |
| owner | the code owner | approval on GitHub: queued |
| queued | the merge slot | first in line when the slot is free: merge |
| merge | the factory | update the branch and test it, or call the merge |
| merging | GitHub | merged, or refused: merge |

- **Budgets.** Each approval allows `MaxWork` reworks and `MaxEnv` environment
  retries. When one runs out the ticket parks. A new approval resets both.
- **CI failures are classified by mechanism.** The first failure on a head is
  run again for free. A second failure is the change's fault only if main is
  green; if main is red the result is dropped and the factory halts. A run
  that never judged the code costs an environment retry (behind main: an update).
- **The merge slot** (`spec/Queue.tla`). One ticket at a time is at the front.
  Only it updates a reviewed branch from main and calls the merge, so a waiting
  ticket spends no CI however often main moves (one still in ci may update, see above).
- **Humans** approve, edit the spec, stop a ticket, or halt and resume the
  factory. Edit and stop cancel the job in flight and hold the ticket. While
  a merge call is out they wait for its answer. A new approval needs a new review.
  Halted, work in flight may finish, but the factory starts no merge call,
  branch update or CI rerun.
- **Everyone else is adversarial.** Others push to the PR, advance main, or
  close the PR. CI is flaky and jobs fail. A job's verdict counts only for the
  head it started on (`jobFresh`). A closed PR parks the ticket.
- **What is pinned.** A review approves the PR's own diff, and CI tests the
  exact tree. Updating the branch from main keeps the diff, so the review
  stands, and so does an owner's approval GitHub keeps: it is bound to the
  review and the diff it was accepted for, not to a commit (#180). CI runs again.

## What TLC proves

The checks are exhaustive within small bounds. Ticket: 2 approvals, 2 reworks,
1 retry, and one each of every outside action. Lease: 2 jobs, 2 runners,
2 leases per job. Queue: 3 tickets, 1 rework each. Door: 4 tickets, 3 proposals, 3 checkers. CI prints the state counts.

| Property | Meaning |
|---|---|
| MainGreen (Ticket, Queue) | the merged tree passed CI on the main it met |
| ReviewedMerge | our review approved this diff, under the current approval |
| OwnerMerge | a diff on the owner's paths merged only with the owner's approval |
| ApprovedMerge, WorkNeedsApproval | nothing runs or merges without a current approval |
| OneJob, MergeRecorded | one job per ticket, matching its phase |
| SlotShape (Ticket, Queue) | one ticket holds the slot, only while at the front |
| NoHaltBreach | no merge call or branch update starts while the factory is halted |
| SlotFromGrant | only `SlotGrant` can give a ticket the merge slot |
| Settles | every run ends at rest or halted: no livelock, no deadlock |
| MergedStays | merged is final |
| CiLinear (Queue) | one re-test per turn at the front, plus one per outside merge |
| FrontTested (Queue) | a ticket at the front has passed CI on its current head |
| NoStarve, AllSettle (Queue) | every waiting ticket gets the slot or leaves; all settle |
| OneLiveHolder, LeaseShape (Lease) | at most one runner holds a job's live lease |
| NoStaleAccept (Lease) | a report from an expired lease is never accepted |
| AllSettle (Lease) | every job ends succeeded or parked, despite crashes and zombies, if a runner may take it (#337) |
| all of Door | the doctor's door (#406; no code calls it yet): a fix starts only after two passes from our own runners, none the proposer's, no veto, and the window; one fix per park, one machine retry per approval, and nothing past a shut door |

**Negative controls.** These configs remove one safeguard each, and CI requires
TLC to find the violation. If one stops failing, its safeguard has become vacuous.

| Config | Safeguard removed | Must violate |
|---|---|---|
| Ticket.nostrict, Queue.nostrict | GitHub requires PR branches to be up to date | MainGreen |
| Ticket.nopin | the merge call names the head SHA | ReviewedMerge |
| Ticket.nohalt | the halt guard on merge calls and branch updates | NoHaltBreach |
| Ticket.reach | none: shows an owner-lane merge is reachable | NeverOwnerMerge |
| Queue.noslot | the merge slot | CiLinear |
| Lease.nofence | fencing tokens on job reports | NoStaleAccept |
| Door.no*, .fewpasses, .outsidepass, .selfcheck, .repropose, .weak | one rule of the door each, named in `spec/Door.tla` | the property on the config's first line |

## Components

| Part | What it is |
|---|---|
| `spec/` | TLA+ specs and TLC configs: the source of truth |
| `core/` | pure TypeScript reducers, one function per spec action, no I/O |
| `server/` | a Cloudflare Worker and one Durable Object: the single writer for tickets, jobs and leases. Effects leave through an outbox |
| `runner/` | starts one virtual machine per job, does git and GitHub itself, reports facts |
| `prompts/` | the build and review prompts, 60 lines each at most |

The job's virtual machine holds one secret, the model subscription token, and
reaches only the model API. The runner, outside it, holds the GitHub tokens and
refuses to push or report anything containing the model token. There are two GitHub Apps: the
builder pushes branches and opens PRs, and the reviewer reviews and merges.
Neither can push to main.

**Job contract.** The runner, not the model, writes the result:

- build: `{pushed: sha|null, pr_number: n|null,
  failed_step: "clone"|"model"|"account"|"push"|"workflow"|null, note, usage, leak: boolean}`
- review: `{sha, verdict: "approve"|"changes"|null, findings: [{path, line, text}],
  failed_step: "clone"|"model"|"account"|null, note, usage, leak: boolean}`

The failure class comes from the mechanical step that failed, never from prose. `note` is
the session's last message, shown to the owner, never parsed; `usage`, token counts, limits
nothing. `leak`, with `model`: the runner found the model token, and the server raises `token-leak`.

## Spec to code

1. `core/` exports one function per action, with the same name, guard and effect.
2. Conformance: TLC writes the full state graph (`-dump dot,actionlabels`). For
   every state, the successors `core/` computes must equal TLC's. A missing or
   extra transition fails CI.
3. At runtime the server checks the spec's invariants after every transition.
   A violation rejects the transition and halts the factory.

## Not in version 0

Dependencies between tickets, epics, a design stage, several repositories,
priorities, money budgets, dashboards and chat. Each one returns as a spec first.

## Build order

0. The specs and CI (this commit).
1. `core/` reducers and the conformance test.
2. `server/` and `runner/`, end to end on a sandbox repository.
3. Pointed at finance-harness, measuring cycle time, rework rate and cost per merge.
4. Next specs: dependencies between tickets, the design stage, and replay.

## Decisions, as Leo ruled them

1. **GitHub plan.** Leo's personal account on a paid plan. Every branch rule
   applies except "only the factory may merge", which GitHub offers to
   organizations only: a merge around the factory is detected and reported.
2. **Two GitHub Apps**, builder and reviewer, installed on the sandbox.
3. **Model sessions run on a Claude subscription token** for now (Leo, Dec 6,
   2026). An API key behind a proxy would keep every secret out of the job.
4. **Hosting:** Cloudflare Workers and Durable Objects, as in version 1.
5. **Alerts** are a GitHub issue that mentions the owner, for now.
