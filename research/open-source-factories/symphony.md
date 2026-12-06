# OpenAI Symphony — Code Study

**Repo:** https://github.com/openai/symphony (Apache-2.0). The repo is deliberately spec-first: the README's "Option 1" is *tell your own coding agent to implement SPEC.md*; the Elixir code is labelled an "experimental reference implementation" and a "low-key engineering preview for trusted environments." Studied by reading text only; nothing executed.

## Size

| Measure | Value |
|---|---|
| Files | 132 total |
| Spec/docs | SPEC.md **2,312 lines**; all Markdown 4,699 lines (incl. a 329-line reference `WORKFLOW.md`, 405-line setup README) |
| Elixir production (`elixir/lib`) | **13,070 LOC** |
| Elixir tests (`elixir/test`) | **15,275 LOC** — more test than production; 25 test files, ~299 test cases |
| Largest files | `orchestrator.ex` 1,990 · `status_dashboard.ex` 1,941 · `codex/app_server.ex` 1,071 · `workspace.ex` 595 |
| Dependencies | 14 in `mix.exs` (Phoenix/LiveView, Bandit, Req, Jason, YAML, Solid templating, Ecto used schema-only) — notably **no database driver**: no persistent orchestrator DB by design |

The reference implementation is also a superset of the spec: adapters for Linear, GitHub, GitLab, Jira and Asana (~650 LOC each), an SSH worker module, and a Phoenix LiveView dashboard the spec calls a non-goal.

## Architecture map

- **Control loop.** A single Elixir `GenServer` (`orchestrator.ex`) is the *only* mutator of scheduling state. Every poll tick (default 5s in the reference `WORKFLOW.md`): reconcile active runs → validate config → fetch candidate issues in active states → dispatch until the concurrency cap (default 10) is hit. Workers run as supervised tasks (`AgentRuntimeSupervisor`, `:one_for_all` over a Task.Supervisor + the orchestrator) and report outcomes back as messages; the orchestrator converts them into explicit state transitions.
- **Issue claim states** (internal, distinct from tracker states): Unclaimed / Claimed / Running / RetryQueued / Released (SPEC §7.1). Run attempts have 11 named phases ending in distinct terminals — Succeeded / Failed / TimedOut / Stalled / CanceledByReconciliation — because retry logic differs per reason.
- **Tracker polling.** One adapter contract (SPEC §11): fetch candidates, fetch states by ID, fetch terminal issues. The tracker is the source of truth; the orchestrator keeps no durable state. Candidate rules: active state, not already claimed/running, blockers resolved, sorted by priority then age.
- **Workspace isolation.** One deterministic directory per issue under a configured root, *preserved across runs* (so retries resume prior work), populated by an `after_create` hook (e.g. `git clone`), guarded by `path_safety.ex` (workspace must stay under root; agent cwd is never the source repo). Terminal-state workspaces are deleted at startup, on reconciliation, and on retry refresh.
- **Agent lifecycle.** The runner spawns `codex app-server` as a subprocess *inside* the workspace, streams turn events (session/turn IDs, token usage, rate limits) to the orchestrator, and after each completed turn re-checks the tracker: if the issue is still active it starts another turn on the same live thread (up to `agent.max_turns`, default 20). Stall detection kills any run silent longer than `codex.stall_timeout_ms`.
- **Failure recovery.** Normal exit → 1s continuation retry (re-check eligibility). Abnormal exit → exponential backoff `min(10s·2^(n-1), 5m cap)`. On retry, the issue is re-fetched: gone → release claim; terminal → clean workspace + release; still active → re-dispatch or requeue. **Process restart loses everything in memory by design** (SPEC §14.3): recovery is startup terminal-workspace cleanup + fresh polling + workspace reuse. Nothing is restored because nothing needs to be.
- **Proof-of-work and the human's position.** This is the crucial split: the orchestrator enforces *nothing* about quality. Validation, CI polling, PR-feedback sweeps, PR creation, and landing live entirely in the **policy layer** — the 329-line `WORKFLOW.md` prompt protocol the agent follows (reproduce first → workpad comment as progress record → poll PR checks/feedback → move issue to `Human Review`; a human approves; on `Merging` the agent runs a `land` skill loop, never raw `gh pr merge`; then `Done`). Tracker writes are done by the agent through provider-native tools with host-injected credentials the child process never sees raw.

## Against the V2 criteria

**Strengths**
- *Resilient — by subtraction.* No DB, no durable scheduler state, idempotent re-derivation from tracker + filesystem each tick. Any crash degrades to "restart and re-poll." Failure classes and per-class recovery are enumerated in SPEC §14 instead of discovered in production.
- *Self-operating.* Bounded concurrency, stall kill, backoff retries, reconciliation that stops runs whose issue left an active state — the loop runs unattended and self-corrects drift between its view and the tracker's.
- *Predictable.* One serialized state authority; explicit state machines for claims and attempts; dispatch preflight validation; config hot-reload from `WORKFLOW.md` with validation errors surfaced, not swallowed.
- *Clean.* 13k LOC of production Elixir, tests outweigh code, spec and implementation kept in sync by repo rule (`AGENTS.md`: spec changes ride with behaviour changes; `specs.check` mix task exists).

**Weaknesses / gaps**
- *The merge gate is prose.* Exactly V1's disease, one level down: proof-of-work, validation and safe landing are a prompt protocol. A confused agent can move an issue to Human Review unvalidated, and the orchestrator cannot tell. There is no equivalent of V1's trial-merge + full-suite execution gate anywhere in the system.
- *Trust posture is wide open by default.* Reference config runs `approval_policy: never`, workspace-write sandbox **with network access**, and the spec explicitly declines to mandate any sandbox/approval posture (§15.1 "trusted environments"). No tiering, no path-based risk classification — every issue gets the same blast radius.
- *Single-vendor execution.* The runner protocol is defined as "whatever the targeted Codex app-server version does" — the spec defers its own core protocol to OpenAI's, so the orchestrator is portable but the worker is not.
- *In-memory means blind spots.* Restart loses retry timers, token totals and session history; observability (LiveView dashboard, token accounting) is best-effort and explicitly non-durable. There is no audit ledger of what the factory did — the tracker comments are the only record, and the agent writes those itself.
- *Spec/implementation drift already.* 2,312 lines of spec vs. five tracker adapters, SSH execution and a dashboard the spec calls non-goals — the "superset" is growing faster than the spec's normative core.

## 3 most steal-worthy ideas

1. **Stateless reconciler: the tracker is the database.** V2's dispatcher should hold no durable scheduling state of its own — each tick re-derives "what should be running" from the board + filesystem, so restart recovery is a non-event and there is no second state system to diverge (the direct cure for V1's five overlapping status systems and its wedged tick).
2. **The claim/attempt state machines with distinct terminal reasons.** Unclaimed/Claimed/Running/RetryQueued/Released, and Succeeded vs TimedOut vs Stalled vs CanceledByReconciliation, with retry policy keyed to the reason — plus stall detection (silence > timeout → kill → retry) and the 1-second continuation re-check after a clean exit. This is the leased-ask machinery generalised into one small, explicit machine.
3. **Policy/mechanism separation via a versioned in-repo workflow contract** — typed front-matter config (poll cadence, concurrency, states, hooks) hot-reloaded and validated before dispatch, with all team-specific behaviour in the prompt body. Steal the split, not the trust: keep V2's execution merge gate in the mechanism layer where Symphony leaves it in prose.
