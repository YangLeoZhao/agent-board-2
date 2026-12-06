# Open SWE — Code Study

**Repo:** https://github.com/langchain-ai/open-swe (MIT). Major caveat: this is no longer the small 2025 Open SWE framework. It has been rebuilt as **"Robin"** — LangChain's production internal factory, HEAD dated 2026-12-06, explicitly "not accepting issues or external contributions." Worse for adopters: the actual agent loop now runs on **Managed Deep Agents**, LangChain's hosted service — the repo's own `langgraph.json` graphs (`openswe/graphs/agent.py`, `reviewer.py`) are 6-line stubs pointing at a read-only graph "for reads of threads from before Managed Deep Agents." What is open is the control plane around a closed runtime.

## Size

| Measure | Value |
|---|---|
| Files | 3,334 |
| Python | 1,508 files, ~354k LOC total: ~207k production + ~148k tests (478 test files) |
| TypeScript/TSX | ~966 files, ~180k LOC (dashboard UI, desktop, mobile) |
| Largest files | `openswe/merge_queue/store.py` 2,849 · `openswe/github/webhook.py` 2,492 · `openswe/reviewer.py` 1,183 · `openswe/baby_sit.py` 834; tests to 4,165 |
| Key deps | `deepagents==0.7.44`, `managed-deepagents`, LangGraph/LangChain, FastAPI, SQLAlchemy async + Alembic, slack-sdk, croniter; Anthropic/OpenAI/Fireworks/Google model providers |
| Extra surfaces | `mda/` (a second full sub-project), `evals/` (reviewer, terminal-bench, trajectory evals), plugins, bridge-client, CLI |

## Architecture map

- **Agent model:** no in-repo planner/programmer graph anymore. One Deep Agents harness (planning, filesystem, shell, skills, subagents) runs remotely via Managed Deep Agents; this repo dispatches runs and prepares their context. Follow-up messages reuse the thread's context *and its persistent per-thread sandbox*; independent threads run in parallel.
- **Dispatch:** `openswe/dispatch.py` is a single durable contract behind every trigger — `multitask_strategy="interrupt"` (a follow-up halts the active run, checkpoints preserve progress), `durability="async"` (checkpoint every step), and a completion webhook so "every run ends with a signal even if the agent died."
- **Triggers & dedup:** GitHub webhooks (`openswe/github/webhook.py`, 2,492 lines: issue comments, `pull_request_review`, review comments, CI events), Slack app, Linear (mention/delegate to the Robin app), dashboard, schedules (croniter). Exactly-once is a real mechanism: `openswe/event_claims.py` — a Postgres claim table where the first claim on `(scope, key)` wins, failed handlers release the claim for redelivery, claims lapse by TTL, and a 5-minute purge job bounds the table. Also used as short-lived mutexes.
- **Review feedback loop:** review comments/reviews on the PR re-enter the same thread as follow-ups (interrupt-and-resume), so the agent addresses feedback with full history and the same sandbox.
- **Reviewer:** a separate run type (`openswe/reviewer.py`) with deterministic prep — clone/checkout done by code, unified diff and the exact set of in-diff (file, line) tuples computed and passed via config so the `add_finding` tool validates at creation time, not publish time. Tool set is findings-only (`add_finding`/`update_finding`/`publish_review`); no commit/push tools exist in its world. A `review_scout` graph and learned repo-specific review preferences feed it.
- **Sandboxes:** persistent per-thread Linux sandboxes (LangSmith default, other providers/local configurable), global setup scripts + prebuilt images; an unreachable sandbox is **not silently replaced** — a circuit-breaker middleware (`middleware/sandbox_circuit_breaker.py`) notifies the user on the channel they triggered from.
- **State/checkpointing:** LangGraph checkpointer with TTL (30-day default, hourly sweep in `langgraph.json`); Postgres (SQLAlchemy/Alembic) for claims, tasks, merge queue, human-review requests, audit logs.
- **Failure handling:** `openswe/reconcile.py` is a reconciler — it scans busy threads and cancels runs stuck in `pending` past 30 min whose completion webhook never fired. `/baby-sit` (`baby_sit.py`, 834 lines) is an opt-in durable CI watch: diagnoses failures, reruns only evidence-backed flaky jobs.
- **Human gates:** the strongest of any system studied. Standard vs expedited **human review in Slack** (one open request per PR, merges only once reviewers approve; expedited = approve a tiny PR straight from the diff card); repo config read from the PR head but author allow-lists read **only from the default branch** (a PR can't whitelist itself); workflow-file push-approval prompts; reviewers structurally cannot commit.
- **Merge queue:** a full in-repo implementation (`openswe/merge_queue/`, 16 modules: admission, scheduler, controller, validation, recovery, fenced transactional store) — batching/validation machinery comparable to SuperPlane's.

## Against the V2 criteria

**Resilient — strong.** Exactly-once claims with lapse-and-release semantics, checkpoint-every-step dispatch, completion webhook + reconciler safety net, circuit breaker that surfaces sandbox death instead of papering over it. This is the most failure-thoughtful codebase of the six studied in its wave.

**Self-operating — strong, with a ceiling.** Schedules, `/baby-sit` CI monitoring, proactive monitors, a real merge queue, review-feedback follow-ups — it runs a team's PR traffic unattended. But the human-review gate is deliberately load-bearing, and self-hosting requires the closed Managed Deep Agents service, so "operates by itself" partly means "LangChain's cloud operates."

**Predictable — mixed.** The control plane is deterministic where it counts (claims, dispatch contract, reviewer prep, validated findings). The work itself is one generalist agent loop whose behaviour lives in prompts, skills and middleware — no typed stage graph, no declared outputs. Two runs of the same issue can still diverge; the mitigations are evals (`evals/reviewer`, trajectory evals) rather than structure.

**Simple — no.** ~207k production Python lines plus ~180k TS, 80+ modules under `openswe/`, a second sub-project (`mda/`), desktop/mobile/plugin surfaces. It is a company platform mid-rebuild (legacy `.open-swe/settings.json` still read beside `.robin/`), not a reference architecture a small team can hold in their head.

**Clean — high craft, high sprawl.** Doc-comments explain *why* at an unusual standard (the dispatch and event-claims headers are design documents), tests are ~42% of Python LOC, and there's a threat model doc for review approval. Against that: a 2,492-line webhook module, a 2,849-line queue store, and pervasive coupling to LangChain's own stack (LangSmith sandboxes/tracing/tool kits, MDA).

## 3 most steal-worthy ideas

1. **Exactly-once event claims as a tiny primitive.** One small table + claim/release/lapse/purge (~160 lines in `event_claims.py`) gives every webhook exactly-once handling *and* short-lived mutexes. V1 had no equivalent — duplicate deliveries and double-dispatch were handled ad hoc, per handler, forever.
2. **The single durable dispatch contract.** Every trigger — Slack, GitHub, schedule, dashboard — goes through one function with interrupt-on-follow-up, checkpoint-every-step, and a completion webhook, plus a reconciler that cancels runs whose completion signal never arrives. This is V2 recommendation §3.4 (reconciler, not nudges) already built and battle-tested; copy the contract, not the code.
3. **Reviewer prep by code, findings validated at creation.** Deterministic clone/diff computation, the in-diff line set passed as data, and a findings-only tool set that structurally cannot commit or push. It makes review output typed and publishable-by-construction — the direct antidote to V1's prose-parsed verdicts — and pairs with their Slack human-review design (allow-list from the default branch only) as the best human-gate pattern in any of the six systems.
