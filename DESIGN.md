# agent-board-2: design

A software factory that turns an approved ticket into a merged pull request.
Version 0 is the core loop only. Each later feature arrives as a spec change first.
Background: the v1 analysis and factory studies in `research/`.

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
approve -> build -> ci -> review -> merge -> merged
             ^       |       |        |
             +-------+-------+--------+   rework, within budget
```

| Phase | Waiting for | Next |
|---|---|---|
| idle, hold, parked | a human | Approve starts a build |
| build | the build job | push, or no change on an open PR: ci. Fail: rework |
| ci | CI on the head | fail: rework. pass: review, or merge if reviewed |
| review | the review job | approve: merge. changes: rework |
| merge | the factory | update the branch, wait for the owner, or merge |
| owner | the code owner | approval on GitHub: merge |
| merging | GitHub | merged, or refused: merge |

- **Budgets.** Each approval allows `MaxWork` reworks and `MaxEnv` environment
  retries. When one runs out the ticket parks. A new approval resets both.
- **Humans** approve, edit the spec, or stop. Edit and stop cancel the job in
  flight and hold the ticket. While a merge call is out they are queued.
  A new approval needs a new review.
- **Everyone else is adversarial.** Others push to the PR, advance main, or
  close the PR. CI is flaky and jobs fail. A job's verdict counts only for the
  head it started on (`jobFresh`). A closed PR parks the ticket.
- **What is pinned.** A review approves the PR's own diff, and CI tests the
  exact tree. Updating the branch from main keeps the diff, so the review
  stands. CI runs again, and GitHub may dismiss the owner's approval.

## What TLC proves

The checks are exhaustive within small bounds. Ticket: 2 approvals, 2 reworks,
1 retry, and one each of edit, stop, other push, main advancing and PR closing.
Lease: 2 jobs, 2 runners, 2 leases per job. CI prints the state counts.

| Property | Meaning |
|---|---|
| MainGreen | the merged tree passed CI and was up to date with main |
| ReviewedMerge | our review approved this diff, under the current approval |
| OwnerMerge | a diff on the owner's paths merged only with the owner's approval |
| ApprovedMerge, WorkNeedsApproval | nothing runs or merges without a current approval |
| OneJob, MergeRecorded | one job per ticket, matching its phase |
| Settles | every run ends merged, or waiting on a human: no livelock, no deadlock |
| MergedStays | merged is final |
| OneLiveHolder, LeaseShape (Lease) | at most one runner holds a job's live lease |
| NoStaleAccept (Lease) | a report from an expired lease is never accepted |
| AllSettle (Lease) | every job ends succeeded or parked, despite crashes and zombies |

**Negative controls.** These configs remove one safeguard each, and CI requires
TLC to find the violation. If one stops failing, its safeguard has become vacuous.

| Config | Safeguard removed | Must violate |
|---|---|---|
| Ticket.nostrict | GitHub requires PR branches to be up to date | MainGreen |
| Ticket.nopin | the merge call names the head SHA | ReviewedMerge |
| Ticket.reach | none: shows an owner-lane merge is reachable | NeverOwnerMerge |
| Lease.nofence | fencing tokens on job reports | NoStaleAccept |

## Components

| Part | What it is |
|---|---|
| `spec/` | TLA+ specs and TLC configs: the source of truth |
| `core/` | pure TypeScript reducers, one function per spec action, no I/O |
| `server/` | a Cloudflare Worker and one Durable Object: the single writer for tickets, jobs and leases. Effects leave through an outbox |
| `runner/` | starts one container per job, does git and GitHub itself, reports facts |
| `prompts/` | the build and review prompts, 60 lines each at most |

The job container holds no secrets. A proxy adds the model key, and the runner,
outside the container, holds the GitHub tokens. There are two GitHub Apps: the
builder pushes branches and opens PRs, and the reviewer reviews and merges.
Neither can push to main.

**Job contract.** The runner, not the model, writes the result:

- build: `{pushed: sha|null, failed_step: "clone"|"model"|"push"|null}`
- review: `{sha, verdict: "approve"|"changes", findings: [{path, line, text}]}`

The failure class comes from the mechanical step that failed, never from prose.

## Spec to code

1. `core/` exports one function per action, with the same name, guard and effect.
2. Conformance: TLC writes the full state graph (`-dump dot,actionlabels`). For
   every state, the successors `core/` computes must equal TLC's. A missing or
   extra transition fails CI.
3. At runtime the server checks the spec's invariants after every transition.
   A violation stops the ticket.

## Not in version 0

Dependencies between tickets, epics, a design stage, several repositories,
priorities, money budgets, dashboards and chat. Each one returns as a spec first.

## Build order

0. The specs and CI (this commit).
1. `core/` reducers and the conformance test.
2. `server/` and `runner/`, end to end on a sandbox repository.
3. Pointed at finance-harness, measuring cycle time, rework rate and cost per merge.
4. Next specs: `Factory.tla` (tickets sharing main), the design stage, and replay.

## Decisions for Leo

1. **GitHub plan.** Protecting a branch of a private repository needs GitHub
   Pro or a Team organization. Without it, the factory must be the only merger
   into main, which is a different spec.
2. **Two GitHub Apps**, builder and reviewer, installed on the repositories.
3. **A model API key with a monthly spend cap**, held by the proxy only.
4. **Hosting:** Cloudflare Workers and Durable Objects, as in version 1.
