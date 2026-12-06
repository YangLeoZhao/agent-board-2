# Vibe Kanban — Code Study

**Repo:** https://github.com/BloopAI/vibe-kanban (Apache-2.0; created Jun 2025; ~28.9k stars, 2,113 commits, 287 releases). Studied from the main-branch tree, read-only. **Headline caveat: the README announces "Vibe Kanban is sunsetting"** — Bloop is winding the product down, so this is a design reference, not a living platform.

## Size

| Measure | Value |
|---|---|
| Files | 2,241 (452 `.rs`, 713 `.ts/.tsx`) |
| Rust | 116,068 LOC across 33 crates |
| TypeScript/TSX | 112,268 LOC (web-core 76k, ui 24k, remote-web 7k, local-web 2k) |
| Largest files | `executors/src/executors/claude.rs` 3,290 · `executors/codex/normalize_logs.rs` 2,998 · `git/src/lib.rs` 1,722 · `local-deployment/src/container.rs` 1,635 |
| Dependencies | 1,160 packages in Cargo.lock (tokio, axum, sqlx, git2); pnpm workspace, 5 packages |
| Data | SQLite via sqlx, **102 timestamped migrations** in `crates/db/migrations/` |
| Tests | 406 Rust `#[test]`/`#[tokio::test]` + integration suites (`crates/git/tests/git_ops_safety.rs` alone 1,423 lines); only **9 TS test files** for 112k LOC of frontend |

## Architecture map

- **Four-level execution model.** `Task` (status enum Todo/InProgress/InReview/Done/Cancelled, `crates/db/src/models/task.rs`) → `Workspace` (one attempt: branch + `container_ref` to a git worktree, archived/pinned flags) → `Session` (bound to one executor) → `ExecutionProcess` (typed `run_reason`: SetupScript / CodingAgent / DevServer / CleanupScript / ArchiveScript; status Running/Completed/Failed/Killed; `exit_code` stored as data).
- **Executor abstraction — the centrepiece.** `StandardCodingAgentExecutor` trait (`crates/executors/src/executors/mod.rs:311`) with `spawn`, `spawn_follow_up`, `spawn_review`; implementations for Claude Code, Codex, Gemini, Amp, Cursor, Copilot, OpenCode, Droid, Qwen Code, plus a generic ACP (Agent Client Protocol) executor and a `QaMock` for tests. Each executor parses its CLI's stdout/JSONL into one shared `NormalizedEntry` stream (`crates/executors/src/logs/mod.rs`: UserMessage, AssistantMessage, ToolUse{action,status}, Thinking, ErrorMessage…) — one format for UI, storage and every agent.
- **Worktree isolation.** `worktree-manager` + `workspace-manager` crates; the deployment "container" (`crates/local-deployment/src/container.rs`) creates the worktree+branch, runs per-repo setup scripts (`crates/db/src/models/repo.rs`: `setup_script`, `cleanup_script`), streams a live diff, auto-commits agent changes (`try_commit_changes`), and reaps expired workspaces (escape hatch: `DISABLE_WORKTREE_CLEANUP`).
- **Review flow — human in the cockpit.** On completion the task sits InReview; the human reads the diff UI, leaves inline comments, and the comments are dispatched as a follow-up execution in the same session (`spawn_follow_up`; denied tools return as `UserFeedback` entries). Executors can also pause mid-run for tool/question approvals (`crates/executors/src/approvals.rs`). PR creation goes through a `git-host` trait over the `gh`/Azure CLIs with AI-generated descriptions; merges are tracked as typed records (`Merge::Direct | Pr`, status Open/Merged/Closed) — but a human clicks create-PR and merge.
- **State & surfaces.** Single SQLite file, sqlx compile-time-checked queries; Rust types generate the TS types via ts-rs (`shared/types.ts`), so API drift is a build error. A separate cloud variant (`crates/remote`, Postgres + ElectricSQL, plus ~10 `relay-*` crates) is layered on top and is what is being sunset. An MCP server (`crates/mcp/task_server`) exposes task tools so an *external* agent can drive the board.

## Against the V2 criteria

**Predictable — strong at the execution layer.** Typed status enums, deterministic branch/worktree per attempt, every run a queryable record with a reason and an exit code. Nothing about a run's *mechanics* is prose.

**Clean — strong hygiene, one growing tax.** ts-rs single-source types, isolated per-agent modules, rustfmt/clippy discipline. The tax: log normalizers are the largest files in the repo (3.3k + 3.0k + 1.6k + 1.3k lines) — every new CLI adds a bespoke parser that drifts with that CLI's output format.

**Simple — the core yes, the repo no.** Task→Workspace→Session→ExecutionProcess is a genuinely small model. The shipped repo is not: 33 crates, two frontends, and a cloud/relay stack roughly doubling the surface for a feature (multiplayer remote) a small factory doesn't need.

**Resilient — record-and-surface, not recover.** Exit monitors, kill support, orphan-worktree cleanup, failed processes preserved with logs. But there is **no retry anywhere** (no retry logic in the container/services layer), no re-dispatch, no baseline/environment classification: a failed run is a terminal state waiting for a human to read it.

**Self-operating — deliberately not.** This is the sharpest contrast with a factory: **no task dependencies, no scheduling, no auto-advance, no CI gate in the loop** (zero matches for dependency/cron concepts in the DB layer). Every transition — start, follow-up, approve, PR, merge — is a human click. The trait even has `spawn_review`, but no server code calls it: agent self-review was stubbed, never wired. Vibe Kanban is a cockpit for a human running many agents; it stops exactly where V2 starts.

## 3 most steal-worthy ideas

1. **The executor trait + normalized log stream.** One interface (`spawn` / `spawn_follow_up` / `spawn_review`) and one `NormalizedEntry` format across 10+ CLIs makes harness/model a per-worker config choice and gives UI, audit and metrics a single input. Budget honestly for the normalizer tax — it is the price, and it recurs per CLI version.
2. **Execution processes as typed data.** Setup/agent/dev-server/cleanup as first-class run reasons, each with status and exit code in the DB, per-repo setup/cleanup scripts included. This is the substrate a V2 reconciler needs: you cannot replace dead work you cannot see, and here every unit of work is a row.
3. **Worktree-per-attempt as a platform feature, with lifecycle hygiene.** Branch + worktree per workspace, live diff, auto-commit on completion, scripted cleanup and expired-workspace reaping — isolation and teardown solved in code, never left to prompt instructions or agent good behaviour.
