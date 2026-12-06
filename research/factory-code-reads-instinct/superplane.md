# SuperPlane (superplanehq/superplane)

Source read: shallow clone of `main`, Dec 5 2026. Go + React, Apache-2.0 (enterprise code in `/ee` has a separate license; GitHub metadata showed "Other"). Read: AGENTS.md, `docs/design/factory.md`, headings of `docs/prd/software-factory.md`, `pkg/runners/README.md`, `pkg/fleets/README.md`, `pkg/models/AGENTS.md`, the heads of `run_finalizer.go`, `runner_task_scheduler.go`, `node_queue_worker.go`, package sizes. Not read: the 280k lines of integrations, the canvas execution internals, the UI.

## What it is
A general automation engine ("canvases" of triggers and components, durable execution, approvals, operational UI). The "factory" is a feature layered on top, behind an experimental flag (`factories`), not the core product.

## Architecture
- **Stack.** Go gRPC API with REST gateway, PostgreSQL for state, RabbitMQ for messaging, React/Vite UI. Protobuf is the source of truth; generated SDKs are not committed.
- **Worker fleet inside the monolith.** `pkg/workers` has dozens of worker files: node queue worker, node executor, run initializer, run finalizer, event router, cleanup/retention workers per entity, runner task scheduler. Workers react to RabbitMQ messages and also sweep the database.
- **Database is authoritative.** The runner task scheduler comment: "Database state is authoritative; every scan observes committed creations, cancellations, completions". The run finalizer takes triggers (`sweep`, `execution_finished`, `event_terminal`, `queue_item_deleted`), so a lost message is repaired by the sweep.
- **Runners.** Separate binary. Registers with a single-use token, connects over WebSocket, executes tasks in host or Docker engine, uploads log chunks in sequence, sends completion only after all chunks get 204, waits for an ack. Ephemeral runners exit after one task. A separate **Fleet Manager** reconciles runner demand against AWS, Azure, GCP or Docker, and only uses the installation admin API.
- **Factory model** (docs/design/factory.md): Factory, Line (ordered steps), Step (runs a factory-owned canvas app), Work order (`draft` → `open` → `closed` with result completed/rejected/failed), Execution (one line step run linked to a canvas run), Artifacts, first-class Pull Request rows with revisions (observed head SHAs), activities, and check handlers.
- **Dispatch.** One active execution per work order per line. If a step passes, the next starts; otherwise the line stops and the order stays open.
- **Single writer for lifecycle.** `UpdateStatus` is the only lifecycle writer and writes exactly one `order.status.updated` event per transition; the history is append-only.
- **PR concurrency.** Activities on a PR have exclusive or concurrent access; only one exclusive activity can change the PR. Waiting activities do not consume automatic-fix attempts. A newer head SHA does not cancel a run bound to an older SHA.
- **Safety details.** Artifact URLs must be absolute http(s); `javascript:`, `data:`, `file:` rejected. Merge-confidence report (`pkg/factories/mergeconfidence`) and task-owner assignment exist as factory packages.

## Design decisions worth noting
1. Event-driven plus sweep reconciliation, with the DB as truth.
2. Factory as a thin domain model (work order, line, execution) over a general canvas engine.
3. Explicit state machine with one writer and an event per transition (the closest match to V2's TLA+ goal).
4. Pull request revision tracking bound to head SHA.
5. Runner protocol with acknowledged completion and ordered log upload.
6. Tight DB-transaction rules in `pkg/models` (explicit `*gorm.DB`, CI debt counter for legacy usage).

## Against the V2 criteria
- Resilient: strong patterns (sweeps, acks, single writer).
- Self-operating: medium. Check handlers can start fix runs; autonomy is built from canvases, which the user must wire.
- Predictable: medium. Canvases are configurable graphs; many moving parts.
- Simple: weak. Postgres + RabbitMQ + workers + fleet manager + runners + enterprise code.
- Clean: mixed; strong written rules, very large surface (50 integrations).

## Caveat
The factory is flagged experimental inside a much larger product. This also resembles agent-board V1's sprawl problem (tickets, kanban, factory in one deployable).

---

# Deeper read (second pass)

Additionally read: `pkg/workers/node_queue_worker.go` (start loop and consumers), the top 330 lines of `node_executor.go` (`LockAndProcessNodeExecution`), `run_finalizer.go` start and sweep loops, row-lock usage across `pkg/models`, `docs/design/factory.md` in full. Not read: the action execution bodies, integration components (280k lines), billing, RBAC, UI. Small fraction of the repo.

## Execution model as implemented
- **Queue items and node executions are rows.** RabbitMQ messages (`canvas.queue_item_created`, `execution_finished`) wake the node queue worker, which processes the ready node under a semaphore of 25 and a DB lock (`LockAndProcessNode`).
- **Message loss is tolerated by design.** The node queue worker has a one-minute poll "in case RabbitMQ is not working" that lists ready nodes from the DB. The run finalizer sweeps started and cancelling runs every 5 minutes (batch limit 100). The runner task scheduler rescans per organization. So RabbitMQ is an accelerator, Postgres is the truth.
- **Effects are collected during the transaction and published after commit.** `LockAndProcessNodeExecution` accumulates new events, pending runs, factory work-order updates, pull-request records, notifications and analytics in closures, and publishes them after the transaction commits ("so no email is sent for rolled-back work"). This avoids phantom notifications, but it is not a transactional outbox: a crash between commit and publish loses the message, which the sweeps then repair.
- **Row locking.** `FOR UPDATE SKIP LOCKED` is used for runner tasks, canvas events, factory rows and catalog sync; organization-level locks serialize scheduling per tenant.
- **Failure classification and deadlock handling** exist in the executor (`classifyProcessError`, `isDeadlockError`), with metrics labelled by outcome and reason (`locked`, `deadlock`, `not_found`, `action_error`, `internal`).
- **Cancellation is a state, drained by a sweep** (`DrainForCancellation`, then finalize).
- **Factory step failure surfaces on the step.** A hosted-credit failure writes its reason to the factory step so the task shows why it did not run.

## What this tells V2
- The "events for speed, sweeps for correctness, DB as truth" combination is the most transferable idea. It also means every state must be derivable from rows, which fits a TLA+ model.
- Cost: Postgres, RabbitMQ, many worker types, fleet manager, runners. For a small team that is more infrastructure than the problem needs.
- Many mutable side effects inside one large transaction function (the executor collects ten kinds of pending effect) is the opposite of "simply architected".
