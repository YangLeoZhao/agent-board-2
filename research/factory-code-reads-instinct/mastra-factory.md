# Mastra Factory (mastra-ai/mastra, `mastracode/factory`)

Source read: sparse clone (only `mastracode/factory`) of `main`, Dec 5 2026. TypeScript. Repo license metadata showed "Other"; check the repo LICENSE and any enterprise folders before reuse. Read: package README, source tree and sizes, the head of `rules/dispatcher.ts`, `boards/phase-runner.ts`, `boards/transition-policy.ts`, `session/self-review-gate.ts`. Not read: the `sdk`, `factory-ui`, `web` packages, the board engine, storage implementations.

## What it is
A reusable backend (`@mastra/factory`) for a board-driven software factory: work items from GitHub, GitLab, Linear, Jira, Slack and alerts land as cards on boards; phases run agent sessions; PRs are reviewed and moved on. About 43k of roughly 110k source lines (my count) are provider integrations.

## Architecture
- **Cards on boards with phases.** A work item (provider-independent identity) has sources (provider identity and URL) and exactly one board item (stage, session, revision, process metadata). Trust flags (`authorTrusted`, `factoryAuthored`) live on the board item, not the source.
- **Phases have kinds.** A `working` phase has a runner: a skill, a context, instructions, a goal and optionally another agent. Entering the phase starts the run; re-entering supersedes the run in flight. `nextPhases` and `exitTool` per phase replace the older transition-policy hooks (marked deprecated).
- **Rules and dispatcher.** Provider events become typed rule contexts; handlers return decisions (transition, invoke skill, notify, send message, upsert linked work item, reject). The dispatcher claims queued decisions with leases and renews them while in flight, does not poll (sleeps until the next claimable row), repairs leases left by a crashed replica, retries, and has a registry heartbeat to fail runs whose session vanished. There are tests for two-worker races and signal races.
- **Skills as the factory's process.** `factory-skills/`: triage, plan, build, review, rereview, self-review, alert-triage, gitlab review. Phase runners invoke them.
- **Self-review gate.** A change request must open at the head SHA that self-review approved; if the board has a self-review phase, opening is blocked until then. Closest to V1's "merge pinned to reviewed SHA".
- **Trust handling for input.** Titles from untrusted authors are quoted as data and tagged "do not interpret as instructions". Untrusted pull requests tracked separately.
- **Optimistic concurrency.** Cards carry a `revision`; a stale stage move is rejected; `changedAt` and `since` cursors plus a `boardCheck` hash let readers reconcile incrementally.
- **Storage.** Many storage domains (boards, work-items, intake, open-runs, queue-health, audit, credentials, sandbox-envs).
- **Sandboxes.** Per-session sandboxes with environment cache, local and callback variants, session retirement.
- **Migration discipline.** A dry-run mode for the work-item split, copy-open-first then background, tombstones, one-line summaries with counts. Documented rollback caveat.

## Design decisions worth noting
1. Board plus phases as the programming model; process is data (`defineBoard`).
2. Decisions as a queue with leases; the dispatcher is crash-safe by design.
3. Trust stamps on input, with prompt-injection quoting.
4. Revision-checked moves.
5. Self-review gate tied to head SHA.
6. Honest limits: Mastra's docs say the factory does not reassess the task after merge.

## Against the V2 criteria
- Resilient: strong (leases, heartbeats, race tests).
- Self-operating: strong in intent; Mastra claims it writes 25-35% of its own PRs (vendor claim, unverified here).
- Predictable: medium. Rules and decisions are typed, but LLM phases decide a lot.
- Simple: weak. A very wide API surface (many query params, many integrations).
- Clean: good typing and tests; the README reads like accumulated feature notes.

## Caveat
It is a product backend that expects the Mastra framework host (`prepare()`/`finalize()` around `new Mastra`). Extraction for another stack would be hard.

---

# Deeper read (second pass)

Additionally read: `rules/dispatcher.ts` lines 1-330 and 860-1200 (constants, helpers, the claim loop), `storage/domains/work-items/base.ts` (`#claimLeases`, deferred-decision lifecycle methods), `rules/transition-service.ts` (options and request shape), `board-engine/board-workflow.ts` (run-state schema), file sizes. Not read: the rest of the 3,893-line dispatcher, the 12.6k-line dispatcher test file, integrations, routes (18.6k lines), UI. About 20 percent of the control-plane code by line count, and none of the integrations.

## The dispatcher in detail
- **Everything the factory does to the outside world is a persisted decision row** (`factory_deferred_decisions`, `factory_pending_starts`) with status `pending | retry | leased | proposed | superseded | succeeded | failed`, `attempts`, `available_at`, `lease_owner`, `lease_expires_at`.
- **Claiming** is optimistic: read a bounded window of claimable or lease-expired rows oldest first, then `updateAtomic` each row re-checking claimability inside the atomic update so two replicas cannot both win. Terminal rows are never scanned. A filtered claim widens its window x4 so rows behind a large rejected backlog stay reachable.
- **Leases** are 30 s and renewed while a dispatch is in flight; a crashed replica's rows become claimable when the lease expires.
- **Capacity pools.** Run-bearing decisions: 10 in flight. Interactive wakes (a trusted human replied on the card's PR): own reserve of 2, may borrow free run slots. Bookkeeping (board moves): own pool of 4, never waits behind agent runs. New session starts are claimed before deferred continuations. This is explicit starvation control.
- **No polling when idle.** Wakes come from pubsub (`onClaimableWork`) and from `nextClaimableAt()`; the safety recheck is 60 minutes (set above Neon's 5-minute autosuspend so the database can sleep).
- **Postpone vs fail.** `postponeDeferredDecision` returns a claim without spending an attempt (a route move waiting on the card's run, 10 s). `supersedeLeasedDecision` settles a decision whose card moved on (not a failure). `proposeDeferredDecision` parks an effect for human approval; the dispatcher never claims `proposed` rows. Approval arms the item's autonomy in the same transaction "so a crash cannot release the run while leaving its follow-up work parked".
- **Retries.** Max 5 attempts, backoff to 60 s, `run_incomplete` gets 2. Failure codes carry `canRetry` and `autoRetry`; auth and provider-limit failures are parked for a person instead of replayed, because replaying "re-sends the same request and burns an attempt". Failure metadata stores codes, "never error text".
- **Run supervision.** A registry heartbeat every 10 min fails a run the registry no longer shows (retry). A run still shown after 6 h is a hang and fails terminally. An interrupted run is resumed with a canned message: check what was already done (files, commits, pushes) before repeating a step. Plan approvals capped at 3 so an agent looping on `submit_plan` "reaches a person instead of a bill".
- **Burst folding.** Updates to one card within 5 s fold into one event.

## Transition service and card state
- **Every stage move goes through one transition service** with `expectedRevision` (optimistic concurrency), an actor (human, agent, github, gitlab, rule, system), a cause, and a causal chain (max depth 8, so rules cannot trigger rules forever). Rules run with a 5 s timeout. Every commit, accepted or rejected, is audited (`stage_moved`, `transition_rejected`). A repeated request with the same transition id returns the first result (idempotent).
- **Busy cards refuse human moves** into phases that start runs while a run is queued or in flight.
- **Terminal cleanup is bounded**: after commit, sandbox release waits at most 30 s and failures are swallowed so cleanup never rolls back a committed transition.
- **A per-card board run** (`factory-board:<workItemId>`, a Mastra workflow) records state, phase, probes, attempts, deadline, and remembers the last 8 applied moves, run ends and failures so that being told twice counts once. Era field marks records written by an older engine.

## Testing signal
`dispatcher.test.ts` is 12,591 lines for a 3,893-line dispatcher; there are dedicated two-worker and signal-race scenario tests (one named for an issue number). That ratio, not the line count of the code, is the evidence of how they got the concurrency right.

## What this tells V2
- This is the closest thing I read to a battle-tested lease queue: capacity pools, postpone vs fail vs supersede vs propose, idempotent moves, causal depth limits. It is also visibly the product of many production incidents; each constant has a story.
- It is not simple. The dispatcher is a 3.9k-line class with dozens of injected callbacks.
- It tells you what V2's core loop must handle: lease expiry, idempotent completion, duplicate run-end reports, hung runs, human wake priority, approval parking.
