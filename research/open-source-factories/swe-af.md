# SWE-AF (AgentField) — Code Study

**Repo:** https://github.com/Agent-Field/SWE-AF (Apache-2.0). Created Feb 2026, 337 commits, ~1,148 stars, **zero releases**, self-described "Public Beta," version 0.1.0. It is a *node* on the separate AgentField control plane, not a standalone system.

## Size

| Measure | Value |
|---|---|
| Tracked files | 1,815 — but 707 are `.jsonl` run logs (examples/benchmarks) and 281 are Markdown |
| Python (`swe_af/`) | **20,837 LOC**; all Python incl. examples 55,066 |
| Python tests | **30,593 LOC, 85 files, 1,402 test functions** — test code exceeds production code |
| Go reimplementation (`go/`) | **66,661 LOC**, 247 files, plus committed prebuilt binaries in `go/bin/` |
| Largest Python files | `swe_af/app.py` 2,381 · `execution/dag_executor.py` 2,005 · `reasoners/execution_agents.py` 1,832 · `execution/schemas.py` 1,490 · `execution/coding_loop.py` 1,222 |
| Dependencies | Remarkably lean — 5: `agentfield>=0.1.145`, `pydantic>=2`, `claude-agent-sdk==0.1.20` (hard-pinned), `hax-sdk` (HITL), `python-dotenv`. All heavy lifting is delegated to the AgentField control plane and external harness CLIs (Claude Code, Codex, OpenCode, AForge, Command Code) |

## Architecture map

- **One call, six phases.** `POST /execute/async/swe-planner.build` → Plan+GitInit (parallel) → Execute Issue DAG → Verify→Fix-Issues loop → Finalize → Push + PR. A second entry point, `implement_issue`, skips planning and runs only the coding loop on an isolated branch for caller harnesses.
- **Planning chain:** PM → PRD; Architect → design; Tech Lead reviews in a bounded loop — **on exhaustion the last revision is auto-approved** ("the system never blocks on infinite review cycles"); Sprint Planner emits a `PlannedIssue` DAG (acceptance criteria, file manifests, and an `IssueGuidance` block whose `needs_deeper_qa` flag routes risk); Issue Writers fan out in parallel.
- **DAG scheduling:** Kahn's algorithm sorts issues into dependency levels (`_compute_levels`; a cycle is a hard failure). Issues within a level run concurrently via `asyncio.gather`, each in its own **git worktree** on branch `issue/{NN}-{slug}`. Between levels sits a fixed 10-step barrier: worktree setup → execute → classify outcomes → merge gate → integration-test gate → debt gate → split gate → replan gate → **checkpoint** → advance. `_validate_file_conflicts()` pre-scans each level for same-file collisions and hands them to the Merger as annotations.
- **Three nested control loops, all budget-capped:** inner coder↔reviewer (`max_coding_iterations` 5; flagged issues take a 4-call path — coder → QA + reviewer in parallel → synthesizer emitting FIX/APPROVE/BLOCK); middle Issue Advisor (retry-modified / retry-approach / split / **accept-with-debt** / escalate; max 2); outer Replanner (continue / modify-DAG / reduce-scope / abort; max 2). If the Replanner itself crashes, the fallback is CONTINUE, not abort.
- **Merger:** `run_merger` (`reasoners/execution_agents.py:751`) is an *LLM agent* with bash/read/grep that semantically merges issue branches into the build's integration branch using PRD + architecture + conflict annotations — not a mechanical `git merge`. One retry, then branches are marked unmerged. (Worktree setup, by contrast, has a deterministic fast path, `execution/git_fast_path.py`, with the agent as fallback.) SWE-AF never merges to main: the deliverable is a PR on the integration branch.
- **Checkpoint/resume:** the full `DAGState` (Pydantic, `execution/schemas.py:342`) is serialized to `.artifacts/execution/checkpoint.json` at every level boundary (`dag_executor.py:826–845`); `resume_build` (`app.py:2314`) reloads it and re-enters `execute(resume=True)`, skipping completed levels. **State storage is just the filesystem** (`.artifacts/{plan,execution,verification}`) plus git branches; execution tracking lives in the AgentField control plane. No database of its own.
- **Verification — mostly judgment, one execution gate.** QA is an agent that writes and runs tests; the reviewer is read-only LLM judgment; the synthesizer is LLM-only (no tools); the Verifier checks PRD acceptance criteria. The one hard execution gate is post-PR: `execution/ci_gate.py` (670 lines, backed by a 1,390-line test file) polls `gh pr checks` to a conclusive state and, on failure, runs a bounded fix-and-repush loop (`max_ci_fix_cycles` 2) whose agent is explicitly forbidden from skipping, xfailing, or loosening tests. Exhausted → PR stays open with red checks for a human.
- **Failure handling:** `execution/fatal_error.py` (373 lines) classifies harness errors — billing/auth patterns abort the build immediately; everything else is retryable. Per-agent timeouts (2,700s) and turn budgets (150) bound every invocation.
- **Human gates: essentially none, by design.** The only real one is optional — a plan-approval gate via Hax (`swe_af/hitl/`, `hax-sdk`), auto-enabled only when `HAX_API_KEY` is set, with a per-build question budget; when disabled, `ask_user` is silently skipped (`hitl/wrapper.py:110–114`). The implicit final gate is the PR itself, which a human merges.

## Against the V2 criteria

**Resilient — strong.** Checkpoint at every barrier, exact-point resume, fatal-vs-transient error classification, every loop budget-capped, replanner-crash degrades to CONTINUE. Weak: the checkpoint is a single local JSON file and the README concedes "artifact writes are best-effort" — lose the workspace and the build's state is gone; no locking against a double-resume.

**Self-operating — the strongest of any factory studied.** Zero required human gates, an autonomous CI-fix loop, and typed debt instead of stalls. The cost is literal: a typical build is 400–500+ agent invocations.

**Predictable — weakest axis.** The DAG is deterministic (Kahn levels, pre-computed conflicts, a genuinely mechanical CI gate), but the plan *mutates itself at runtime* by LLM decision (advisor splits, replanner restructuring), acceptance criteria can be relaxed by an agent, and architecture review auto-approves on exhaustion. Liveness is systematically preferred over determinism.

**Simple — split verdict.** Conceptually clean: one entry point, five dependencies, filesystem state, typed Pydantic schemas on every agent I/O. Operationally it is two full implementations (21k Python + 67k Go LOC registering under the same node IDs), five harness runtimes, and a separate control plane; the runtime/model auto-selection cascade is so convoluted the README spends pages on provider-by-provider caveats.

**Clean — mostly.** Test LOC > production LOC; the CI gate's classifier is small, pure, and heavily tested; docs are unusually candid. Blemishes: committed binaries in `go/bin/`, 707 log files in-repo, two ~2,000-line core files, and beta signals everywhere (no releases, hard-pinned SDK with a comment citing an upstream streaming bug).

## 3 most steal-worthy ideas

1. **Level barriers that end in a checkpoint.** Topological levels + a fixed gate sequence (merge → integration-test → debt → split → replan → checkpoint) means every level starts from a clean, merged, tested state, and resume is just "reload JSON, skip finished levels." This is V1's leased-job model with the recovery story V1 never had.
2. **Typed debt as the currency of partial failure.** `accept_with_debt` produces severity-rated, typed debt items that are *propagated into downstream issues as `debt_notes`* and printed in the final PR body. Scope compromises become structured data a reviewer can accept or reject — never silent drops, never prose.
3. **The post-PR CI gate with an anti-cheat fix loop.** Watch the real GitHub checks to conclusion; let an agent fix failures under an explicit no-skip/no-loosen rule and a hard cycle cap; then leave the PR open and red for a human. Verification anchored in execution (the repo's own CI) rather than in any agent's verdict — the exact opposite of V1's self-reported `MERGED`.
