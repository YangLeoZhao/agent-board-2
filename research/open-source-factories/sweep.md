# Sweep — Factory Study

**Repo:** https://github.com/sweepai/sweep. Created Jun 14, 2023 — the original issue→PR bot. **Health: legacy, not archived.** 7,698 stars, 462 forks, 755 open issues, last push Sep 18, 2025 — and that commit is a README announcing the pivot to a JetBrains plugin. The org's active repos are now `jetbrains_plugin`, `vscode-nes`, `cursortab.nvim`: the company abandoned issue→PR for IDE autocomplete. **License caveat:** the LICENSE is Sweep's Enterprise Edition license — production/commercial use requires a paid subscription; only parts are MIT. It is source-available, not open source.

## Size

527 files. Python ≈31,200 production LOC (`sweepai/` + `sweep_chat/`) + ~4,000 LOC in `tests/` plus co-located `*_test.py` files — only ~115 `def test` functions total, thin for the surface. Chat frontend (Next.js) ≈6,400 LOC TS/TSX. `requirements.txt` runs 672 pinned lines (Anthropic, OpenAI, Cohere, Voyage, PyGithub, pymongo, redis, PostHog…). Largest files: `core/sweep_bot.py` 1,554 · `agents/modify_utils.py` 1,433 · `core/review_utils.py` 1,387 · `core/prompts.py` 1,316 · `handlers/on_ticket.py` 736.

## Architecture map

- **Intake:** a FastAPI app (`sweepai/api.py`) receiving GitHub App webhooks (HMAC-validated) plus a Jira webhook. Behaviour modes (slow/fast/sandbox/subissues) are parsed out of the issue *title string* by `strip_sweep`.
- **Dispatch:** raw in-process Python threads, one per (repo, issue). A new event **kills the previous thread via `ctypes` `PyThreadState_SetAsyncExc`**; comments go through an in-memory priority queue. No durable queue, leases, or job records — a restart loses everything in flight.
- **Pipeline** (`handlers/on_ticket.py`): validate issue → clone → code search → plan → modify → validate → PR, narrated by editing one progress comment with emoji reactions.
- **Code search — its real 2023 moat:** lexical search (`core/lexical_search.py`) + an embedding index (`core/vector_db.py`: syntax-aware chunking, Voyage/OpenAI embeddings, a custom numpy index disk-cached) → LLM listwise reranking (`openai_listwise_reranker.py`, 945 LOC) → context pruning (`context_pruning.py`, 1,080 LOC).
- **Planning/editing:** `sweep_bot.py:get_files_to_change` emits file-change requests **parsed from free-text LLM output** (`cleanup_fcrs`, `parse_patch_fcrs`); `agents/modify.py` generates edits applied via fuzzy diff. Near-duplicate planner variants exist per entry point: `…_for_on_comment`, `…_for_gha`, `…_for_test`.
- **Validation:** `utils/code_validators.py` runs parsers/linters over generated code (syntax errors, undefined names) and feeds errors back for auto-fix *before* the PR opens.
- **Feedback loops:** `on_comment.py` re-plans from PR comments/review comments with the diff as context; `review_pr.py` has Sweep review its own PR; `on_check_suite.py` + `on_failing_github_actions.py` download failing CI logs (GHA + CircleCI), clean them, poll for completion, and push fix commits.
- **Config/self-hosting:** per-repo `sweep.yaml` (branch, blocked dirs, `gha_enabled`, draft, free-text description + rules injected into prompts). Self-hosting is one Docker container — but `on_ticket` asserts a valid **enterprise license** unless run via CLI.

## Judgment vs the V2 criteria

- **Self-operating — its best axis, for its era.** Fully event-driven, and it closed *both* loops — review comments and CI failures — in 2023. But the watchdog that would kill hung runs (`delayed_kill`) is commented out in `api.py`; a stuck thread is a stuck ticket forever.
- **Resilient — weak.** Threads + ctypes kills + in-memory queues; no idempotency, no resume, no retry budgets. Supersede-by-kill is the one real idea: a newer event cancels stale work.
- **Predictable — weak.** The plan is regex-parsed prose; four planner forks drift independently; modes are smuggled through titles.
- **Simple — split.** One container, one legible module layout (handlers/agents/core/utils). Against that: god-files, a 1,316-line `prompts.py` as load-bearing text, and licensing/paywall checks (`is_paying_user`, `use_faster_model`) interleaved into the hot path.
- **Clean — mixed.** Pydantic entities and co-located tests, undermined by copy-paste pipelines and dead code.

**Aged well (every newer factory kept these):** webhook intake; closing the CI-failure and review-comment loops; parser validation before publishing; per-repo config with repo-specific rules; lexical+embedding+rerank code search. **Abandoned:** free-text plan parsing (→ typed stage outputs), threads as a job system (→ leased durable jobs), the author bot reviewing its own PR as the quality gate (→ independent review + CI as decider).

## 3 steal-worthy ideas / cautionary lessons

1. **Steal: the mechanical CI loop.** Download failing logs, clean them, generate a fix, push to the same branch. Cheapest autonomy multiplier there is — but bound it with an attempt budget in code; Sweep's is unbounded prompt-side behaviour.
2. **Steal: validate before you publish.** Parsers/linters over generated edits, errors fed back for repair pre-PR. Deterministic and cheap — the seed of "execution is the gate."
3. **Cautionary: the job system is the product.** Best-effort threads meant no duplicates, no lost runs, and no zombies were all unguaranteed — and copy-pasting the planner per trigger is how four pipelines drifted apart. One typed pipeline, many triggers, durable leased jobs underneath.
