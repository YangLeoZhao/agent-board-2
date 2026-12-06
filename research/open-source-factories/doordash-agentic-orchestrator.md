# Agentic Orchestrator (DoorDash) — Factory Study

**Repo:** https://github.com/doordash-oss/agentic-orchestrator (Apache-2.0). Studied from a shallow clone read as text only; no repo code was executed.

## Size

| Measure | Value |
|---|---|
| Files (excl. .git) | 1,963 |
| Go | 342,607 LOC total — 511 `*_test.go` files = 198,446 test LOC → **~144k production Go** |
| TypeScript/TSX (Electron desktop) | 170,539 LOC total, ~68k of it tests → ~102k production |
| Largest files | `internal/server/serverapi.gen.go` 6,040 (generated), `desktop/src/shared/api/schema.gen.ts` 5,667 (generated), `internal/feature/manager_test.go` 5,328, `desktop/src/shared/ipc.ts` 4,806, `internal/session/session.go` 2,957 |
| Dependencies | Go: deliberately lean — ~20 direct (yaml.v3, go-gh, uuid, `modernc.org/sqlite`, uber/fx DI, OpenTelemetry stack). Desktop: npm/React/Electron |
| Tests | Go test LOC *exceeds* production Go; 30 golden fixtures; documented verification tiers (`docs/testing-baseline.md`) |

## Architecture map

- **Shape:** a Go server (`agentico`) owns everything; an Electron desktop is a client over an OpenAPI-generated REST+SSE API (both sides generated from `api/openapi.yaml`). Headless server mode exists. State is files: per-feature YAML state under `~/.agentic-orchestrator/features`, artifacts as markdown in the feature's git worktree; SQLite for session data.
- **Deterministic harness:** the unit of work is a *feature*, driven by a typed state machine in `internal/feature` — a `Phase` enum and a ~26-value `Status` enum, with pipeline profiles defined in code (`pipeline.go: phasesForProfile`): Medium (plan→implement→review→publish), Large/Moonshot (inquire→research→design→roadmap loop→final review→publish). Agents never move the feature; the Go manager does, on evidence.
- **Phases run provider CLIs** (Claude Code, Codex, OpenCode — co-equal, per-phase model config, runtime-swappable) executing embedded skill definitions (`skills/`: inquire, research-codebase, design, create-roadmap, plan-phase, implement, validate-*, review-*, final-fix). Phases communicate **only through persisted artifacts** (Q&A, research, design doc, roadmap, phase plans) — later phases read artifacts, not chat history.
- **Gates, three kinds:** (1) *Code gates* — phase artifacts are structurally validated in Go (`internal/agent/phase_artifact_validation.go`: required markdown sections → `ProtocolViolation`), plus a completion protocol that derives outcomes rather than trusting the agent's say-so. (2) *Critic gates* — plan validation by parallel specialised LLM critics (architecture, structural, scope; +security/performance/testing at high risk), each an independent verdict; any "changes requested" triggers automatic revise + re-validate. (3) *Human checkpoints* — per-profile booleans (inquiry/research/design/roadmap/phase-plan review, manual publish), all on by default for Large/Moonshot.
- **Final Review** is a multi-axis review/fix loop with explicit round rules: round 1 runs every axis over the full diff, later rounds re-run only axes with open findings, an earlier approval is re-confirmed once if code changed after it, the QA axis *runs the product and the full test suites*, and a fixer may dispute a finding to the human — the answer is recorded in a decisions file that overrides acceptance criteria for later reviewers.
- **Retries/recovery:** config-level budgets (`max_iterations: 10`, `max_consecutive_failures: 3`, `max_consecutive_no_progress: 3`); typed failure classification (`internal/errcat` + `orchestrator/failure_classify.go`); startup recovery (`recovery.go: ScanRecovery/ExecuteRecovery`, orphan-run cleanup, integration-transaction reconciliation, `auto_resume.go`); stopping mid-review parks the feature as `Interrupted` and resume re-enters the phase.
- **Concurrency:** every feature gets isolated worktrees/branches/sessions per repo; multi-repo features get dependency-ordered per-repo execution and cross-linked PRs. One desktop cockpit supervises all features via REST snapshots + SSE.

## Against the V2 criteria

**Predictable — the standout.** Control flow is a deterministic Go state machine; nondeterminism is confined inside phases; gates consume structured artifacts validated by code; budgets and round rules are config and code, not prose. This is the closest of all studied factories to "a prompt is not a control."

**Resilient — strong.** Failure taxonomy, recovery scan on startup, interrupted/resume semantics, phase-anchor commits, decisions file. Weak spot: it's a local single-process server — kill the machine and everything waits for restart (recovery is on next launch, by design).

**Clean — strong.** Test mass exceeds production code, generated API contracts on both sides, golden fixtures, tiered verification baseline documented with timings.

**Self-operating — deliberately limited.** Auto-publish exists and critic loops self-revise, but the product is built around a human supervisor: checkpoints on by default, features created in a UI form (no issue-tracker intake in evidence — GitHub appears only at publish, via `gh`), worktree cleanup still manual. It is a force multiplier for one engineer, not an unattended factory.

**Simple — no.** ~250k production LOC across two languages, an Electron app, DI framework, telemetry, three provider integrations with discovery/capability matrices. The status enum already carries retired values kept for serialisation compatibility — accretion has begun. Also young (2026, unsigned releases, single-vendor).

**Gate caveat:** the plan critics and review axes are LLM judges — structurally well-fenced (independent verdicts, round caps, human escalation after 3 stuck rounds on one axis), but the verdicts themselves are model calls; and the implement loop's success/retry decision still derives from "the agent's completion outcome," mitigated — not eliminated — by the completion protocol.

## 3 most steal-worthy ideas

1. **Artifact-gated phases.** Phases hand off only persisted, structured artifacts, and the *harness* validates them in code (required sections, protocol violations) before the next phase opens. Evidence replaces transcripts; a phase can't be waved through by a confident summary. Directly applicable to V2's ticket→plan→build handoffs.
2. **The budget trio + failure taxonomy + recovery scan.** `max_iterations`, `max_consecutive_failures`, `max_consecutive_no_progress` as first-class config; every failure classified into a typed code; a startup reconciler that scans for interrupted work and resumes or parks it explicitly. This is the concrete machinery behind "resilient and predictable" — and it's small.
3. **Risk-tiered pipeline profiles with a checkpoint matrix, and Final Review's round rules.** Pipeline depth and human gates scale with feature risk (Medium/Large/Moonshot), models are assigned per phase, and review rounds re-run only the axes with open findings — with a hard escalation to the human (continue / accept / stop) when one axis is stuck for three rounds. Human attention lands exactly where Leo wants it: direction, exceptions, publish.
