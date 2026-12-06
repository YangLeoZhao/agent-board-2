# SuperPlane — Factory Study

**Repo:** https://github.com/superplanehq/superplane — the factory is not a separate repo: the old CI/CD canvas/workflow engine and the new factory product live in the same codebase (the engine is the substrate; factory concepts sit on top). Note: read text and counted lines only — no repo code, scripts, or builds were executed. Core is Apache-2.0, but `/ee` ships under a separate enterprise license (GitHub reports the license as NOASSERTION).

## Size

| Measure | Value |
|---|---|
| Files | 10,871 |
| Go | 4,141 files, **1,012,940 LOC**, of which 447,792 LOC is tests (1,745 `*_test.go`) → ~565k production Go |
| TypeScript/React (`web_src/`) | ~4,650 files, **666,863 LOC**, 787 spec/test files |
| SQL | 755 files; **732 migrations** in `db/migrations/` |
| Protobuf | 40 `.proto` files; generated code is gitignored (not in the clone) |
| Dependencies | go.mod: 168 module requires (91 indirect); web: 85 deps + 35 devDeps |
| Largest files | `web_src/src/pages/app/index.tsx` 3,840 · `pkg/integrations/digitalocean/client.go` 3,376 · `pkg/workers/contexts/node_configuration_builder.go` 2,667 · `pkg/public/server.go` 2,665 |
| Factory domain code | `pkg/models/factory*.go` ≈ 21,905 non-test LOC + `pkg/grpc/actions/factories/` + small `pkg/factories/` (mergeconfidence, taskowner, vcs) |

Stack: Go 1.27, gRPC + REST gateway, PostgreSQL (GORM), RabbitMQ, React/Vite/Zustand, Casbin RBAC, Semaphore CI. Runners are an integrated fleet manager (`cmd/runner`, `cmd/fleetmanager`, `pkg/fleets/`) that provisions sandbox VMs across AWS/GCP/Azure/DigitalOcean/Cloudflare; the worker image bundles Claude Code, Codex and OpenCode.

## Architecture map

- **Workspace = a board of stages** (default Backlog → Implement → Verify → Done), defined as YAML (`.superplane/main.yml`, `apiVersion: v2, kind: Factory`), editable in the UI or in Git, applied via CLI plan/apply.
- **Tasks** (internally "work orders") enter via **intakes** — GitHub issues by label, Jira, Linear, Sentry, Dependabot, webhooks, schedules — or direct assignment.
- **Backlog automations score each task** (confidence/readiness with an explanation) and assign an owner; low-confidence work never reaches an agent.
- **Stage automations** are built-ins (`@superplane/implement`, `pr-checks`, `pr-discussion`, `merge-confidence`, `review-request`, `pr-closure`, `intake/*`) or custom YAML (prompt + bash steps, model, timeout, thinking level). `auto_advance: false` on a stage is the human approval gate.
- **"Verified" is data, not prose:** checks are first-class DB records (`FactoryWorkOrderCheck` — key, level, format) reported by agents or CI through one path; the merge-confidence automation scores risk/performance/security/drift/reversibility and **publishes its verdict as a GitHub PR check**, which teams make *required* in the Git host so a failing check mechanically blocks merge.
- **Failure handling:** failed checks and PR comments route back to the agent with output, under a retry limit; exhausted attempts or missing credentials pause the task for a human. Underneath sits the durable-execution heritage: event router/distributor workers, run initializer/finalizer, execution terminator, and dozens of cleanup workers — nearly every worker file has a paired test.
- **Models** are per-automation: SuperPlane-hosted, BYO Anthropic/OpenAI/OpenRouter keys, or a ChatGPT subscription for Codex; the harness (agent CLIs in the sandbox) is what makes it model-agnostic.
- **Observability:** one record per task — every automation run, artifact, PR and its cost; board view; velocity/line metrics in `pkg/models/factory_velocity*`; OpenTelemetry config ships in-repo.

## Against the V2 criteria

**Strengths**
- *Predictable:* factory-as-code — the whole pipeline (stages, gates, timeouts, models) is one YAML file reviewed in PRs; the merge gate is execution (checks as required GitHub statuses), not a model's say-so.
- *Self-operating:* intake scoring keeps ambiguous work out by design; verify loops retry with limits, then escalate. They dogfood it — their own `.superplane/super.yml` runs their repo (Dependabot/Sentry/ESLint intakes, CODEOWNERS-and-blame-based owner assignment); the company claims 52% of its merged PRs last month came through the factory (vendor claim, unverified).
- *Resilient:* Postgres state, RabbitMQ distribution, idempotent-looking run lifecycle workers, and serious test mass (44% of Go LOC is tests).
- *Clean, in places:* the models layer is many small focused files with paired tests; baseline files (`.go-coverage-baseline.json`, `.admin-http-routes-baseline.txt`) ratchet coverage/routes so quality can't silently regress.

**Weaknesses / gaps**
- *Not simple — the big one.* ~1.68M LOC of first-party code, 732 migrations, 50+ top-level `pkg/` packages, two fused products (general workflow canvas + factory) and three generations of terminology (canvas nodes, work orders, lines, tasks). The factory core is perhaps 30–40k LOC buried in a platform built to be sold to platform teams. A small team copying this shape copies the weight, not the leverage.
- *Clean is mixed:* 2,600+ line files (`pkg/public/server.go`, `custom_automation.go` at 2,119, a 3,840-line React page) and debt-baseline files (`.models-tx-debt-baseline.json`) show known architectural debt being managed, not removed.
- *Predictability caveat:* the readiness score and merge-confidence are LLM judgments — explained, but still model calls at the two most load-bearing gates.
- *Operational weight:* self-hosting means Postgres + RabbitMQ + fleet capacity at 2 vCPU/8 GB per concurrent runner. The single-VM Compose install exists, but the system assumes a platform team.
- *Youth and churn:* repo created May 2025, factory 1.0 launched Oct 2026, v1.1.0 on Dec 2, 2026, ~617 open issues, and a legacy runner still living in a separate repo whose historical records this code must read.

## 3 steal-worthy ideas

1. **Factory-as-code.** Stages, automations, gates, timeouts and model choices as one versioned YAML in Git, changed by PR, applied by CLI — with the board UI as an editor/view of that same file. This is the strongest answer to V1's "rules live in a 69k-char doc" problem: the rules are config with a diff, a review and a rollback.
2. **Checks as first-class records + the verdict published as a required GitHub status check.** Verification results are typed data on the task (one reporting path for agent and CI alike), and enforcement lives in the Git host's required-checks setting — a mechanism outside the agent's reach — rather than in board state or prose.
3. **A scoring gate at intake.** No unscored task ever reaches a builder: an analysis automation rates clarity/complexity/verifiability and picks an owner from CODEOWNERS/blame evidence *before* any build starts, and low-confidence work stays human by design. It converts "agents idle-pull whatever's next" into "the system only dispatches work it can predict."
