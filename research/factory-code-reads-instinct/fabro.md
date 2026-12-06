# Fabro (fabro-sh/fabro)

Source read: shallow clone of `main` on Dec 5 2026. Rust, MIT. Read: README, AGENTS.md, `docs/internal/*` (run-finalization, events-strategy, parallel-strategy, server-secrets-strategy, migrations-strategy, panic-policy), crate layout, `fabro-petri` lib docs, `fabro-tracker` and `fabro-automation` entry points. Not read: most of the 68k-line `fabro-server`, the web app, sandbox providers in depth, the Petri engine itself (separate repo `lithoscomputer/petri`).

## What it is
A server plus one worker process per run. A run executes a workflow defined as a Graphviz DOT graph (branching, loops, parallel fan-out, human gates). Agents, shell commands and prompts are nodes. Humans appear as explicit gate nodes.

## Architecture
- **Server + per-run worker.** "Fabro always runs as a server process plus one worker process per run. There is no CLI-local run execution" (server-secrets-strategy). The CLI is a client of the server API.
- **Engine is external: Petri.** Workflows run on Petri (`lithoscomputer/petri`, pinned by git branch). Only the `fabro-petri` crate touches it, so an engine bump is a change in one crate. Petri owns the durable run result and a single-writer lease per run (the worker takes the lease through the server's `/api/v1/runs/{id}/petri/*` endpoints).
- **Two append-only logs per run.** Petri's records (execution facts) and platform records (facts Fabro knows: lifecycle, PR created, who answered a question). A projector folds both into a `RunProjection` and assigns `stream_seq`. The public event API is one ordered stream with a resumable cursor. Rule: "If something must be visible after a reattach, it has to be a record, not a log line."
- **Required finalization.** Every run declares finalization (checkpoint, final diff, push, PR create/reconcile). The coordinator awaits it before committing `run.finished`. A run with all stages green stays "active without a conclusion" until publication resolves. A failed checkpoint rejects with `checkpoint_failed`, a failed publish with `publish_failed`. Finalization may be called again after a crash, so it must be idempotent; the docs say they do not guarantee external-effect dedup after every crash.
- **Git checkpointing.** Every stage commits code and execution metadata to a `fabro/run/<id>` branch and pushes after each checkpoint. Resume, fork and revert are built on that.
- **Sandboxes.** Docker by default, plus Daytona cloud VMs and host. Workspace checkout is done by Fabro hooks with a read-only token minted from server credentials, not by the sandbox driver.
- **Parallelism.** Fan-out nodes (`shape=component`) run branches concurrently on one shared checkout and sandbox, `max_parallel` default 4, always wait for every branch (no early-success join), `for_each` capped at 1000 items, context forked per branch.
- **Model routing.** CSS-like stylesheets map nodes/classes to models, with fallback chains.
- **Automations.** Schedule and API triggers start runs from a Git-hosted workflow source (`fabro-automation`). Trackers: GitHub and Linear.
- **Storage.** SQLite (`fabro-store`, `fabro-db` migrations), blob store for large stage outputs (`blob://sha256/...`).

## Design decisions worth noting
1. **Process as a reviewable graph, not as prompts.** The factory's behavior lives in versioned DOT files.
2. **Engine/product split with one adapter crate.**
3. **Durable event log is the product surface** (CLI, web, Slack all read the same stream).
4. **Strict stored-format policy.** Coordinator format 9 cannot resume format-8 logs; they refuse rather than rewrite history. Operators keep the old binary for old runs.
5. **Written engineering policies**: no panics on input paths, `set_var` banned by clippy, test helpers feature-gated, migrations need a removal deadline, OpenAPI is the wire source of truth.
6. **Secrets by process.** Bootstrap secrets from env/`server.env` only; integration secrets vault-only; workflow secrets via `{{ secrets.NAME }}`, masked in every record.

## Against the V2 criteria
- Resilient: strong. Lease, records-as-truth, required finalization, resume/fork.
- Self-operating: medium. Automations and queued runs exist; no evidence read of automatic triage/merge policy.
- Predictable: strong. Deterministic graph; LLM only inside nodes.
- Simple: weak-to-medium. about 190k lines of Rust across many crates, an external engine, a web app.
- Clean: strong written discipline.

## Caveat
It is a run engine with human gates. I did not find a backlog/merge-queue model. Maturity of Petri is unverified.

---

# Deeper read (second pass, core control paths)

Additionally read in full or in large part: `docs/public/core-concepts/how-fabro-works.mdx`, `docs/public/execution/failures.mdx`, `fabro-petri/src/recovery.rs`, `fabro-petri/src/admission.rs`, the header docs of `fabro-server/src/petri_runs.rs` (1,235 lines), `pull_request_supervisor.rs`, `worker_runtime.rs`. Still not read: the Petri engine, the agent/LLM tool loop, sandbox provider code, the React app, most handlers in `fabro-server`. That is a small fraction of ~190k lines. This is a read of the control plane, not an audit.

## How a run actually executes
1. **Create time = admission.** The workflow bundle plus inputs go to Petri's `Runtime::check`, which compiles, lints and pins models. The admitted root graph and pre-lowered child graphs are serialized to the blob store and named on the run spec by blob hash and Petri content digest. "What `Runtime::check` admitted is what the run executes and resumes from." Loading verifies the digest, so a blob that decodes to a different graph is refused. Consequence: editing a workflow file after a run starts cannot change that run.
2. **Scheduler launches a worker process** (`fabro run __run-worker`) with a per-run token. `WorkerRuntime` trait: start, request_stop, force_stop, is_alive. The worker executes the graph through `fabro_petri::engine` over an HTTP run store (so the worker has no direct DB access) and appends lifecycle events (`run.starting`, `run.running`, `run.completed` or `run.failed`).
3. **Server holds the worker's lease** for as long as the worker lives. Another live owner is refused.
4. **Server restart.** `reconcile_on_startup` hands any run the previous server left in flight back to a worker in resume mode, but only after the recovery protocol (below) has brought every live workspace to the snapshot its durable state names, or reports the run failed.
5. **Store failure is not run failure.** If a store write fails under a worker, it exits `EX_TEMPFAIL` and records no end; the server resumes it, at most `MAX_STORE_INTERRUPTIONS` times. "A failed store write ends the run's lifetime and not the run."

## Recovery protocol (recovery.rs)
Three outcomes: `Start` (store never held the run), `Resume` (with per-workspace target snapshots), `Failed` (reason). Planner: a live execution is one whose log records no exit (`incomplete`). For each, find the last finished firing, look up the recorded checkpoint SHA, and the workspace is reset to that SHA. A run with a failed checkpoint is reported failed. A workspace that is gone is never rebuilt; explicit forks refetch from GitHub. The decision is computed first (`plan`), touched later (`recover`), so planning is side-effect free and testable. Git work is deferred to the worker, which holds the acquired workspace.

## Failure model (public docs)
Six classes: `transient_infra`, `deterministic`, `budget_exhausted`, `compilation_loop` (reserved), `canceled`, `structural` (reserved). Class is written to context so edges can route on it. Retry with exponential backoff; failure signatures tracked to abort repeated loops; **goal gates** (`goal_gate=true` nodes must succeed even if execution reaches exit); **human gates fail closed** (no answer is a failure, not approval); `on_failure` = route (compat default), exit, or succeed, per graph or per node.

## Async side effects are durable requests
Pull-request creation: `POST /runs/{id}/pull_request` records `pull_request.creation_requested` and returns 202. A supervisor scans every 30 s (so it finds pending creations after a restart), runs them in a pool of 4 with a 10-minute timeout, and records a durable success or failure. After 3 worker attempts that could not even record a failure it stops retrying, "without a cap, such a run would re-run the whole attempt, including the LLM call, on every scan." A small but clean outbox pattern.

## What this tells V2
- The strongest idea is **admit once, pin by digest, run from records**. It removes drift between "the workflow we reviewed" and "the workflow that ran".
- Per-run worker process plus HTTP store gives isolation and crash containment, at the cost of a lease protocol and a recovery planner.
- It still leans on an external engine (Petri) whose internals I did not read.
- Weakness for a small team: the surface is huge (auth and OAuth, vault, Slack, MCP, DuckDB insights, web app).
