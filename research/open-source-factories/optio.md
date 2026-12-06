# Optio — Factory Study

**Repo:** https://github.com/jonwiggins/optio (MIT). Studied by cloning shallow and reading text only — no repo code executed. Version 0.26.10 (Dec 2, 2026), a pnpm/Turborepo monorepo under active development. Scope note: Optio is broader than a ticket→PR factory — it's a self-hosted agent-work OS (one-shot repo tasks, scheduled jobs, PR reviews, persistent agents, interactive terminals, iOS/Android apps). The factory is one pipeline inside it.

## Size

| Measure | Value |
|---|---|
| Files | 3,600 |
| TypeScript/TSX | ~401,846 LOC total, of which ~167,860 is tests (735 test files) |
| Core (apps/api + packages) | ~281,726 LOC TS; ~143,958 production |
| Native apps | Kotlin + Swift ~175,841 LOC (Android/iOS) |
| Data | Postgres via Drizzle, **74 tables** in one 2,511-line `schema.ts`, 148 migrations; Redis/BullMQ for queues |
| Largest files | `apps/api/src/services/event-trigger-service.ts` 3,209 · `apps/web/src/lib/api-client.ts` 2,823 · `db/schema.ts` 2,511 · `apps/api/src/workers/task-worker.ts` 1,822 |

Stack: Fastify 5 API, Kubernetes pods for execution, React web UI. Packages: `agent-adapters` (Claude Code, Codex, Copilot, Gemini, Cursor, OpenCode, Pi, OpenClaw, plus plain shell), `ticket-providers` (GitHub, GitLab, Jira, Linear, Notion), `container-runtime`, `mcp-bridge`, `shared`.

## Architecture map

- **One concept: Work** = When (15 trigger types: manual, cron, webhook, ticket, GitHub/GitLab/Slack/Linear/Jira/PagerDuty/Sentry/…) × Where (K8s pod or a paired local machine) × Who (agent runtime or shell) × What (prompt/template/command) × Then (exit / wait / persistent agent). One trigger service and one dispatcher (`services/trigger-dispatch.ts`) serve every firing path.
- **The reconciler (the centre).** A BullMQ `reconcile` queue feeds `workers/reconcile-worker.ts`, which per run: (1) builds a **WorldSnapshot** — all DB/GitHub/pod reads up front, each failure recorded in `readErrors` (`services/reconcile-snapshot.ts`, 925 lines); (2) calls a **pure decision function** in `@optio/shared` (`reconcile/reconcile-repo.ts` and siblings per run kind — no I/O, no clock, snapshot in, one typed `Action` out); (3) executes via `reconcile-executor.ts`, where **every mutation is CAS-gated** on `updated_at == snapshot`'s — a stale decision returns `stale` and re-enqueues instead of overwriting. Passes are event-enqueued plus a 30-second resync sweep under a poller lease. Every decision is logged with a machine-readable reason (`reconcile.decision`).
- **Decision discipline.** Human **control intent** (cancel/retry/resume/restart, stored as a field) is interpreted *before* observed state. If any world read failed, the function returns `deferWithBackoff` — it never acts on stale truth (capacity reads only block the QUEUED state). GitHub/GitLab failures are classified and persisted as `reconcileBackoffUntil`, pausing every producer for that run.
- **Ticket → merged PR.** `ticket-sync-service.ts` sweeps providers and claims each ticket with a **single atomic SQL upsert** (insert-or-takeover; claims abandoned >10 min or pointing at deleted tasks are taken over by the same statement, so overlapping sweeps can't double-create). The task worker provisions a pod-per-repo + git worktree; the agent runs and opens a PR; the run enters PR_OPENED and the reconciler drives the rest: merged → COMPLETED, closed → FAILED; CI failure, merge conflicts, or changes-requested trigger **auto-resume** with generated feedback prompts, capped by `maxAutoResumes` and a recent-resume count; a review agent auto-launches on CI pass; **auto-merge** fires when configured, blocked by a 28-line guard (`auto-merge-guard.ts`: draft, not-mergeable, or any reviewer's *latest* review = CHANGES_REQUESTED).
- **Failure & replacement.** Stall detection via heartbeat (only while an executor is attached — silence while detached triggers **reattach**, not failure); pod death → FAILED; an interrupted run of unknown outcome → **NEEDS_ATTENTION**, never auto-retried ("a restart is not authorization to repeat an execution with an uncertain outcome" — boot-time orphan recovery re-enqueues only never-started QUEUED tasks, `task-worker.ts:1511`). Per-work PR settings can only *tighten* the repo's, never loosen ("more careful, never less").

## Against the V2 criteria

**Resilient — the strongest of the seven studied in its wave.** CAS-gated writes, snapshot-defer on read failure, persisted backoff, reattach-before-fail, uncertain outcomes parked for a human with the workspace retained. **Self-operating — strong:** ticket sweep, 30 s resync, capped auto-resume, auto-merge, orphan recovery all run unattended. **Predictable — strong at the core:** the decision layer is pure, exhaustively typed (the executor's `switch` ends in a `never` check), and heavily tested (~3,000 LOC of reconcile tests incl. an edge-cases file). **Simple — no.** The reconciler core is small, but the product around it is a platform: 74 tables, Kubernetes + Postgres + Redis as the floor, 15 triggers × 4 run kinds, native mobile apps, session sharing, a LiteLLM proxy. **Clean — mixed:** excellent factoring in `shared` (pure decisions) and `services` (one dispatcher, one environment builder), but 3,000-line service files, a 2,511-line schema, and naming debt their own AGENTS.md spends pages explaining (three generations of table/API names projected onto each other). Also: PR logic exists twice — the reconciler "mirrors `determinePrAction` in pr-watcher-worker" — a divergence risk; and the auto-resume feedback step is prompt templates, i.e. prose at the exact point V1 learned to distrust. Maturity risk: version 0.26 and effectively a single-maintainer project.

## 3 most steal-worthy ideas

1. **Snapshot → pure decide → CAS execute.** Freeze the world, decide with a pure function, apply only if nothing changed underneath; read failures defer with backoff instead of acting on stale truth. This is the V2 reconciler recommendation from the V1 analysis, fully built and unit-testable — copy the shape wholesale (Worker cron + D1 can host all three steps).
2. **Control intent as data, and NEEDS_ATTENTION as a first-class outcome.** Humans don't poke state; they set an intent field the loop interprets first. And the loop's contract for uncertainty is *stop and keep the evidence*, never guess-retry — including at process restart, where only never-started work is re-enqueued.
3. **Atomic claim + tighten-only delegation.** One SQL upsert claims a ticket across racing sweeps (with abandoned-claim takeover built in) — dedup without a lock service; and per-work settings may only be *stricter* than the repo's, which is exactly how V2 should let agents and members touch gate settings without ever loosening them.
