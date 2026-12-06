# Terragon — Code Study

**Repo:** https://github.com/terragon-labs/terragon-oss (the company **shut down Jan 16, 2026** and published this repo the same day as an **as-is, unmaintained snapshot** of the production codebase, Apache-2.0; README.md:3, "Snapshot notice"). Studied by reading text only; nothing executed. It is the only one of the orchestrator-class tools in this study series whose full production server code is public — Fabro's engine and Warp's runtime are closed; Terragon's is all here, billing, auth and all.

## Size

| Measure | Value |
|---|---|
| Files tracked | 1,110 |
| TypeScript/TSX | **143,426 LOC** total |
| — `apps/www` (Next.js app + all orchestration) | 97,107 |
| — `packages/shared` (Drizzle/Postgres models) | 22,919 |
| — `packages/daemon` (in-sandbox agent runner) | 8,220 |
| — `packages/sandbox` (provider abstraction) | 8,115 |
| Tests | 88 files, **42,124 LOC** (~29% of codebase); biggest single file is a test: `packages/shared/src/model/thread.test.ts`, 5,520 lines |
| Largest production files | `packages/shared/src/model/threads.ts` 1,636 · `packages/daemon/src/daemon.ts` 1,225 · `packages/shared/src/db/schema.ts` 1,165 (41 Postgres tables) |
| Dependencies | pnpm/Turborepo monorepo, 5 apps + 17 packages; `apps/www/package.json` alone lists ~100 runtime deps (Next 15, React 19, Better Auth, Octokit, E2B + Daytona SDKs, PartyKit, Upstash Redis, Stripe) |

## Architecture map

- **Task = "thread."** A thread (chat) binds a user, a repo, a per-thread branch, a sandbox, and one agent CLI (Claude Code, Codex, Amp, Gemini, OpenCode — adapters in `packages/daemon/src/{claude,codex,amp,gemini,opencode}.ts`). Entry points: web UI, `terry` CLI (`apps/cli`), MCP server (`packages/mcp-server`), Slack and GitHub @-mentions (webhook handlers in `apps/www/src/app/api/webhooks/github/`).
- **Lifecycle is a real XState machine** — the standout. `apps/www/src/agent/machine.ts` declares ~17 states (draft, scheduled, queued + three distinct queued-blocked states for *concurrency*, *sandbox-creation rate limit*, *agent rate limit*, booting, working, working-error, working-done, checkpointing, stopping, complete) and typed events namespaced by actor (`system.*`, `user.*`, `assistant.*`). Illegal transitions are no-ops by construction (`handleTransition` returns null). Status predicates are exhaustive switches with `never` checks (`apps/www/src/agent/thread-status.ts`) — adding a status is a compile error everywhere it isn't handled.
- **Sandbox:** provider interface (`packages/sandbox/src/provider.ts`) with E2B, Daytona, Docker and **mock** implementations; per-thread sandbox, repo cloned in, agent daemon (`packages/daemon`) runs inside and streams events back to www (`handle-daemon-event.ts`). Sandboxes hibernate when idle — Redis refcounts track active thread-chats/terminals/users per sandbox (`apps/www/src/agent/sandbox-resource.ts`) — and resume on demand ("fast resume").
- **Checkpointing:** when the agent finishes a turn, the machine enters `checkpointing`; the daemon commits and pushes the work to the thread branch (`apps/www/src/server-lib/checkpoint-thread.ts`). Push failure is a typed error (`git-checkpoint-push-failed`, `apps/www/src/agent/error.ts`); from `complete`, `user.retry-checkpoint` re-enters `working-done` to retry *only* the checkpoint.
- **PR flow:** `openPullRequestForThread` (`apps/www/src/agent/pull-request.ts`) opens a draft or ready PR from the checkpointed branch; PR titles/descriptions and commit messages are LLM-generated; PR status is polled/webhooked back and synced to the thread. PR open is a user action, not an automatic stage exit.
- **Scheduling/automation:** automations are DB rows with trigger configs — cron schedule (with timezone + next-run computation, `packages/shared/src/model/automations.ts`, `automations/cron.ts`) or PR/issue events. Four Vercel crons do the housekeeping (`apps/www/vercel.json`): scheduled-tasks every 1 min, queued-tasks every 10 min (drains the rate-limit/concurrency queues per user), automations every 30 min, stalled-tasks hourly.
- **Failure handling:** a **stalled-thread watchdog** — threads in any working state with no `updatedAt` for 1 hour are force-completed with `errorMessage: "request-timeout"` (`getStalledThreads`/`stopStalledThreads`, `packages/shared/src/model/threads.ts:1112`). Queue admission is atomic (`atomicDequeueThreadChats`, `updateThreadChatStatusAtomic`). The daemon retries with exponential backoff + jitter, capped at 10 attempts (`packages/daemon/src/retry.ts`). Follow-up messages queue behind a running agent rather than interrupting it.
- **Human gates:** plan mode is passed through to the agent CLI (`--permission-mode plan`, `packages/daemon/src/claude.ts:223`) with an MCP permission-prompt tool; drafts, scheduling, stop, and PR opening are user-driven. There is **no plan-approval state in the machine** — the gate lives in the agent's own plan mode, not the orchestrator.

## Against the V2 criteria

**Predictable — the strongest of any system studied, at the lifecycle layer.** One typed state machine is the single source of truth for what a task is doing; queue-blocked *reasons* are distinct states, so "why is this waiting?" is a state, not a log search. This is exactly the medicine for V1's five overlapping status systems. Caveat: inside `working`, behaviour is still the agent CLI's — the machine governs the envelope, not the work.

**Resilient — good bones, blunt watchdog.** Atomic dequeue, hibernate/resume, checkpoint retry as a first-class transition, per-user queue draining, backoff in the daemon. But the stall recovery is crude: 1 hour of silence → force-`complete` marked as a timeout error; there is no re-dispatch of the *work* to a fresh sandbox (contrast a reconciler that replaces). And resume depends on the provider keeping the sandbox — same soft spot as Fabro.

**Self-operating — deliberately not.** Automations and scheduled tasks run unattended, but the core loop is human-steered chat: a person drafts, sends, reads, opens the PR. There is no intake scoring, no review stage, no merge path at all. Terragon is an orchestrator of *sessions*, not a factory pipeline — it answers "run agents in parallel," not "move tickets to merged."

**Simple — no.** 143k LOC, 41 tables, 5 apps, Redis + Postgres + PartyKit + two sandbox providers + Stripe billing + a status microsite. Much of that is SaaS surface a small team doesn't need (credits, waitlists, access codes, onboarding emails all live in `packages/shared/src/model/`), but the orchestration core is inseparable from it in this snapshot — `apps/www` is 97k LOC with agent logic interleaved with the web app.

**Clean — mixed.** The model layer is genuinely well-tested (thread model: 1,636 lines of code, 5,520 of tests) and the provider/mock sandbox abstraction is tidy. Against that: status handling still carries deprecated statuses (`ThreadStatusDeprecated`, with `queued-blocked`/`working-stopped` folded into `complete`-adjacent handling in `thread-status.ts`), and the docs already drift — AGENTS.md says the stalled-tasks cron runs every 5 minutes; `vercel.json` says hourly.

## 3 most steal-worthy ideas

1. **The lifecycle as one XState-style machine with actor-namespaced events and reason-coded queue states.** Copy the shape wholesale into V2: `queued-concurrency`, `queued-rate-limit` as states, exhaustive status predicates, illegal transitions as no-ops. It is the cleanest lifecycle implementation in any codebase in this study — cleaner than Mastra's boards and far cleaner than V1's head-state + approvals + jobs + leases + caches.
2. **Checkpoint-as-a-state, with its own retry transition.** Work isn't done when the agent stops talking; it's done when the commit lands on the branch, and a failed push retries the checkpoint alone without re-running the agent. Directly applicable to V2's build stage: artifact-first completion, with push/verify as a separately retryable step (also the fix shape for V1's fused merge/verify/mark failures).
3. **The watchdog + queue-drainer crons as separate, dumb, single-purpose jobs.** Four tiny cron routes — fire due schedules, drain blocked queues, kill stalled work, run automations — each independently comprehensible and testable, instead of one fused 15-minute tick that does everything and fails as a unit. (Steal the pattern, improve the policy: re-dispatch stalled work to a fresh worker instead of force-completing it.)

**One caution for the synthesis:** Terragon validates the *orchestrator* half of V2 (sessions, sandboxes, lifecycle) better than anything else studied, but it has nothing to say about the *factory* half (intake → plan → review → merge gates) — it never built one.
