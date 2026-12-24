# agent-board-2: design

A software factory that turns an approved ticket into a merged pull request.
Version 0 is the core loop only. Each later feature arrives as a spec change first.
Background: `research/`. Fields and interfaces: `core/types.ts`, `server/schema.sql`.

## Rules

1. **Code does the mechanics; the model does judgment.** The model writes code
   and reviews diffs. Git, GitHub, CI, leases, retries and merges are code.
2. **The spec comes first.** Every ticket, lease and queue transition is a TLA+ action in `spec/`,
   checked by TLC in CI. Code mirrors the spec action for action, and a test
   proves it (see "Spec to code").
3. **CI on a clean machine is the only evidence.** No agent's report counts.
4. **Use GitHub for what GitHub does:** required checks, branch protection,
   CODEOWNERS, app identities, and merges pinned to the head SHA.

## The core loop (`spec/Ticket.tla`)

```
approve -> build -> ci -> review -> queued -> merge -> merged
             ^       |       |                  |
             +-------+-------+------------------+   rework, within budget
```

| Phase | Waiting for | Usual next |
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
  that never judged the code costs an environment retry (behind main, spent on an update).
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

`scripts/tlc.sh` runs TLC on every `spec/*.cfg`, within the small bounds that file sets, and requires
the result its first line states. Each spec defines its properties at its end. A negative control that
stops failing means a safeguard has become vacuous.

## Components

| Part | What it is |
|---|---|
| `spec/` | TLA+ specs and TLC configs: the source of truth |
| `core/` | pure TypeScript reducers, one function per spec action, no I/O |
| `server/` | a Cloudflare Worker and one Durable Object: the single writer for tickets, jobs and leases. Effects leave through an outbox |
| `runner/` | starts one virtual machine per job (for a Devin build, one Devin session), does git and GitHub itself, reports facts |

The job's virtual machine holds one secret, the model subscription token. Its firewall lets out only
DNS, and HTTPS to the addresses of the hosts in `runner/lima/allowed-hosts.txt`. The runner,
outside it, holds the GitHub tokens and refuses to push or report anything containing the model
token. There are two GitHub Apps: the builder pushes branches and opens PRs, and the reviewer
reviews and merges. Neither can push to main.

**Job contract.** The runner, not the model, writes the result (`BuildResult`, `ReviewResult` in
`core/types.ts`). The failure class comes from the mechanical step that failed, never from prose.

## Spec to code

1. `core/` exports one function per action, with the same name, guard and effect.
2. Conformance: TLC writes the full state graph (`-dump dot,actionlabels`). For
   every state, the successors `core/` computes must equal TLC's. A missing or
   extra transition fails CI.
3. At runtime the server checks `INVARIANTS` in `server/store.ts` after every transition.
   A violation rejects the transition and halts the factory.

## Not in version 0

Dependencies between tickets, epics, a design stage, several repositories,
priorities, money budgets and chat. Each one returns as a spec first.
