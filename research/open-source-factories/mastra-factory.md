# Mastra Factory — Code Study

**Repos:** Public template: https://github.com/mastra-ai/template-factory. Critical finding: the template is *not* the factory. The engine is the `@mastra/factory` package inside the monorepo, https://github.com/mastra-ai/mastra/tree/main/mastracode/factory (plus sibling `factory-ui`, `web` host, `sdk`), studied via GitHub web + official docs at factory.mastra.ai.

## Size

Template: 8 tracked files, exactly **one** TypeScript file — `src/mastra/index.ts` (~140 lines, mostly env validation + wiring). Runtime deps: `@mastra/core`, `@mastra/factory`, `@mastra/pg`, `zod` — all pinned to `"latest"`. **Zero tests, no test script** (only `tsc --noEmit`). Core package: alpha (`0.13.0-alpha.19` per changesets); one PR cites a Factory suite of **2,198 passed / 6 skipped**, and another admits UI/Factory suites pass "apart from the failures already present on main."

## Architecture map

- **Boards as typed state machines.** A board = ordered phases, each `kind: resting | working | terminal`, a `nextPhases` whitelist, and for working phases a `runner` (skill, context, instructions, goal), `autoStart`/`autoStartWhen`, and an `exitTool` whose successful call moves the card. Default Work board: Intake → Planning → Building → Review → Done/Canceled (new projects dropped Triage; the old Review board is retired).
- **Rules engine — two layers.** (1) *Code rules (trusted server code):* boards own lifecycle/transition policy; integrations own event rules (`new PlatformGithubIntegration({ rules: { issueCommentCreated: null } })` disables a default; `new MastraFactory({ rules })` throws — no global rules tree). (2) *Stored rules (UI):* per-board lanes per event (work-item opened/labels-changed/closed; PR opened/updated/merged…), first-match wins, condition → move-to-phase. Rules never start runs; phase settings do.
- **Pipeline:** Intake syncs GitHub issues / Linear projects (label routes and Linear bindings choose the board) → Planning runs `factory-plan`, submits via `submit_plan`, **waits for human approval** → Building runs `factory-build` in a per-session sandbox, opens PR → Review is a *separate session* (`factory-review`) on the PR's own card → merged PR moves Work card to Done.
- **Data model (cleanest part):** three separated tables — `factory_work_items` (provider-independent identity), `factory_work_item_sources` (provider facts: key, URL, labels, author; one item, many sources — a PR attaches to its issue's card instead of getting its own), `factory_board_items` (board, stage, sessions, revision, trust stamps like `authorTrusted`). Transitions are revision-checked and atomic; a provider refresh bumps only the source revision, so it can't invalidate a pending stage move.
- **Alexandria / knowledge:** No module named Alexandria exists in the template or current docs — it is the launch name for Factory's knowledge base: a **graph-based markdown wiki** where nodes are entity pages (name, kind string, content, links to other pages) holding facts **with citations to source sessions**, edges are entity relationships. Combined with Mastra durable-agent conversational memory and `PgVector` "recall search" over the same Postgres, this is what carries context across runs. Storage: one Postgres (+pgvector) via `PgFactoryStorage`; also holds the distributed project lock and auth.
- **Sessions/signals:** `AgentController` manages live durable sessions (start, pause for input, resume). Signals deliver external events — PR comments, Slack @-mentions, collaborator corrections — *into* a running session.
- **Failure handling:** Every rule effect is recorded in a decision ledger with status queued / awaiting-approval / running / **retrying / failed** / dismissed / superseded, attempt count, last error, and manual Retry/Run/Dismiss. Intake has webhook **replay + a sweep worker** for missed events (metered: `intake_replayed_total`, `intake_sweep_failures_total`). Startup fails fast: missing `DATABASE_URL`, missing credential-encryption key, or partial Slack config all throw (template `index.ts`). `configVersion` is stamped on audit rows and deferred decisions.
- **Human gates (three distinct authorizations):** Accept (task may leave Intake) ≠ plan approval ≠ merge (done through GitHub's normal process; Factory does not reassess after merge).

## Judgment vs the V2 criteria

**Strengths**
- *Predictable:* process is an explicit, typed state machine in trusted code, not prose prompts for a coordinator — exactly the "a prompt is not a control" lesson. First-match rule lanes + a decision ledger make "why didn't this card move?" answerable.
- *Clean data separation:* provider facts / work identity / board placement never contaminate each other; trust stamps live on placement, not source.
- *Resilience details:* idempotency keys in tool-result rules, revision-checked transitions, webhook replay/sweep, encrypted stored credentials, per-phase autonomy conditions (`autoStartWhen`, `autoApproveWhen`).

**Weaknesses / gaps**
- *Not self-operating by default:* the installed Work board **never starts a run on its own** and plans always wait for a person. Autonomy is opt-in per phase — safe, but a small team inherits a lot of configuration before anything flows unattended.
- *Alpha churn, documented by Mastra itself:* `defineBoard` deprecated for `upsertBoard()`, phase `onEnter/onExit` now *ignored*, `includeDefaultBoards` *ignored*, Review board retired, Triage removed. Template pins deps to `"latest"`, importing that instability directly.
- *Heavy, dual system:* boards exist both as code and as stored DB rows with a merge/refusal protocol (`422 code_behaviour`), plus a legacy `work_items` → split-tables migration with tombstones, dry-run mode, and **no dual-write rollback**. Far from "simply architected" for a 2–3-person team: Postgres+pgvector, GitHub App, optional Redis pub/sub, Slack app, platform auth/sandboxes.
- *Knowledge layer is opaque:* the cited wiki is described in launch posts, but curation, staleness/conflict handling, and retrieval quality aren't inspectable in the shipped template; it rides on vendor memory primitives.
- *Runaway surface:* a phase "Goal" makes an agent loop until a judge says done — the run limit that pauses it is optional.

## 3 most steal-worthy ideas

1. **Board-as-code state machine + rule-effect ledger.** Phases with kinds, whitelisted transitions, an exit tool, first-match event lanes — and every rule effect persisted with status/attempts/last-error/retry. This is V1's leased-ask + tier machinery, generalised and made inspectable.
2. **The three-table split (source facts / work item / board placement) with revision-checked moves.** One card per issue, PRs attached as sources; external sync can never clobber in-flight process state. Directly fixes V1's board/GitHub story divergence.
3. **Cited knowledge wiki + signals into live sessions.** Entity pages whose facts cite the session that produced them, retrieved into later runs — and external events (PR comments) pushed into the running session instead of agents polling. That's the "fill gaps across runs" mechanism worth copying, minus the vendor lock-in.
