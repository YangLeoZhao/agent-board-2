# V2 build issues

**Status: filed on GitHub, Dec 6, 2026.** Twenty issues that build the design in `research/v2-tech-design.md` ("the design" below). Each says why it exists, what to build, how to build it, and how anyone can tell it is done. This file is the source: when an issue's text changes, it changes here first and the GitHub issue is updated to match.

The text below uses build numbers, 01 to 20. GitHub numbered the issues differently:

| Build | GitHub | Build | GitHub | Build | GitHub | Build | GitHub |
|---|---|---|---|---|---|---|---|
| 01 | #6 | 06 | #14 | 11 | #18 | 16 | #8 |
| 02 | #10 | 07 | #15 | 12 | #19 | 17 | #23 |
| 03 | #11 | 08 | #16 | 13 | #20 | 18 | #24 |
| 04 | #12 | 09 | #17 | 14 | #21 | 19 | #25 |
| 05 | #13 | 10 | #7 | 15 | #22 | 20 | #26 |

## How the work is split

Two tracks that touch different files. One builder can take them in order, or two can work at once.

| Track | Issues | In one line |
|---|---|---|
| Start | 01 | the toolchain and the shared types. Blocks everything, so it lands first |
| **A: core and server** | 02 to 09 | reducers proven against the specs, then the server, proven in simulation |
| **B: GitHub and runner** | 10 to 16 | probes against real GitHub, the adapter, the runner, the sandbox, the model account, the prompts |
| Together | 17 to 20 | end to end on a real repository, alerts, the status page, the cutover |

```
01 ─┬─ 02 ─┬─ 03 ─┬─ 05 ── 06 ── 07 ─┬─ 08 ── 09 ─┐
    │      └─ 04 ─┘                               ├─ 17 ── 20
    ├─ 11 ── 12 ─────────────────────┼────────────┤
    ├─ 13 ─┬─ 14 ────────────────────┼────────────┤
    │      └─ 15 (also needs 08) ────┼────────────┤
    │                                ├─ 18        │
    10, 16 (no code dependencies)    └─ 19 (after 08)
```

Track A is one chain, because each step is proven on top of the last. Track B is mostly independent pieces. Issue 04 is small and off Track A's critical path.

**Where to start.** 01, then 02. Both need nothing from Leo.

## What only Leo can do

`research/v2-setup-walkthrough.md` is the step-by-step script, written for Muse to walk Leo through. `research/setup-record.md` holds what has been done.

| Needed | Blocks | State on Dec 6, 2026 |
|---|---|---|
| The sandbox repository, the two Apps, the branch rules | 10, 12, 17 | done: `YangLeoZhao/factory-sandbox`, on a personal paid account |
| App keys that a probe can read | 10 | done: walkthrough follow-up F3. A second key per App in the `probes` environment, released only to runs from main |
| The reviewer App's Actions and Issues permissions | 10, 12, 18 | done: walkthrough follow-up F2 |
| Lima on the Mac, the runner's macOS user, the subscription token | 13, 14, 15, 17 | done |
| V1's runner not loaded on the same Mac | 13 | done: walkthrough follow-up F4, unloaded until the Mac reboots |
| The Cloudflare account | 17 | done |
| The alert channel | 18 | ruled: a GitHub issue |
| The cost ceiling per merge | 20 | ruled: $20, against the estimate |
| Cloudflare Access for the owner's browser | 17, 19 | not done: walkthrough step 3.5, needed when 17 deploys |

## Rules for every issue

1. **Read first**: `CLAUDE.md`, `DESIGN.md`, the spec for your area, and the design sections the issue names.
2. **The spec is right.** If the code cannot be made to match a spec, stop and open a question. Never edit `spec/`, a `.cfg`, an `expect:` line, a `CHECK` constraint or a test's expected value to get green. A spec change is its own pull request, and only Leo merges it.
3. **One issue, one pull request**, from a branch named `build/<nn>-<slug>`, unless the issue says it may land in two. The description says what was built, the commands that prove it with their output, and what is not done.
4. **Delete what you replace.** A design section with a `delete-when` marker naming a file is deleted in the pull request that adds that file. CI enforces it.
5. **"Not in this issue" is binding.** So is design §16. Build nothing ahead.
6. **No runtime dependency without a one-line reason** in the description. `core/` has none at all.
7. **No new prose.** The text budget stays green. Explanation goes in a code comment, and only where the code cannot say it.
8. **Evidence, not reports.** "Done when" is checked by CI or by a command whose output is pasted. A claim without output does not count.
9. **Someone other than the author reviews**, and runs the acceptance commands instead of reading the diff. Leo merges anything that touches `spec/`, `scripts/`, `DESIGN.md`, `CLAUDE.md`, `prompts/` or the config.
10. **A wrong design is a finding.** If the design contradicts a spec, fix the design in the same pull request and say so. If the design is wrong about the world, open a question.

---

## 01 · Toolchain and shared types

**Track** Start · **Depends on** nothing · **Milestone** M1

**Why.** Two agents are about to build halves of one system. If each invents its own shape for a ticket row, an event or a runner message, the halves will not fit, and the misfit will surface late. The design already fixes every shape. This issue turns them into one set of TypeScript types that both tracks import, before either writes behaviour.

**What.**
- `package.json` (private, ES modules), `tsconfig.json` with `strict`, and vitest. `npm test` runs the type check and the tests.
- A CI job `test`: Node 22, `npm ci`, `npx tsc --noEmit`, `npx vitest run`.
- `core/types.ts`: the row types `FactoryRow`, `TicketRow`, `JobRow`, `RunnerRow`, `EventRow`, `EffectRow`, `FaultRow`. Every enum as a `const` array with a derived union type. The event kinds as one discriminated union with each kind's payload (design §4.2). The effect kinds the same way (§4.3). `Observation` (§3.8). `BuildResult` and `ReviewResult` (§3.7). The runner messages `LeaseGrant`, `HeartbeatReply`, `ReportReply` (§7.2). `Config` (§3.13).
- `core/ports.ts`: the interfaces the server calls and the tests fake. `GitHubPort` with `observePr`, `observeMain`, `mergePr`, `updateBranch`, `rerunCi`, `postStatus`, `mintToken`. `AlertPort` with `notify`. `Clock` with `now`.
- `core/config.ts`: `parseConfig(json)`, which validates and returns a `Config` or the list of errors, and `factory.config.json` with the values of design §3.13.

**How.** Transcribe, do not design. Field names, types and enum values come from design §3 and from the SQL in §8, character for character. Where the design gives a field as nullable, the type is `T | null`, never optional. No function in `types.ts` or `ports.ts`. If a shape in the design is ambiguous, ask: the answer becomes a fix to the design.

**Done when.**
- CI is green with the new job.
- A test reads the SQL block in design §8, extracts every `CHECK (x IN (...))` list, and asserts it equals the matching enum array. Enums cannot drift from the schema.
- A test asserts `parseConfig` accepts `factory.config.json` and rejects a file with a missing key, a negative budget, a model that has no entry in the price table, and an agent command with a placeholder other than `{prompt}`, `{model}`, `{effort}` and `{max_turns}`.

**Not in this issue.** Any behaviour. Reducers, `step`, storage, HTTP.

**Read first.** Design §2, §3, §4.2, §4.3, §7.2, §8.

---

## 02 · The conformance harness, proven on Lease

**Track** A · **Depends on** 01 · **Milestone** M1

**Why.** The whole design rests on one claim: the code's transitions are exactly the spec's. The proof is a conformance test that compares the code with the state graph TLC writes. Nobody has built that test yet. If parsing TLC's output or comparing against a large graph turns out to be impractical, we need to know now, on the smallest spec, and not after writing 36 Ticket reducers. Lease has 7 actions and about 20 thousand states.

**What.**
- `scripts/tlc-graph.sh <Module> <config>`: runs TLC with `-dump dot,actionlabels` and writes the graph under `.tlc/graph/`.
- `core/test/tla.ts`: a parser for TLA+ values as TLC prints them: numbers, strings, booleans, model values, sets, sequences, records, and functions written with `:>` and `@@`.
- `core/test/graph.ts`: a streaming reader of the dot file. It yields states, each as a map from variable to parsed value, and edges, each as source, action name and target. It never holds the whole file in memory.
- `core/test/conform.ts`: the generic check. Given a decoder from spec state to code state, a table of actions (name, function, and the values its parameters range over), a list of model-only variables to ignore, and for an action those variables guard, a `bound` over the raw TLC state, it asserts for every state and every action that the set of next states the code computes equals the set of edges with that label. Where `bound` is false the code is not run, and TLC must have no edge with that label.
- `core/lease.ts`: `Lease`, `Finish`, `Crash`, `LeaseLost`, `Expire`, `Cancel`, `Deliver`. Each is a pure function from a Lease state and its arguments to the next state, or `null` when its guard is false.
- A CI job `conformance` that fetches TLC, dumps the Lease graph and runs the check.

**How.**
- One function per spec action, with the action's name, and with the guard and the effect in the same order as the spec. A reviewer should be able to read the two side by side.
- An action with arguments, such as `Lease(r, j)`, is enumerated over its argument values. The comparison is on sets: the union of the code's results over all arguments, against all edges with the label `Lease`.
- Compare states as canonical JSON. Leave out the stuttering step `Done`.
- Every edge label must be the name of an action. TLC writes `Next` when it cannot name one, which happens when an action is quantified over a variable instead of a constant set. That is a defect in the spec, fixed in the spec: `Deliver` was one, and is fixed. Never map `Next` to an action inside the harness.
- The harness must be able to fail. Add three deliberate mutants of `core/lease.ts`, kept in the test file: one drops the token check in `Deliver`, one adds a transition, one writes a wrong field. The test asserts the check reports each.

**Done when.**
- The conformance check passes for Lease in CI, against `spec/Lease.cfg`, in under 3 minutes.
- The check reports each of the three mutants, and names the state and action where it differs.
- The test asserts all 7 action labels occur in the graph, and that no edge is labelled `Next`.

**Not in this issue.** Ticket and Queue. Any use of `core/lease.ts` by a server.

**Read first.** `spec/Lease.tla`, `scripts/tlc.sh`, design §3.4, §3.5, §5.2, §13.2.

---

## 03 · Ticket reducers

**Track** A · **Depends on** 02 · **Milestone** M1

**Why.** `spec/Ticket.tla` is the factory: 36 actions that say exactly what may happen to a ticket. These 36 functions are the only place the running system decides a transition. Proving them equal to the spec is what lets every later issue trust them without re-deriving the rules.

**What.**
- `core/ticket.ts`: a `TicketState` type holding exactly the spec's variables that are not model-only: `phase`, `job`, `jobFresh`, `approved`, `specOk`, `pr`, `ci`, `ciRetried`, `upToDate`, `ownerLane`, `ownerOk`, `revOk`, `revAt`, `approvalNo`, `pinned`, `slot`, `halted`, `work`, `envs`, `mergeRec`, plus the two budgets `maxWork` and `maxEnv`.
- One exported function per action, 36 in all, each returning the next state or `null`. The helpers `StartJob`, `EndJob`, `Go`, `Rework`, `EnvRetry`, `NewHead`, `Hold` as unexported functions with the spec's names.
- `core/test/Ticket.conf.cfg`: the conformance configuration. One approval, one rework, every other bound at 1, no temporal properties.
- The conformance test for Ticket, on the harness of issue 02.

**How.**
- Where the spec chooses a value, the function takes it as a parameter and the test enumerates it: `BuildPush(s, {upToDate, ownerLane})`, `OtherPush(s, {upToDate, ownerLane})`, `CIDone(s, result)`, `UpdateBranch(s, outcome)` where the outcome is clean with the owner's approval kept, clean with it dismissed, or a conflict.
- `MergeOk`, `MergeRefused` and `MergeError` keep the spec's guards on `MergeAllowed`, with strict base and pinned merge both true. In production those guards are a cross-check on GitHub's answer.
- `mergeRec` is computed in `MergeOk` exactly as the spec computes `mrec`.
- **Model-only counters.** `nEdit`, `nStop`, `nHalt`, `nPush`, `nAdvance`, `nClose`, `nRed` and `nRevoke` exist only to bound TLC's search, and the ghost `breach` is always false in this configuration. The code has none of them. The harness drops them before decoding. Each action a counter guards gets a `bound` over the raw TLC state, such as `nPush < MaxPush`, or for `Approve` one that reads a kept variable too. Where `bound` is false the code is not run and TLC must have no edge with that label from that state. Everywhere else the sets compare exactly.
- The graph for this configuration has 702,160 states and 3,813,302 edges in 4,515,462 lines, an 840 MB file. TLC writes it in under two minutes. The reader from issue 02 must stream it.

**Done when.**
- Conformance passes for all 36 actions in CI, in under 15 minutes.
- The test asserts all 36 action labels occur in the graph.
- Three mutants are reported: `RequestMerge` without the halt guard, `OtherPush` that keeps `revOk`, `CiBlame` that does not charge `work`.

**Not in this issue.** SHAs, fingerprints, events, effects or anything concrete. That is issue 05.

**Read first.** `spec/Ticket.tla` in full, `DESIGN.md`, design §3.2, §5.1, §13.2.

---

## 04 · Queue reducers

**Track** A or B, whoever is free · **Depends on** 02 · **Milestone** M1

**Why.** `spec/Queue.tla` proves what holds between tickets: one holder of the merge slot, nobody starved, and no CI spent while waiting. The server's rule for granting the slot must be that spec's `Grant`, and issue 05 needs an executable copy of Queue's rules to test that a run of many tickets never steps outside them.

**What.**
- `core/queue.ts`: a `QueueState` type, and the 13 actions `Ready`, `Grant`, `Update`, `Conflict`, `CiPass`, `CiFail`, `Request`, `Merged`, `Refused`, `Failed`, `Leave`, `Outside`, `Stop` as pure functions.
- `nextHolder(queue, holder)`: returns the ticket `Grant` would pick, or `null`. This is the one function the server calls.
- The conformance test for Queue.

**How.** Same method as issue 03. Start from `spec/Queue.cfg`. If its graph is too large for the CI time limit, add `core/test/Queue.conf.cfg` with smaller bounds in which all 13 actions still fire, and say in the description what was measured. Unlike Ticket, keep every variable and every bound: the ghosts `grants`, `upd` and `bad`, the counters `nAdvance` and `nFail`, and the constants as parameters. The comparison is then exact, with no grouping of states.

**Done when.**
- Conformance passes for all 13 actions in CI.
- A mutant `Grant` that ignores `holder` is reported.
- A test asserts `nextHolder` agrees with the code's `Grant` on every state of the graph.

**Not in this issue.** Batching, priorities, or any queue order other than oldest first.

**Read first.** `spec/Queue.tla`, design §3.9, §5.4.

---

## 05 · `step`: from events to actions

**Track** A · **Depends on** 03, 04 · **Milestone** M1

**Why.** The reducers work on booleans such as "the head has not moved". The real system has commit SHAs, runner reports and readings of GitHub. Something must turn "the PR's head is now `abc`" into the action `OtherPush`. That translation is the one layer with no spec behind it, so a bug there is invisible to TLC. It must be small, pure and tested harder than anything else.

**What.**
- `core/observe.ts`: `actionsFromReading(ticket, observation)`, the six ordered rules of design §5.3, including the rule that a CI result is consumed once (`ci_seen`).
- `core/step.ts`:
  - `abstract(ticket, factory, job)`: the `TicketState` a row stands for.
  - `step(state, event)`: returns the changed rows, the effects, the spec actions applied in order, and a rejection reason if the event was not applicable.
  - Event handling for every kind in design §4.2.
  - Job outcomes: a report or a lease expiry becomes one Lease action and one Ticket action, by the table in design §3.4. A new job's `max_gen` is 1 plus the ticket's unused environment retries.
  - `settle(ticket)`: applies the one enabled factory action, repeatedly, to a limit of 16. It throws if two are enabled.
  - `grant`: when no ticket holds the slot and the factory is not halted, the oldest queued ticket takes it, by `nextHolder`.
  - The concrete fields each action sets: `head_sha`, `diff_fp`, `rev_fp`, `park_reason`, `queued_seq`, `pinned_sha`, `merge_sha` and the rest, by the "Effect" columns of design §5.1.
  - The effects each action requests, by design §4.3.
  - `waitingOn(ticket, factory, job)`, by the table in design §3.2.

**How.**
- Every transition goes through a reducer. The pattern is: row to abstract state, call the reducer, write the abstract fields back, then set concrete fields. No `if` in this file decides a phase.
- `CiBlame` or `Baseline` is chosen by `factory.baseline`. If it is unknown for the current main, request `ProbeMain` and stop.
- `UpdateBranch` and `UpdateError` are applied when the `BranchAnswered` event arrives, not when the effect is requested. An answer whose action is no longer enabled is applied as a plain reading.
- The owner rules of a merge answer's reading are applied after the answer's action (design §4.3).
- `Edit` clears `approved_hash`.

**Done when.**
- **The commuting test.** For seeded random sequences of events, for every action `step` applies: the reducer returns non-null on the abstract state before, and the abstract state after equals the reducer's result. 100,000 events in CI.
- **Determinism.** Over the same runs, `settle` never finds two factory actions enabled.
- **Queue refinement.** For runs with several tickets, mapping each ticket to its Queue state by design §5.4, every step is a Queue action allowed by `core/queue.ts`, or changes nothing in Queue.
- **Lease and Ticket in step.** Over the same runs, a job parks with `budget-env` at exactly the event where its ticket parks with `budget-env`.
- **The nine scenarios.** Each scenario of design §6.1 to §6.9 is a test, whether the design gives it as a table or as a list: feed the events, assert the listed actions and the stated end state.
- Design §4.1, §4.2, §5.1, §5.2, §5.3 and §5.4 are deleted.

**This issue may land as two pull requests.** First `core/observe.ts`, `abstract` and the job outcomes, with the commuting test. Then `settle`, `grant`, the effects, `waitingOn` and the scenario tests. The design sections are deleted in the second.

**Not in this issue.** Storage, HTTP, timers, carrying out effects. `step` reads only its arguments.

**Read first.** Design §3, §4, §5.3, §6. `core/ticket.ts`, `core/lease.ts`, `core/queue.ts`.

---

## 06 · The schema, and one transaction around `step`

**Track** A · **Depends on** 05 · **Milestone** M2

**Why.** Two of V1's worst habits were state spread over many tables that disagreed, and errors swallowed while the system carried on. Here one ticket is one row, the row and its history are written together or not at all, and a transition that breaks an invariant is rolled back and stops the factory. This issue is where those three guarantees are made real.

**What.**
- `server/schema.sql`: the seven tables, constraints, indexes and triggers of design §8.
- `server/sql.ts`: a small `Sql` interface, `exec(query, params)` and `transaction(fn)`, with two implementations: the Durable Object's SQLite, and an in-process SQLite for tests.
- `server/store.ts`: `apply(db, event)`. In one transaction: answer a repeated `dedup` key from the first event, load the rows the event touches, call `step`, check the invariants of design §13.4, write the rows, the event with its actions and `ticket_after`, and the effects.
- On an invariant failure or a constraint error: roll back, then in a new transaction record `InvariantViolated` and halt the factory with reason `invariant`.
- `rebuild(db)`: replays every event's kind, actor and payload through `step` into an empty database.

**How.** The schema is the design's SQL, unchanged. `store.ts` contains no rule about tickets: it loads, calls, checks and writes. When one event releases the slot and grants it, write the releasing row first. The invariant checks are a third copy of the same properties, after the specs and the `CHECK` constraints: write them as a list of named predicates so a failure names the invariant.

**Done when.**
- A test per constraint: each `CHECK`, unique index and trigger rejects a row or statement the spec forbids, and accepts the nearest legal one. Every constraint in the schema has at least one rejecting case.
- Feeding the nine scenarios of issue 05 through `apply` gives the same end state, and `rebuild` from the resulting events gives byte-identical tables.
- With a `step` deliberately broken to grant the slot twice, `apply` rolls back, the factory is halted with reason `invariant`, and the offending event is recorded as rejected.
- A repeated `dedup` key writes nothing and returns the first answer.
- Design §8 is deleted, and the enum test of issue 01 reads `server/schema.sql` instead.

**Not in this issue.** The Durable Object class, HTTP, effects, timers.

**Read first.** Design §3.10, §8, §13.4.

---

## 07 · The Durable Object: intake, effects, timers, faults

**Track** A · **Depends on** 06 · **Milestone** M2

**Why.** V1's worst night came from one fused tick in which a failed status post blocked the recording of merges for ten hours. Here every request to the outside world is its own row with its own retries, carried out after the state is committed, so a failure in one cannot hold another. This issue builds that executor, the clock that notices things, and the faults that tell Leo.

**What.**
- `server/do.ts`: the Durable Object. It takes events one at a time through `apply`, and runs the alarm.
- `server/effects.ts`: the executor for the six effect kinds of design §4.3, against `GitHubPort` and `AlertPort`. The states `pending`, `running`, `done`, `failed`, `dropped`. Backoff. `MergePr` and `UpdateBranch` always produce an answer event.
- The observer: reads due PRs and main through `GitHubPort`, and turns a reading into a `PrObserved` or `MainObserved` event only if it would change something.
- The timers of design §4.4: lease expiry, the hard lease limit, the CI timeout, the sweeps.
- `server/faults.ts`: the conditions of design §3.12 as pure functions of the tables and the time. Raising, resolving, and the alert schedule.
- `wrangler.toml`.

**How.**
- An effect is safe to carry out twice. On start, every `running` effect goes back to `pending`.
- While a ticket's `effect_id` is set, readings of that ticket are held back. The answer is applied first.
- A reading is complete or it is discarded. If any call behind it fails, no event is produced.
- Timers produce ordinary events through `apply`. They never write a row themselves.
- All time comes from `Clock`. Nothing calls `Date.now()`.

**Done when**, all with fake ports and a virtual clock:
- Each effect kind: success, transient failure then success, and exhaustion with its `EffectFailed` event and fault.
- `MergePr`: a lost response followed by a retry finds the PR merged and answers `merged` without a second merge call.
- A restart injected between commit and effect, and in the middle of an effect, loses nothing and duplicates nothing.
- A failing `PostStatus` never delays a `MergePr` queued after it.
- Each fault class is raised, alerted at 0, 15 and 60 minutes, stopped by an acknowledgement, and resolved when its condition ends.
- A lease expires at 120 seconds of silence, and at its hard limit despite heartbeats.
- `durableSql` (`server/sql.ts`) is run against workerd itself: each refused constraint is a `ConstraintError`, foreign keys are enforced, and `transactionSync` rolls back. Issue 06 tested it on a stand-in only.
- For each column written outside `step` (`effects.state`, `attempts`, `error`, `result_seq`; `faults.notified_at`, `notify_count`, `issue_number`; `runners.last_seen_at`, `version`; `factory.tick_at`), it is decided whether it is logged or excluded from `rebuild`. A rebuild must not bring back as `pending` an effect that already ran.
- Design §4.3 and §4.4 are deleted.

**Not in this issue.** The real GitHub adapter (issues 11, 12), the HTTP interfaces (08), the alert channel itself (18).

**Read first.** Design §3.11, §3.12, §4.3, §4.4, §6.8.

---

## 08 · Owner and runner interfaces

**Track** A · **Depends on** 07 · **Milestone** M2

**Why.** These are the only two doors into the factory for a person and for a runner. Every command must be typed, authenticated and idempotent, because V1 took approvals from parsed prose and once read "I will not APPROVE" as an approval. And a runner must be unable to do anything but ask for work and report on its own lease.

**What.**
- `server/owner.ts`: the commands and reads of design §7.1. Authentication by Cloudflare Access for the browser and a bearer token for the command line. The `Idempotency-Key` header becomes the event's `dedup`.
- `server/runner-api.ts`: `lease`, `heartbeat` and `report` of design §7.2. Authentication by the runner's credential, sent as `Authorization: Bearer <credential>` and stored only as a hash.
- A small command-line client, `scripts/factory`, for the owner commands.

**How.**
- Cloudflare Access is checked by validating its signed token against Access's public keys. Tests use a key pair they generate. The real Access application is set up in the walkthrough's step 3.5.
- A handler authenticates, builds an event, and calls the Durable Object. It decides nothing. Every refusal comes from `step` and is recorded as a rejected event.
- `approve` carries the `spec_hash` the owner saw. `PUT /tickets/:id` carries the `version` it read.
- `lease` waits up to 25 seconds. It picks the oldest queued review, else the oldest queued build. It creates the GitHub token through `GitHubPort.mintToken` before the transaction, and grants nothing while the factory is halted.
- `report` validates the result by design §3.7 before it becomes an event. For a build that pushed, it takes a reading of the PR first and attaches it.
- A runner may act only on a job it holds.
- A heartbeat is `Factory.heartbeat(job, token)` in `server/do.ts`: it moves `expires_at` and marks the runner seen, and refuses a lease past its end. A lease request calls `Factory.seen(runner)`, which the `no-runner` fault reads. Events go in through `Factory.submit`. The Worker exports `factoryObject(wire)` (`server/do.ts`) under the class name in `wrangler.toml`, and sets that file's `main`.
- A lease request with `limited: true` records the runner as limited and gets `204`. The first request without it clears the flag. Each change is an event.

**Done when.**
- Each refusal in the table of design §7.1 is returned and recorded.
- The same `Idempotency-Key` twice changes state once.
- A report under a dead token is answered `stale-token`. The same report twice is answered from the first.
- A review result naming a line outside the diff is treated as a failed session. So is one whose `sha` is empty: the runner sends that when the lease had no head.
- `lease` answers `204` while halted, and gives a review before an older build.
- A limited runner is given no job, and tickets waiting on it report `runner:model-limit`.
- Where the runner's token hash lives is decided so that `rebuild` restores it, or `runners` is stated not to be rebuilt from the log. Today `RunnerRegistered` carries no hash and `rebuild` restores `""`.
- The answer to a report whose event was rolled back as `invariant` is decided: `REPORT_REFUSALS` has no such reason.
- A runner's credential cannot read a ticket, send an owner command, or report on another runner's job.
- Design §7.1 and §7.2 are deleted.

**Not in this issue.** The status page (19).

**Read first.** Design §3.3, §3.6, §3.7, §7.1, §7.2.

---

## 09 · The simulation harness

**Track** A · **Depends on** 07, 08 · **Milestone** M2, and its gate

**Why.** The specs prove the rules. They do not prove this code, under crashes, lost messages and a hostile world, keeps them. V1 learned its failure modes in production, one overnight stall at a time. The simulation finds them on a laptop, thousands of schedules a minute, with a seed that reproduces each one exactly.

**What.**
- `server/sim/github.ts`: a fake GitHub behind `GitHubPort`. It models main, PRs, heads, CI runs, reviews and the branch rules of design §10.1, and keeps its own record of which main each merged tree was tested against.
- `server/sim/runner.ts`: fake runners that speak the real protocol, and can crash, stall, return as zombies, push late, report twice, and run out of model usage for a while.
- `server/sim/world.ts`: a virtual clock and a seeded scheduler that interleaves owner commands, runner steps, GitHub events, timer ticks and server restarts.
- `server/sim/check.ts`: the assertions.
- `npm run sim -- --seeds N`.

**How.** One process, no network, no real time. The scheduler picks the next thing to happen from a seeded generator, so a seed is a complete reproduction. Inject a restart between any two steps: after a commit and before its effects, and in the middle of an effect. Make the world as adversarial as `spec/Ticket.tla` does: other people push, close and merge, CI flakes, errors and never answers, GitHub refuses and fails.

After every step assert every invariant of design §13.4. At the end of every run assert each ticket is at rest or the factory is halted, the fake GitHub's own record shows every merged tree was tested on the main it met, and `rebuild` from the event log gives the same tables.

**Done when.**
- 10,000 seeds pass. CI runs 1,000 on every pull request.
- A failure prints its seed, and rerunning that seed reproduces it.
- Five planted bugs are each caught within 1,000 seeds: accepting a report without checking the token, granting the slot while it is held, calling a merge while halted, counting a review for a head that moved, and retrying a failed effect without a limit.
- The run reports how often each of the 36 Ticket actions fired, and none is zero.

**Not in this issue.** Real GitHub, real runners, real models.

**Read first.** Design §6, §12, §13.3. `spec/Ticket.tla`, the "others" section.

---

## 10 · GitHub probes

**Track** B · **Depends on** walkthrough follow-ups F2 and F3 · **Milestone** M3

**Why.** The design leans on GitHub to enforce half its guarantees, and assumes fourteen specific things about how GitHub behaves. Some are documented, some are folklore, one is unknown. A wrong assumption found by a script on a sandbox costs an afternoon. Found in production it is a wrong merge. This issue needs no factory code.

**What.**
- `scripts/github-probes/`: one script per assumption about GitHub, each stating its assumption in one sentence, and a runner that executes them and writes `results.json`. Each probe creates the situation on `YangLeoZhao/factory-sandbox`, makes the call, asserts the outcome, and cleans up.
- `.github/workflows/probes.yml`: started by hand, in the Actions environment `probes`.

**How.**
- **Where the keys come from.** The Apps' keys that the server will use are write-only in Cloudflare's secret store, so no script can read them. The probes use a second private key per App, kept as secrets of the Actions environment `probes`: `PROBE_BUILDER_APP_KEY` and `PROBE_REVIEWER_APP_KEY`. That environment has no required reviewers and releases its secrets only to runs from main, so a branch cannot run the probes (setup record, F3). The App ids and installation ids are in `research/setup-record.md` and are not secret.
- The probes never print a key or a token. The workflow uploads `results.json` and the fixtures as an artifact, and a pull request commits them.
- The settings of design §10.1 are already applied to the sandbox. Do not change them. A probe that needs a different setting is a question for Leo.
- A probe states its assumption in one sentence, and fails loudly with what GitHub actually did.
- Probes 4, 5 and 6 need a pull request authored by the builder App: GitHub does not let an author approve their own pull request, which is why the setup could not check them by hand.
- Probe 6 has no expected answer: it records whether a clean merge of main into a branch dismisses a code owner's approval. That answer decides how often an owner is asked twice.
- Probe 9 needs the reviewer App's Actions permission, and probe 14 needs the "conversations must be resolved" rule that is on in the sandbox.
- Save the raw API responses under `scripts/github-probes/fixtures/`, with tokens removed. Issue 11 tests against them.
- A probe that fails is a finding about the design. Do not adjust the probe to pass. Report it.

**Done when.**
- All 14 probes run from one start of the workflow, and `results.json` is committed.
- Each failing probe has a question opened that names the design section it breaks.
- Probe 6's answer is written into design §15 under D5.
- A search of the workflow's log and of the committed fixtures finds no key and no token.
- Design §10.4 is deleted.

**Not in this issue.** Any adapter code. Running on every push: the probes run on demand and when a setting changes.

**Read first.** Design §10, §6.5. `research/setup-record.md`, stage 1. `spec/Ticket.tla`: `StrictBase`, `PinnedMerge`, `UpdateBranch`.

---

## 11 · GitHub adapter: reading

**Track** B · **Depends on** 01. Fixtures from 10 help · **Milestone** M3

**Why.** In V1 the board and GitHub told different stories about the same PR, because the board's view was written by agents and not read from GitHub. Here every GitHub fact enters through one function that reads the current state and returns a complete reading or nothing. Three pieces of it carry real weight: the diff fingerprint decides whether an approval still covers a commit, the CI rule decides whether a failure is charged to the change, and the CODEOWNERS match decides who must approve.

**What.**
- `server/github/auth.ts`: App authentication. A signed JWT, then an installation token, cached until near expiry.
- `server/github/observe.ts`: `observePr(pr)` returning an `Observation`, and `observeMain()`.
- `server/github/ci.ts`: the state of the required checks on a commit, by the table in design §10.2.
- `server/github/fingerprint.ts`: `diff_fp`, by design §10.3. It replaces the copy in `scripts/github-probes/probes/10-fingerprint-stability.ts` with an import of this function.
- `server/github/codeowners.ts`: the pattern matcher. CODEOWNERS is read from main, never from the PR.

**How.**
- `observePr` makes its calls and returns only if all succeeded. One failure discards the reading.
- The fingerprint removes line numbers from hunk headers and sorts files by name. A truncated comparison gives `null`, and `null` equals nothing.
- The owner's approval counts only if it is the latest review by a code owner, is an approval, and the fingerprint of its commit equals the current one.
- `observeMain` reports red only after main's checks failed on a second run. Starting that second run needs the reviewer App's Actions permission (walkthrough follow-up F2).
- Use `fetch`. No GitHub client library.
- Every call settles within 60 seconds: give each request `AbortSignal.timeout`, and reject past it (`core/ports.ts`). The server does not wait for a call before its timers run, but a hung reading is not read again until it settles.

**Done when.**
- For each recorded fixture, `observePr` returns the expected `Observation`.
- Fingerprint: equal before and after a clean merge of main, different after a one-line content change, different after a rename, `null` on a truncated comparison.
- CI rule: every row of the table in design §10.2, including a missing check and a mix of failure and timeout.
- CODEOWNERS: the matcher agrees with GitHub on the sample paths of probe 11.
- A failure in any one underlying call yields no reading.
- Design §10.2 and §10.3 are deleted.

**Not in this issue.** Any write to GitHub (issue 12).

**Read first.** Design §3.8, §5.3, §10.

---

## 12 · GitHub adapter: writing, the webhook, tokens

**Track** B · **Depends on** 11 · **Milestone** M3

**Why.** These are the only calls that change a repository, and one of them changes main. Each must be pinned to the exact commit it was decided for and safe to repeat, because a response can be lost after GitHub has already acted. And the webhook must be treated as a hint and nothing more: V1's status drift came from trusting messages.

**What.**
- `server/github/calls.ts`: `mergePr`, `updateBranch`, `rerunCi`, `postStatus`, `mintToken` and `changedLines`, completing `GitHubPort`. `changedLines(base, head)` is the files `head` changes against its merge base with `base` (main as the lease named it), each with the new-side lines it adds, as `runner/job.ts` `changedLines` reads a diff (issue 08 added it: a review's findings are checked against it).
- `server/github/webhook.ts`: verifies the signature, finds the ticket by PR number or head SHA, and sets `observe_due` to now.

**How.**
- `mergePr` follows the five steps of design §4.3, the part of it issue 07 kept: read the PR and answer `merged` if it already is, approve at the SHA as the reviewer App, merge naming the SHA, classify the answer, and attach a fresh reading to every answer but `merged`.
- `updateBranch` uses the merge-a-branch call as the builder App, then takes a reading. It answers `updated`, `conflict` or `error`.
- `mintToken` asks for one repository and the least permissions for the job kind: branches, pull requests, and `actions: read` (nothing wider) for a build, read-only for a review.
- `postStatus` posts a review's findings as one ordinary comment on the pull request. It never opens a review thread: the sandbox's branch rules require every thread to be resolved, so a thread would block the merge.
- `rerunCi` needs the reviewer App's Actions permission (walkthrough follow-up F2).
- The webhook uses no field of the payload except to find the PR. No payload value reaches `step`.

**Done when.**
- Against a mock HTTP server, every answer path of `mergePr` and `updateBranch`, including a response lost after success and "nothing to merge".
- A merge retried after a lost response makes no second merge call.
- The webhook rejects a bad signature, and a valid delivery changes only `observe_due`.
- Posting findings creates one comment and no review thread.
- **The fake stays honest.** One behavioural test suite for `GitHubPort` runs against both the adapter with mocked HTTP and the fake GitHub of issue 09. Both pass.
- Design §7.3 is deleted.

**Not in this issue.** Deciding when to merge. That is `step`.

- A rejected promise is a failure the executor retries (`server/effects.ts`): it answers `error` itself after three retries, and reads the PR before every merge attempt.
- Every call settles within 60 seconds (`AbortSignal.timeout`); past it, it rejects (`core/ports.ts`).
- A write is safe to repeat after a restart. `postStatus` marks the findings comment with its review job and posts nothing if a comment with that mark exists. Done when: posting the same review job's findings twice leaves one comment.

**Read first.** Design §4.3 (what each effect does on GitHub), §7.3, §10.1, §10.2.

---

## 13 · The runner

**Track** B · **Depends on** 01 · **Milestone** M4

**Why.** The runner is where a model touches a repository. V1 let agents report their own results in prose, and a ticket was once marked merged on a session's word. Here the model works in a sandbox with no credentials, and the runner reports only what it mechanically observed: a commit it pushed, a step that failed, a findings file it validated. The runner runs on Leo's Mac for now.

**What.** A Node program under `runner/`.
- `runner/main.ts`: the loop. Ask for a lease, run the job, heartbeat every 30 seconds, report until answered. It holds a `caffeinate` assertion for as long as it runs, as V1's runner did, so the Mac stays awake until Leo stops the runner.
- `runner/job.ts`: the build steps and the review steps of design §9.
- `runner/git.ts`: clone, branch, copy a tree in and out, commit, push with compare-and-swap, open a PR.
- `runner/sandbox.ts`: the `Sandbox` interface with `create`, `copyIn`, `exec`, `copyOut`, `destroy`, and `LocalSandbox`, a plain directory and subprocess for tests. It refuses to start unless `RUNNER_UNSAFE_LOCAL=1`.
- `runner/agent.ts`: starts the agent program inside a sandbox from the command template in config (`agent.build`, `agent.review`), fills its four placeholders, sets its environment, captures its output, and reads the outcome. The program is Claude Code in headless mode, as in V1.
- `runner/fake-agent`: a scripted stand-in with the same interface, as V1's `fake_agent.sh` was. It makes the edits, exit code and final message a test asks for.

**How.**
- **The host never reads the sandbox's `.git`.** The sandbox gets a copy of the tree with its own throwaway git. The host moves file contents only, and commits from its own clone.
- A build commits with a fixed author and the message `T<id>: <title>`. No model output goes into any field the server reads.
- The push must replace exactly `head_at_lease`. A ticket with no PR yet overwrites whatever an earlier lease left on its branch.
- Opening a PR looks for an existing one on the branch first.
- A review writes one file. The runner validates its schema and that every finding names a changed line, then reports `{sha, verdict, findings}`.
- `failed_step` is `clone` before the session, `model` during it, `push` after it.
- On `live: false` from a heartbeat, kill the sandbox and discard the work.
- **Claude Code never runs on the host.** The runner's macOS user, `fafactoryctory`, is reused from V1, and its home may hold old Claude configuration. Every Claude Code process runs inside a sandbox.
- The subscription token's file path comes from the runner's own config. This issue reads it plainly so the hand check can run. Issue 15 adds the file checks and the search for the token.
- V1's runner must not be loaded on the same Mac. After each job it kills every process of its job user, which would include this runner. Walkthrough follow-up F4 checks it by hand. At start-up, ask launchd whether the service `com.agentboard.runner` is loaded, and if it is, refuse to start and say why.
- **The agent's environment is exactly three things**: the subscription token as `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, and plain `PATH`, `HOME`, `LANG`, `TERM`. Nothing from the host's environment is inherited. Refuse to start if `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL` would reach the agent: each silently replaces the subscription.
- **Keep the repository's own configuration out.** Leave `.claude/settings.json`, `.claude/settings.local.json` and `.mcp.json` out of the copy that goes into the sandbox, and ignore them when copying back. A review's copy also leaves out every `CLAUDE.md` and all of `.claude/`.
- **Instructions and data are kept apart.** The `{prompt}` argument is the prompt file, word for word. The ticket, the rework context and the diff are files under `/job/`. Nothing variable is spliced into the prompt.
- **The outcome is read from three mechanical things**: the exit code, the `subtype` of the final `result` line of the output, and the wall clock. Anything but exit 0 with `subtype: "success"` and `is_error` not true is a failed session: Claude Code 2.1.337 ends a run refused for its token with `subtype: "success"` and `is_error: true`. The final message's text becomes the `note`, cut to 2,000 characters, and its token counts become `usage`. Neither decides anything.
- In this issue a failed session is always `failed_step: "model"`. Issue 15 adds the probe that tells a failing account from a failing session.
- Read V1's `scripts/runner/README.md` in `YangLeoZhao/agent-board` first. It is the starting point for the command template, the stand-in agent and keeping the Mac awake. Do not copy its security model: V1 isolates by macOS user and gives the agent its tokens, and V2 does neither.
- Take Claude Code's flags and environment variables from its current documentation, not from memory, and confirm the template in design §3.13 against the installed version.

**Done when**, against local git repositories, a fake server and the scripted agent:
- A build that changes files reports the pushed SHA and the PR number. One that changes nothing reports `pushed: null`.
- Each `failed_step` value is produced by a failure in its stage.
- A push loses its compare-and-swap when the branch moved, and reports `push`.
- A retry of a first build whose earlier lease pushed but never reported succeeds.
- A hook and a config planted in the sandbox's `.git` are never executed by the host.
- A findings file with a line outside the diff is reported as a failed session.
- A lost lease kills the sandbox within one heartbeat.
- While the runner runs, `pmset -g assertions` shows its `caffeinate` assertion, and it is gone after the runner stops.
- A command template with an unknown placeholder is refused at start-up.
- The stand-in agent drives every case above with no model and no network.
- A review's sandbox contains no `CLAUDE.md` and no `.claude/` directory, and a build's contains no settings or MCP file. A build that edits one of the withheld files changes nothing.
- Starting with `ANTHROPIC_API_KEY` set in the runner's environment is refused.
- **Checked by hand on the Mac, with the output pasted**: Claude Code started from the config's template runs a one-line session on the subscription token alone. With the settings and MCP files deliberately left in, the template's own flags still keep a planted hook and a planted server from running. The final `result` line has the fields the runner reads. With no terminal attached, a tool on the allowed list runs without a prompt and one off the list does not.
- Design §9 is deleted, except §9.1 to §9.3, which issues 14, 15 and 16 delete.

**Not in this issue.** The Lima sandbox (14). The prompts' wording (16). A second agent program.

**Read first.** Design §3.5, §3.7, §9. The server's side of the protocol: `server/runner-api.ts` (design §7.2 was deleted by issue 08).

---

## 14 · The Lima sandbox

**Track** B · **Depends on** 13 · **Milestone** M4

**Why.** A model session runs code it wrote, with Leo's subscription token in its environment. On Leo's Mac, a job that escapes a container reaches the host's files and logins. A virtual machine per job is the stronger boundary, and it is Leo's choice. Two things make it a real fence and not a suggestion: the agent cannot become root inside it, and the network rule is not the agent's to change.

**What.**
- `runner/sandbox-lima.ts`: `Sandbox` implemented with one Lima virtual machine per job.
- `runner/lima/template.yaml` and `runner/lima/build-image`: the machine template, and the script that builds the prepared image every job starts from.
- `scripts/lima-check`: the integration test, run on the Mac.

**How.**
- **A prepared image.** Every job starts from an image built ahead of time that already holds the toolchain and one pinned version of Claude Code. A job's network cannot reach an installer, so nothing is installed at job time. Record the pinned version. The host has 2.1.337.
- **The agent is not root and cannot become root.** Lima's default guest user can use `sudo` without a password. The agent must run as a different guest user with no `sudo` rights.
- **The network rule belongs to root.** Root sets it before the agent starts: the model API's hosts and the package registries the config lists, and nothing else. Not GitHub, not the server. Find the smallest set of hosts Claude Code needs for a session on a subscription token by measurement, and write it into the template.
- Never reuse a machine across jobs. No host directory is mounted. Files move by copy.
- `exec` enforces a timeout. `destroy` removes the machine and its disk, and runs even after a crash.
- Start-up time counts inside the job's wall-clock limit. The baseline on this Mac, an Intel MacBook Pro, is 53 seconds from a cached image with Lima 2.3.0.

**Done when**, on Leo's Mac:
- `scripts/lima-check` creates a machine, runs a command, and shows that no host path, no host credential and no host SSH key is visible inside.
- As the agent user inside, `sudo -n true` fails, and an attempt to change the network rule fails.
- From inside, a session on the subscription token completes, and GitHub, the server and an arbitrary internet host are all unreachable. The description lists the hosts that had to be allowed.
- With the network rule in place, starting a job installs nothing: the check runs with the installer's hosts unreachable.
- 20 create and destroy cycles leave no machine and no disk image behind.
- The description reports the measured start-up time, cold and warm, and the pinned Claude Code version.
- The runner's tests of issue 13 pass with the Lima sandbox in place of the local one.
- Design §9.1 is deleted.

**Not in this issue.** Any other sandbox. A pool of warm machines.

**Read first.** Design §9.1, §15 D1. `research/setup-record.md`, stage 2.

---

## 15 · The model account: the token, the probe, the limit

**Track** B · **Depends on** 13, 08 · **Milestone** M4

**Why.** Sessions run on a Claude subscription token, by Leo's ruling (D11). That has two consequences V1 knew well. A subscription runs out of usage for hours at a time, and V1 found out by matching phrases in the agent's output and parsing a reset time from them. And the token is a year-long login sitting beside code a model wrote. This issue makes the first one a mechanical test and fences the second.

**What.**
- `runner/account.ts`: reads the token from a file only the runner's user can read, hands it to the agent process, and never writes it anywhere else.
- The probe: after any failed session, run the `probe` command from config, one turn on the same token, in the same sandbox before it is destroyed. A probe on the timer runs in a fresh sandbox. A probe never runs on the host. It passes: report `failed_step: "model"`. It fails: report `failed_step: "account"`.
- The limited state: after a failed probe the runner takes no work, sends `limited: true` on its lease requests, repeats the probe every `probe_s` seconds, and resumes on the first pass. The server answers a limited request `204` at once (`server/runner-api.ts`), so the runner pauses between limited requests; without the pause it asks in a tight loop.
- The search: before the host commits, and before it sends any report, it searches the changed files, the `note` and the findings for the token, raw and URL-encoded, base64-encoded and JSON-escaped. A match fails the job as `model`, raises a fault, and nothing is pushed or sent.

**How.**
- The runner does not read Claude Code's error text to decide anything. The probe is the only test.
- The token file must be a regular file, owned by the runner's user, with no group or other permission. Anything else is a start-up error, as in V1.
- Refuse to start if any `CLAUDE_CODE_USE_*` variable is set, or if an `apiKeyHelper` could reach the agent: Claude Code ranks each above `CLAUDE_CODE_OAUTH_TOKEN`.
- The session's last message goes into the `model-account` fault as a note for Leo. It usually says when the limit resets. Nothing parses it.
- A probe is a real model call. Run it only after a failed session and on the `probe_s` timer while limited, never on a healthy path.

**Done when**, with the stand-in agent:
- A failed session followed by a passing probe is reported as `model`. Followed by a failing probe, as `account`, and the runner then sends `limited: true` and takes no job.
- While limited, the probe repeats on the timer, and the first pass clears the limit on the next lease request.
- A tree that contains the token in any of the four forms is not committed, and a `note` that contains it is not sent.
- A token file that is group-readable, a symlink, or owned by another user is refused at start-up.
- In the simulation of issue 09, a runner that is limited for a while costs the job in flight one environment retry and parks no waiting ticket.
- **Checked by hand on the Mac**: with a deliberately invalid token, a session fails, the probe fails, and the server shows the runner as limited and raises `model-account`. With the real token restored, it recovers by itself.
- Design §9.2 is deleted.

**Not in this issue.** A model proxy, an API key, spend limits: design §16. Parsing reset times. More than one token per runner.

**Read first.** Design §3.6, §3.7, §7.4, §9.2. V1's `scripts/runner/README.md`, the parts on usage limits and on redaction, for what this replaces.

---

## 16 · The two prompts

**Track** B · **Depends on** nothing · **Milestone** M4

**Why.** V1's real specification was a 69,500-character workflow document that agents re-read, and 35 of its 51 rules were enforced by nothing else. Here a prompt carries the task and judgment guidance only, and it is capped at 60 lines so it cannot grow into a rulebook. What the prompts say still decides the rework rate, which is the factory's main cost.

**What.** `prompts/build.md` and `prompts/review.md`.

**How.**
- The prompt is passed to the agent word for word, so it holds no placeholder. It tells the model where its inputs are: `/job/ticket.md`, `/job/context.json`, and for a review `/job/diff.patch`, with the verdict written to `/job/review.json`.
- **Build**: make the change the ticket asks for and nothing else, run the project's own tests, and stop. If a rework context is given, address exactly it: the review's findings, the failed checks, or the merge conflict.
- **Review**: judge the diff against the ticket text. Say `approve` or `changes`. Every finding names a file and a changed line and says what is wrong. Do not ask for work the ticket did not ask for.
- A prompt contains no rule the system depends on. If removing a sentence could cause a wrong merge, that sentence belongs in code.
- The review prompt never sees the build session, and says so to nobody: independence is the runner's job.

**Done when.**
- Both files exist and the text budget is green.
- The review prompt's output format matches the `ReviewResult` type of issue 01.
- A written note in the description maps each sentence that looks like a rule to the mechanism that enforces it, or removes it.
- Leo has approved both. `prompts/` is an owner path.
- Design §9.3 is deleted.

**Not in this issue.** Tuning against real tickets. That needs issue 17.

**Read first.** Design §9.3. `research/agent-board-v1-analysis.md` §2.1.

---

## 17 · Deploy, and the nine scenarios end to end

**Track** together · **Depends on** 09, 12, 13, 14, 15, 16, and walkthrough stage 3 · **Milestone** M4, and its gate

**Why.** Every part has been proven against a fake. This is the first time the real server, the real runner on Leo's Mac, real GitHub and a real model meet. The nine scenarios of the design are the acceptance test, because they are exactly the situations V1 handled badly.

**What.**
- The deployment: the Worker and Durable Object on Cloudflare, bound to the secrets it needs.
- The runner as a service on the Mac: a launchd job for the user `fafactoryctory` that starts it at login and restarts it if it exits.
- `scripts/e2e/`: one script per scenario of design §6.1 to §6.9. Each drives the system through the owner interface, causes the scenario's events on the sandbox repository, and asserts the end state through the read interface.

**How.**
- The App keys are already in Cloudflare's secret store, under the names in `research/setup-record.md`. Bind those. Do not ask for the keys again and do not copy them anywhere.
- Use the scripted agent where a scenario needs a specific outcome, such as a change that fails CI. Use the real model for the straight path.
- Cause outside events with real actions: push to the PR as a person, close it, merge something else into main, kill the runner mid-job. Record each run's event log.
- Sessions run on Leo's own Claude account. A run can stop on its usage limit. That is the limited state working, and the scripts wait it out instead of failing.
- Decide whether a runner whose config differs from the job's `config_hash` refuses the lease. The runner of issue 13 checks only the prompt's hash.
- Bind the ports in `server/worker.ts`: its deploy wiring throws until then. Place the production `Clock`, the one reader of the wall clock: `server/clock.test.ts` forbids it in every `server/*.ts`, so it goes in an adapter directory beside `server/github/`, and the test names it.
- Mount `POST /github/webhook` in `server/worker.ts` using `handleWebhook` from `server/github/webhook.ts`, bound to the webhook secret and repo full name, wiring `onTicketDue`, `onMainPush` (trigger a `main` read), and `onIssues` (trigger an alert-issues read).

**Done when.**
- All nine scripts pass on the sandbox repository, three times in a row.
- The straight path, with a real model, merges a real pull request with no human action after the approval.
- Each run's event log replays to the same end state.
- Killing the runner mid-build, and restarting the Worker mid-merge, both end in the state the design states.
- After a restart of the Mac, the runner is asking for work again without anyone starting it.

**Not in this issue.** A real target repository. That is issue 20.

**Read first.** Design §6, §14. `research/setup-record.md`.

---

## 18 · Alerts, the health check, getting the data out

**Track** together · **Depends on** 07, 12, and walkthrough follow-up F2 · **Milestone** M5

**Why.** Both of V1's overnight stalls were recorded within minutes and seen by a human ten hours later. Recording was never the gap. A fault must reach Leo's phone, and the factory must have a watcher for the case where it is down and cannot say so. Leo ruled the channel: a GitHub issue, for now, because the server already writes to GitHub and nothing new has to be run.

**What.**
- `server/github/alerts.ts`: `AlertPort` implemented with GitHub issues, as design §3.12 describes. Raise: open an issue titled `ALERT: <class> <subject>` in `alerts.repo`, mentioning `alerts.mention`. Repeat: a comment on that issue. Resolve: a comment, then close it.
- Reading the acknowledgement: the server reads the state of every open fault's issue on its sweep, and when a webhook names an issue. A closed issue becomes a `FaultAcked` event.
- A second, separate scheduled Worker that reads `factory.tick_at` every 5 minutes and, if it is more than 5 minutes old, opens `ALERT: factory down` itself.
- `server/export.ts`: a scheduled export of `events` to object storage, and `POST /factory/sql`, owner only, for read-only queries.

**How.**
- The issue text is built from the fault's class, subject and codes. It carries no free text from a model, except a `model-account` fault's note, which is quoted as a note.
- One issue per open fault. `faults.issue_number` remembers it. Raising a fault that already has an open issue adds a comment and opens nothing.
- Closing the issue is the acknowledgement. Nothing else on the issue is read: no comment, no label, no reaction.
- The health Worker shares the GitHub sign-in code with the server and nothing else. It keeps one issue open while the factory is down and closes it when `tick_at` is fresh again.
- Opening issues needs the reviewer App's Issues permission (walkthrough follow-up F2).
- The export is append-only and restartable from the last exported `seq`.
- `rebuild` copies the columns written outside `step` (`UNLOGGED` in `server/store.ts`) from its source database: an export of `events` alone cannot restore them. Export those columns too, or a restore would carry out again every effect that already ran.
- `notify` opens an issue only if no open issue has the title `ALERT: <class> <subject>`; otherwise it comments on that one. A restart while the raise's `Notify` is out then opens no second issue. Done when: two `notify` calls for a fault with no `issue_number` open one issue. Every call settles within 60 seconds (`AbortSignal.timeout`).
- The first alert of a fault is the `Notify` effect of its raise. Repeats are sent by the alarm (`server/do.ts`) through the same `AlertPort.notify`, with the fault row as it is: the adapter opens an issue when `issue_number` is null, comments when it is set and the fault is open, and comments and closes when `resolved_seq` is set.

**Done when.**
- Parking a ticket opens one alert issue within 1 minute, adds a comment at 15 minutes, and stops when the issue is closed.
- Closing the issue on GitHub records `FaultAcked` within 60 seconds.
- A fault whose condition ends closes its own issue.
- Stopping the Durable Object's alarm in staging opens `ALERT: factory down` within 10 minutes, once.
- Checked by hand: Leo's phone shows a notification for a raised alert.
- An export restored into an empty database and replayed gives the same tables.
- `POST /factory/sql` refuses any statement that writes.

**Not in this issue.** Dashboards. A second alert channel. Reading anything from an alert issue but whether it is closed.

**Read first.** Design §3.12, `server/github/calls.ts`, §8.1, §11.

---

## 19 · The status page

**Track** together · **Depends on** 08 · **Milestone** M5

**Why.** Leo needs to see, on a phone, what every ticket is waiting on, and to approve, stop, halt and resume. V1 answered "why is this not merged" by archaeology across five status systems. Here the answer is one computed field, and the page shows it.

**What.** One page served by the Worker. For each ticket that is not archived: phase, what it is waiting on, budgets used, the PR link, and its last events with the actions each caused. Buttons for approve, stop, halt, resume and acknowledge.

**How.**
- The page holds no state. It reads the owner interface, `server/owner.ts`, and re-reads after every command. A refusal's answer names `rejected` and, for a ticket, `why`.
- In production the page is behind Cloudflare Access, set up in the walkthrough's step 3.5. The page itself contains no sign-in.
- Approve shows the ticket text and sends the `spec_hash` of exactly what was shown.
- A command that is refused shows the refusal. Nothing is displayed as done before the server says so.
- No framework. One HTML file, one script.

**Done when.**
- A browser test against the simulation server: approve, stop, halt and resume each send exactly one command and the page shows the new state.
- Approving after the text changed underneath shows the refusal and the new text.
- The page is usable at a phone's width.

**Not in this issue.** Editing tickets in the page beyond a plain text box. Charts. A client-side copy of state.

**Read first.** Design §3.2 `waitingOn`, §11. `server/owner.ts`, which replaced design §7.1.

---

## 20 · The cutover test

**Track** together · **Depends on** 17, 18, 19 · **Milestone** M5, and its gate

**Why.** The switch from V1 to V2 is a measurement, not a date. The measurement is fixed before it starts so it cannot be argued with afterwards.

**What.**
- `GET /metrics`: the measures of design §11 as queries over the tables.
- The factory pointed at the first real repository, with the settings of design §10.1.
- A record of the run.

**How.** The cost ceiling is $20 per merge, set by Leo on Dec 6, 2026. Sessions run on a subscription, so the cost is an estimate from token counts at list prices, and Leo does not expect the ceiling to bind. What a subscription runs out of is usage, so the run also reports how long the runner was limited. Tickets are real work, approved by Leo. Nobody touches a ticket except through the owner commands.

**Done when.** 20 tickets in a row reach `merged` with no owner action other than approvals, no invariant violation, and an estimated cost per merge under $20. A ticket that parks on a budget does not break the streak. A rescue does. The run's metrics, the time spent limited, and the event export are attached.

**Not in this issue.** Anything in design §16.

**Read first.** Design §11, §14.
