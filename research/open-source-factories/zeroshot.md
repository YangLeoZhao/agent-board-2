# zeroshot (The Open Engine) — Factory Study

**Repo:** https://github.com/the-open-engine/zeroshot (MIT, © 2026 The Open Engine Company). Studied by cloning shallow and reading text only — no repo code was executed. Very young: npm-distributed, `package.json` version `0.0.0-development`.

## Size

| Measure | Value |
|---|---|
| Files | 2,534 |
| Rust | 522,174 LOC total; files under test paths ≈312k of it → production ≈210k |
| Rust tests | 5,541 test functions (126 dedicated test files plus inline `tests.rs`) |
| TypeScript/TSX | ~52,800 LOC (React UI) |
| Python | ~15,600 LOC (SDK, scripts) |
| Crates | Main `zeroshot` crate + 4 cluster crates (protocol/server/client/testkit) |
| Dependencies | 366 packages in Cargo.lock (tokio, rusqlite, reqwest, keyring — hand-rolled HTTP, no web framework) |
| Largest files | ~1,500 lines, and almost all are `tests.rs` — no monster production files |

## Architecture map

- **The factory is a typed graph program** (JSON, profile `openengine.graph.full/v1`). Node kinds: agent `step`, script step, agent `verifier`, **script verifier** (a program you own returns routing signals), issue node, ask-a-person, wait, `par` (join by all/any/quorum/first), `map`, `loop`, `choice`, `succeed`/`fail` terminals. Every structural node declares a typed state record; bindings copy state in and out. **Admission validates the whole graph before a run** — JSON shape, data flow, runtime coverage, and loop termination (`--validate-only`).
- **The loop:** worker → two verifiers in parallel (acceptance review + code review in the guide; the built-in `software-change` adds an end-to-end test, then PR → CI → merge) → rejection routes both diagnostics back into state feedback fields and the worker runs again → loop `until` both verdicts are `accepted`, capped by `maxIterations` (4 in the guide) → a `choice` turns the loop's `converged`/`exhausted` control into `succeed` or a named `fail` (`review_attempts_exhausted`). Agents cannot add steps or raise retry limits.
- **Validator independence is a declared session scope:** the worker binds `node_instance` (one persistent conversation across passes); verifiers bind `execution` — a *fresh session every pass* that never sees earlier passes. Per-node "lanes" let reviewers run a different harness/provider/model than the worker (shipped example: Codex worker, Claude Code reviewers). What verifiers check is **model judgment** for agent verifiers, **execution** for script verifiers and CI. One honest gap, in their own words: "zeroshot tells verifiers not to edit the material under review; that is an instruction, not a filesystem boundary" — and parallel agents share one workspace.
- **The engine, not the worker, delivers:** the graph opens the PR only after reviews + e2e pass; delivery waits on real CI and required checks and "cannot override them." A caller-owned **delivery-check executable** is consulted at publish/published/review/merge with the exact head + tree JSON, returning `accepted`/`pending`/`repair`/`refused`.
- **State & failure:** each run has a SQLite ledger; the controller survives client disconnect; checkpoints retain graph progress for resume (in-place runs cannot restore earlier file contents — documented). A `fault` module defines a real taxonomy (fault code → retry disposition, severity, user action). Agent crash/timeout/malformed output fails the run `unhandled` with node + error code in hand-built graphs; the built-in template carries more recovery paths. After the graph finishes, a **postmortem** agent distills lessons into Active Memory for later runs — workers cannot write memory directly.
- **Human gates:** ask-a-person nodes suspend a branch (the whole run checkpoints and suspends when all branches block), answered via an inbox CLI with request IDs and deadlines; `--pr` delivery leaves merging to the human, `--ship` merges under repo policy and is blocked by required approval.
- **Intake:** `--task-from` pulls Jira Cloud / Linear / GitHub issues; source adapters for GitHub and GitLab are in-tree.

## Against the V2 criteria

**Predictable — the strongest of any factory studied so far.** The workflow is a validated typed program, not prose: routes and conditions are structured data, loops are bounded with distinct converged/exhausted terminals, and admission proves termination before anything runs.

**Resilient — good.** Durable ledger, checkpoint/resume, typed fault taxonomy with retry dispositions, delivery re-validated at four stages on the exact candidate. Weaker: in-place workspaces have no file restore, and outside the built-in template a single agent crash is terminal.

**Self-operating — mostly.** A run proceeds unattended to a terminal verdict, handles PR feedback and CI waits, and suspends cleanly on human questions. But it is local-first (your CLI subscriptions, your machine); the hosted/cluster side is the vendor's platform, and there is no ticket-fleet scheduler in evidence.

**Simple — no.** ~210k production Rust lines, and **two engine generations coexist in one tree** (`full_v1_reducer` alongside ~25 `native_v2_*` modules) — a rewrite in flight, with the naming scar tissue to prove it. Graph JSON is verbose: the state record is redeclared at every structural node.

**Clean — disciplined, with the duality smell.** File sizes capped ~1.5k, test mass rivalling production code, and docs that name their own limits (verifier non-editing, Docker targets "operator-trusted"). Against that: v1/v2 overlap everywhere and a 2026 copyright — this codebase has not yet survived a year of contact with users.

## 3 most steal-worthy ideas

1. **Session scope as the independence mechanism.** Reviewer freshness isn't a prompt convention — it's a binding (`execution` = fresh session per pass; `node_instance` = persistent worker) enforced by the engine, with per-node vendor lanes for cross-family review. V2 should declare this in the job spec the same way.
2. **The caller-owned delivery-check executable.** One typed JSON protocol (`accepted`/`pending`/`repair`/`refused`, with a public-safe reason) consulted at publish, published, review, and merge on the exact head + tree — a deterministic, user-owned execution gate that composes with the forge's required checks instead of replacing them.
3. **Admission-time graph validation with named terminal failures.** Data flow, runtime coverage, and loop termination are proven statically before a run starts, and a loop that can't converge ends as a typed `exhausted` result with a reason — failures are data with a taxonomy (retry disposition, severity, user action), never silent stalls.
