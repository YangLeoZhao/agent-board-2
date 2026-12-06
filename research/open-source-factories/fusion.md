# Fusion — Factory Study

**Repo:** https://github.com/Runfusion/Fusion (MIT, v0.78.0-beta.9, "early preview," shipping weekly). Studied by cloning shallow and reading text only; nothing executed.

## Size

| Measure | Value |
|---|---|
| Files | 8,519 (5,592 `.ts` + 1,050 `.tsx`) |
| Code | ~860k production LOC across `packages/`; test code ~1.0M LOC in ~3,700 test files |
| Packages | 12 pnpm-workspace packages: `core` (198k LOC), `engine` (229k), `dashboard` (371k), `cli` (49k), plus desktop/mobile/plugin-sdk/runtime adapters |
| Largest files | `engine/src/self-healing.ts` **17,916** · `engine/src/merger.ts` 11,626 · `engine/src/project-engine.ts` 7,179 · `engine/src/agent-tools.ts` 6,806 · dashboard `register-task-workflow-routes.ts` 7,906 |
| Dependencies | Lean at the core (core: 16 deps — drizzle-orm, embedded-postgres, postgres, dockerode; engine: 17 — pi-coding-agent, MCP SDK, node-pty); dashboard balloons to 77, CLI to 50 |
| Docs | `docs/architecture.md` alone is 2,578 lines; `CONCEPTS.md` is a several-hundred-term glossary |

## Architecture map

- **Board/task lifecycle.** Tasks move through columns *declared by a workflow IR* (default: triage → todo → in-progress → in-review → done), not a fixed enum. A Workflow Runtime walks the graph; node runners execute typed "runtime primitives" (planning session, code, review, merge…) so lifecycle policy lives in workflow nodes, engine owns scheduling/persistence/supervision. **Lifecycle containment** (`docs/architecture.md` §5, FN-207): automatic moves may never target intake or move backward — only a `REVISE` verdict may move a card back, with a named remediation reason.
- **Plan-review-execute gates.** Planner writes `PROMPT.md` (steps, file scope, acceptance criteria) → Plan Review verdicts `APPROVE / REVISE / RETHINK / UNAVAILABLE` (reviewer retries once on a fallback model; plan/spec `UNAVAILABLE` is advisory, code-review `UNAVAILABLE` blocks) → per-step execution with step reviews → code review → merge queue (one merge at a time) → `runAiMerge()` as the *sole* production merge path. Spec hygiene is itself gated: dangling file references or a missing plain-language "What This Delivers" section are blocking REVISEs (AGENTS.md).
- **Human gates.** Three layers: planner oversight levels (`off/observe/steer/autonomous` — merge/PR and destructive actions always need explicit human confirmation); an `AgentActionGate` that classifies tool calls and, on `require-approval`, writes a durable `ApprovalRequestStore` row (pending → approved → completed, consumed exactly once, append-only audit table) and *actually suspends the session* (aborts in-flight work — FN-7608); auto-merge double-gated by a global setting plus a per-task override that wins in both directions.
- **Missions.** Mission → Milestones → Slices → Features; status rolls up only. Features carry **Contract Assertions** (static vs behavioral); a Validator Run = read-only AI judge (advisory) + a behavioral verification run in a fail-closed sandbox against a trusted checkout, with an **adversarial default-to-fail** posture; failures auto-generate linked Fix Features; Autopilot advances the next Slice when the current completes.
- **Multi-node.** Shared PostgreSQL is the single truth — mesh is demoted to membership/auth gossip (`PeerExchangeService`); HTTP task replication is retired. Task ownership is a lease with a monotonic **fencing epoch** (`checkoutLeaseEpoch`); `MeshLeaseManager.recoverAbandonedLease()` is the one canonical recovery path (node offline, or heartbeat age > max(2× timeout, 120s), and no live local session). Task IDs are allocated by reserve/commit/abort against shared rows; expired reservations are burned, never reissued.
- **Worktrees.** One task-ID-pinned worktree + `fusion/<task-id>` branch per task (no random names, no recycle pool); workspace projects get one child worktree per sub-repo; file-scope overlap leases and declared-symbol locks serialize conflicting tasks; an in-memory active-session lease registry doubles as mutual exclusion and liveness proof.
- **State & recovery.** Embedded zero-config Postgres locally (SQLite is a legacy migration input), task artifacts in `.fusion/tasks/<id>/`. Recovery is a named subsystem: `SelfHealingManager`, `RecoveryPolicy` (discriminated retry/escalate), stuck-session detector (disposes a silent session, re-dispatches *same column, step, worktree, branch*), startup recovery ownership, and deduplicated "task wedged" notifications with per-reason 6-hour cooldowns.

## Judgment vs the V2 criteria

**Strengths**
- *Predictable:* the strongest gate discipline of any factory studied so far. Merge requires a *current* approval bound to the **current diff fingerprint** — stale evidence, plan-domain approvals, or unreadable evidence fail closed (FN-180). Lifecycle containment makes illegal automatic transitions structurally impossible, not prompt-discouraged.
- *Resilient:* fencing epochs, intent → atomic push → persist protocols for merges, compensation paths for half-completed git moves, and recovery that re-dispatches in place instead of restarting tasks.
- *Self-operating:* dependency-aware scheduler (priority → unblock fanout → FIFO), shared capacity pool across planning/execution/merge lanes, cron automations with CAS claim-then-run, 24/7 heartbeat agents.

**Weaknesses / gaps**
- *Simple — fails outright.* ~860k production LOC, a 2,578-line architecture doc, and a glossary where nearly every concept is scar tissue from a numbered incident (FN-9059, FN-9303…). The design is accretion, not architecture: a 17.9k-line `self-healing.ts` is what "self-healing" costs when it grows by patching failure modes one at a time.
- *Clean — mixed.* Genuinely good seams (workflow IR vs substrate, runtime primitives, paired tests everywhere), but monster files and hundreds of hyper-specific invariants a new operator cannot hold in their head.
- *Gate soft spots:* the mission validator's judge is an LLM (mitigated — advisory only, behavioral run decides — but the static-assertion path is judge-only); human gates have no timeout/escalation in the approval store itself.
- *Operational weight:* Postgres advisory-lock gymnastics (a dedicated single-connection lifecycle lock with provenance-checked endpoints), per-machine engine singleton, Electron + mobile shells — far beyond a small team's needs. Still beta (0.78) with weekly breaking churn.

## 3 most steal-worthy ideas

1. **Lifecycle containment as code.** Automatic transitions can never move work backward or into intake; only a typed `REVISE` verdict can, naming the remediation. This is V1's "only a revision moves a card back" discipline made structural — it deletes a whole class of reconciler bugs.
2. **Approvals bound to evidence fingerprints.** A merge gate consumes an approval only if it was issued against the *current* diff fingerprint (per-repo in workspace mode); anything stale or unreadable fails closed. Kills V1's "approved at an old head" failure mode by construction — and the durable approval store (suspend-the-session, exactly-once consumption, audit rows) is the right shape for the human gate itself.
3. **Fenced leases with one canonical recovery path.** Ownership = (owner, node, run, monotonic epoch); recovery is a single function that validates staleness, bumps the epoch, and re-queues — so a zombie worker's late writes are rejected by fence, not by hope. Directly portable to V1's leased-ask design, and much simpler than Fusion's full mesh: keep the epoch, drop the gossip.
