# OpenHands — Platform Study

**Repos:** The project has split. The old URL (All-Hands-AI/OpenHands) now redirects to **github.com/OpenHands/OpenHands**, which since mid-2026 is only **Agent Canvas** — a React/TypeScript frontend + local-stack launcher. The agent itself lives in **github.com/OpenHands/software-agent-sdk** (Python SDK + Agent Server, MIT), automations in **github.com/OpenHands/automation** (beta), skills in **OpenHands/extensions**. Note on method: the shallow/sparse clone landed, but a runtime security flag on the cloned content barred executing or expanding it, so the SDK/automation layers below are from the repos' own docs/READMEs and two independent source-level studies, not a local line-count pass.

## Size

- **Canvas repo:** ~162k lines TypeScript; 95k★ / 13k forks; the old V0 Python monolith was deleted from it in 2026.
- **software-agent-sdk:** ~130k lines Python across 4 packages (`openhands-sdk`, `openhands-tools`, `openhands-workspace`, `openhands-agent-server`) + a TypeScript client; 3,224 commits, 122 releases since Oct 2025, ~3.6M PyPI downloads/month. Largest components: the SDK core (agent/conversation/event/LLM), the tools package, and a notably large security-analyzer stack (~5,700 lines).
- **automation:** small FastAPI service (scheduler + dispatcher + SQLAlchemy models, Postgres/SQLite, Alembic) — hundreds of commits, explicitly beta.
- **Tests:** substantial pytest suites in SDK and automation repos; the source-level study verified subsets passing (242 + 106 + 78). Exact totals not verified.

## Architecture map

- **Event-sourced core (the signature design).** A conversation is an append-only log of immutable, typed events — one JSON file per event — plus a tiny mutable `base_state.json`. The `Agent` is a *frozen Pydantic config*; its `step()` reads a derived `View` of the log and emits new events via callback. `LocalConversation` owns the run loop, a FIFO lock, and the status machine. Context is a projection, not a buffer.
- **Condensation as an event.** Overflow doesn't delete history: a `Condensation` event is appended carrying forgotten event ids + a summary; cut points never split a tool call from its result. Errors are also observations — bad tool calls, schema errors, stuck states become events the model reads and self-corrects; a `StuckDetector` watches for loops.
- **Workspaces/sandboxes.** Five backends behind one interface: local process, Docker, Apptainer (rootless/HPC), a Kubernetes pod, and a remote API workspace. The same `Conversation(...)` call returns a local or remote conversation depending on workspace type.
- **Agent Server.** REST/WebSocket server running the same `LocalConversation` per conversation (optionally one Docker container each), streaming events to Canvas. This is the scale-out unit: dispatch = create conversations via API.
- **Security layer.** Every proposed action batch gets a risk verdict from an ensemble of five analyzers (regex signatures, tree-sitter shell policy rails, LLM self-annotation, a judge LLM, an external API) that composes fail-closed (worst concrete risk wins) — and the verdict is *persisted as an event* whether or not the confirmation policy acts on it.
- **Factory layer is thin and separate.** The `automation` service owns cron/webhook triggers, run history and dispatch into the Agent Server; GitHub-workflow examples (issue→conversation→PR) ship in the SDK's examples. Microagents of V0 became **skills** (AgentSkills format, trigger-loaded, public marketplace in `extensions`).

## Judged against the V2 criteria

**Strengths**
- *Resilient (run level):* event sourcing gives replay, crash recovery and deterministic state reconstruction for free; a conversation *is* its log. Condensation-by-append means long runs degrade gracefully instead of dying at the context wall.
- *Clean separation:* SDK / Agent Server / Canvas / automation have explicit, documented repo boundaries with a one-way dependency direction (contract → TS client → UI). The stateless-agent/stateful-log split is genuinely elegant.
- *Predictable plumbing:* typed events, one reporting path, fail-closed security composition, risk verdicts recorded even when unused — auditability V1 never had for its prose verdicts.

**Weaknesses / gaps**
- *It is a platform, not a factory.* There is no ticket lifecycle state machine, no review/merge gate, no tiering, no promotion train. The ticket→merged-PR loop Leo cares about is an *example workflow* plus a small beta cron/webhook dispatcher — intake scoring, leased review, merge evidence are all things you'd build yourself on top.
- *Predictability stops at the run boundary.* Inside a conversation everything is LLM-driven; the ensemble risk stack even runs *other vendors' agents with their permission systems bypassed* and auto-approves residuals — the opposite of V1's hard-won "execution, not judgment, is the gate."
- *Not simple.* Four repos, five workspace backends, a 5-analyzer security stack, and (per its own Helm chart) an unauthenticated, single-tenant Canvas where agents are comingled — serious surface for a 2–3-person team to adopt wholesale.
- *Self-operating is aspirational:* the automation service is beta, months old, and owns only scheduling/dispatch — no reconciler that replaces dead workers, no budgets, no failover chains.

## 3 most steal-worthy ideas

1. **Event-sourced run state.** Make each job's state an append-only log of typed events with state as a projection. V2 gets crash recovery, replay-for-debugging, and a complete audit trail from one mechanism — replacing V1's five overlapping status tables and its self-reported `MERGED` string (the run's outcome becomes a fact in the log, verifiable against GitHub).
2. **Condensation as data, not deletion.** When a long build/review run hits its context limit, append a summary event and continue from the projection instead of killing the session at a timeout — the direct cure for V1's 70-minute review jobs dying with no verdict.
3. **Record the risk verdict even when nothing acts on it.** OpenHands persists its security analysis as an event regardless of policy. Applied to V2: the tier classifier's reasoning for every PR (files → tier → required gates) should be a durable, queryable record at decision time — so "why was this allowed to merge?" is always answerable after the fact, even for auto-approved low-risk work.
