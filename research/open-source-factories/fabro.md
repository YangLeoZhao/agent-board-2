# Fabro — Factory Study

**Repo:** https://github.com/fabro-sh/fabro (MIT). Created 2026-03-13; HEAD `0f2e34c` (Dec 4, 2026). 5,670 commits, 1,954 stars, 217 forks, 164 releases, version `0.423.0-nightly.0`. Studied by reading code/docs only; nothing was built or executed.

## Size

| Measure | Value |
|---|---|
| Files (excl. .git) | 2,694 |
| Rust | 302,787 LOC total; ~211,900 production (excl. tests) |
| TypeScript/TSX | ~103,800 LOC (React SPA + marketing site) |
| Crates | ~43 workspace members (4 apps, 20 `lib/components`, 19 `lib/foundation`) |
| Tests | 283 Rust test files, 4,179 test functions; insta snapshots; fake-server "twin" e2e harness |
| Dependencies | 793 packages in Cargo.lock (tokio, axum, sqlx/SQLite, reqwest…) |
| Largest files | `fabro-server/src/server/tests.rs` 11,073; `server.rs` 4,575; `fabro-cli/.../install.rs` 3,815 |
| Workflows/docs | 104 `.fabro` files; 229 `.mdx` doc pages |

## Architecture map

- **Definition:** a DOT `digraph`. Node `shape` selects the handler: `Mdiamond` start, `Msquare` exit, `box` agent (multi-turn LLM), `tab` prompt, `diamond` conditional, `hexagon` human gate, `component` parallel/fan-in, `parallelogram` shell command, plus sub-workflows. Parse pipeline: DOT → AST → transforms (variable expansion, model stylesheet, preamble injection) → validation with diagnostics → execution.
- **Engine:** not in this repo. Execution is **Petri** (Petri-net engine, `lithoscomputer/petri`) and the agent loop is **Pebble** (`lithoscomputer/pebble`), both git dependencies tracking `main`, pinned to one shared rev (workspace `Cargo.toml:94-121`). Only `fabro-petri` (23.5k LOC) imports Petri; it holds the adapters, an event-projection layer (`projector/`, `projection/`) that folds run events into status, and a SQLite run store with worker leases (`run_store.rs`).
- **Checkpoints/state:** after each stage, the run's workspace is committed to branch `fabro/run/<id>` with trailers (`Fabro-Run`, `Fabro-Execution`, `Fabro-Firing`, `Fabro-Attempt`; `fabro-petri/src/checkpoint.rs`) and pushed. No server-side snapshot repo exists. `fabro-workflow` adds run fork/rewind/retry and the PR pipeline (`pull_request.rs`, 1,668 LOC).
- **Human gates:** `hexagon` nodes with typed questions (`question_type`: yes_no, confirmation, multiple_choice, multi_select, freeform — see `.fabro/workflows/interview/workflow.fabro`); answers land in context keys `human.gate.<node>.answer`; routing is by edge labels (`[Y] Yes`). Implemented in `fabro-petri/src/interview.rs` + `fabro-interview`.
- **Sandboxes:** local, Docker (default), SSH, Daytona. Petri creates the sandbox and records provider/id/workdir on the run; the server reaches in for exec/files/pty (`server/src/sandbox_access.rs`).
- **Failures/loops:** per-node `max_retries`, graph-level `default_max_retries` + `retry_target`/`fallback_retry_target`; verify→diamond→retry loops are explicit graph edges (`.fabro/workflows/card-game/workflow.fabro`). Publication retries the push, then fails the run terminally as `publish_failed`.
- **Model routing:** CSS-like `model_stylesheet` with specificity `#id` > `.class` > `shape` > `*`; `fabro-llm` is a unified Anthropic/OpenAI/Gemini/OpenAI-compatible client whose fallback chains are compiled at validation time (`fabro-llm/src/selection.rs`).

## Against the V2 criteria

**Resilient — mostly well.** Per-stage git checkpoints with structured trailers, pushed incrementally; checkpoint failure is a named terminal class (`checkpoint_failed`), not silent corruption; fork fetches the source run's branch; run store is lease-based. **Poorly:** ordinary resume *requires the retained workspace* (their own AGENTS.md) — lose the sandbox and checkpoints alone can't resume you; run-level retry is a fresh execution from the saved spec, not mid-graph recovery.

**Self-operating — well, with a caveat.** Server mode queues runs 24/7, scheduled automations (`fabro-automation`, croner), Slack and MCP surfaces, automatic per-run retrospectives. **Poorly:** human gates wait indefinitely — no timeout/escalation in evidence; `publish_failed` is terminal and needs a human; laptop-hosted runs pause when the laptop sleeps (documented).

**Predictable — the design's core strength, one soft spot.** Control flow is a deterministic, parse-validated graph; agents are nondeterministic only *inside* a node. **Poorly:** diamonds route on `condition="outcome=succeeded"` read from a `status.json` the agent itself writes (see card-game example) — the gate trusts an LLM-authored file; unconditioned "Fallback" edges can silently mask failures; model fallback chains add provider-dependent variance.

**Simple — distribution yes, system no.** One Rust binary, zero runtime deps, and the DOT language itself is tiny (examples run 20–200 lines). But the system is ~212k production Rust LOC + ~104k TS across 43 crates plus *two external engines* you must also understand. Nobody would call this a simple architecture.

**Clean — unusually disciplined, with scale smells.** Only 9 TODO/FIXME in all Rust (0 in the engine crates), clippy `-D warnings`, glob imports banned, test helpers feature-gated out of production builds, and a twin harness (fake GitHub/OpenAI servers as a workspace member) for e2e. **Poorly:** monster files (11k-line test file, 4.6k-line `server.rs`); their own AGENTS.md has to police a recurring generated-vs-handwritten type-drift smell; pre-1.0 nightly versioning with ~21 commits/day is churn, not stability.

## 3 steal-worthy ideas

1. **The pipeline as a validated DOT graph.** Ticket→plan→approve→build→verify→PR as one diffable, parse-checked file; node type = shape; loops and retries are explicit edges, not engine magic. Steal the shape — but make stage outcomes a typed artifact the *engine* records, not a `status.json` the agent writes about itself.
2. **Git checkpointing per stage with structured trailers.** Every stage commits code + execution metadata to a per-run branch and pushes immediately. Recovery, audit, revert, and fork all collapse into ordinary git operations — no bespoke state store to rebuild or reconcile.
3. **CSS-specificity model routing with compiled fallback chains.** One declarative stylesheet decides which model runs each stage (`*` cheap default, `.coding` frontier, `#review` cross-provider), resolved and validated before the run starts. Cost/quality routing becomes a one-line, reviewable change instead of scattered config.
