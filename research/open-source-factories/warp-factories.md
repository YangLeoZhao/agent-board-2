# Warp Factories — Study Report

**Method note:** everything below comes from reading files as text and from Warp's public docs — no scripts were executed. Numbers are from file reads/listings, not a full `wc` pass.

## What's public — and what isn't

- **Public:** `github.com/warpdotdev/warp-factory-examples` (MIT) — 22 complete factory definitions plus validation tooling. Also `github.com/warpdotdev/warp-factories-skills` — installable Agent Skills for setting factories up.
- **Not public:** the entire runtime — orchestrator ("warp-server"), cloud runner fleet, Foreman routing, scorer/benchmark execution, dashboard. The examples repo's own validator admits this: it "never parses YAML," it ships file bytes to `app.warp.dev/api/v1/factory-files/validate` because "warp-server owns the Factory file format." So code-level judgment applies to the *definition layer only*; runtime claims rest on docs.

## Size

~250 files across both repos, but almost none are code: 22 example factories, each a small tree of `factory.yaml` + `workers/*/worker.md` + `automations/*/automation.md` + `runners/*.yaml` + `scorers/*/scorer.md` + `skills/`. The only executable code is five Python files in `scripts/` (validator ≈490 lines, a conventions checker, a default-blueprint verifier, three test files for those). Definitions are the product; the biggest "file" is prose — the default blueprint's `factory.yaml` embeds stage prompts running to hundreds of lines each.

## Architecture map

- **Definition as code:** a versioned tree rooted at `factory.yaml` (`schemaVersion: v1alpha1/v1alpha2`). It declares repositories, integrations (Slack/Linear/Jira/Teams), secrets and MCP servers (named references, values injected only at run time), `credentialStrategy`, worker defaults, and the blueprint. Hosted Warp-managed or in your own GitHub/GitLab/Azure repo — merges to the linked branch update the live factory, gated by a `warp/factory-config` CI check.
- **Blueprint = explicit state machine:** stages each bind a worker, declare `inputs:`/`outputs:` contracts, an inline prompt, and transitions as `- stage: X / when: <natural-language condition>`. Stages can nest (the default blueprint's `work` stage contains triage/spec/implement/review sub-stages). Workers are forbidden from choosing the next stage — they return declared outputs and the blueprint's edges decide.
- **Workers:** `workers/<name>/worker.md` — YAML frontmatter (role, runner, model *or* harness, per-worker secrets/MCP) over a Markdown procedure. Exactly one `FOREMAN` routes all intake and is the only user-facing communicator; specialists never talk to the user directly.
- **Multi-model/harness:** `model` (Warp Agent harness shorthand) and `harness` are mutually exclusive per worker. The multi-harness example runs Foreman on Warp Agent, implementer on Claude Code (`harness: {type: claude, model: opus}`, auth via managed secret), reviewer on Codex (`gpt-5.3-codex`, `reasoningLevel: high`) — cross-family adversarial review is a config choice, and per-worker secret declarations *replace*, never merge, inherited ones.
- **Runners:** declarative (`instanceShape` vcpus/memory, platform, docker image), cloud Linux/macOS or self-hosted via `workerHost`.
- **Evals (the distinctive piece), three layers:**
  1. **Scorers** — LLM judges defined as code (`scorers/<name>/scorer.md`): frontmatter names target workers, categorical labels mapped to numeric scores, `passingScore`, `samplingRate` (e.g. 25%), and a cheap judge model (Haiku). The shipped default factory carries six (Code Quality, Efficiency, Procedure Compliance, Stage Transition Compliance, Task Compliance, Verbosity).
  2. **Benchmarks** — suites of fixed tasks (prompt + "Correctness criteria," repos pinnable to exact commits; tasks can be captured from real completed runs, with the Foreman drafting the task for human review). A run compares *setups* — production vs. a definition branch vs. model/harness/runner overrides — across repetitions, scored by a built-in Correctness scorer plus chosen Scorers, reporting quality-vs-cost with an overall recommendation. Runs snapshot their inputs so later suite edits don't rewrite history.
  3. **Self-improvement** — a scorer flagged `selfImprovement: true` (plus `failedRunThreshold: 3` in `factory.yaml`) triggers investigations that open PRs proposing changes to the app code *or the factory's own definition*, which then go through the same benchmark-before-adopt loop.
- **Reporting:** a Dashboard tracks runs, PRs opened/merged, **autonomy** (share of merged PRs needing no human code push), PR cycle time by stage, and **cost per PR** (median, by size band) — explicitly framed as a comparison metric, not billing.
- **Human gates & failure handling:** gates are first-class blueprint constructs — a gate has a prompt and required `outputs:`; "a question or unrelated reply leaves the gate open," and a revised spec needs a *new* approval at the new revision. Delivery is explicitly not merge evidence: a separate completion stage reports merged *only* from verified merge state, and closed-without-merge routes back to handoff. Blocked benchmark trials stay Blocked but can still be scored on their evidence; scoring errors are distinguished from failing verdicts and can be rescored without re-running trials.

## Judged against the V2 criteria

**Strengths**
- *Predictable:* the workflow is a declared state machine with typed stage I/O contracts, not prompt folklore; path-is-identity naming (`workers/<name>/…`) and replace-don't-merge inheritance make config diffs reviewable like code.
- *Clean/simple:* one small schema, three file kinds (YAML config, frontmatter+Markdown workers, Markdown scorers). Zero runtime dependencies for the user.
- *Measurement discipline:* scorers + benchmarks + cost/autonomy metrics are built in from day one, with an explicit one-change-at-a-time improvement loop — exactly the "replay your own past tickets" principle, productised.
- *Honest failure semantics* in the visible layer: fail-closed validation (the script refuses to guess when the server is unreachable), merge-evidence separation, blocked-but-scorable trials.

**Weaknesses / gaps**
- *Resilience and self-operation are unverifiable:* leases, retries, runner failure, queueing — all inside the closed server. What *is* visible is not reassuring on its own: stage transitions are natural-language `when:` strings evaluated by an LLM (the Foreman), so routing predictability ultimately rests on model judgment, the thing V1 learned to distrust.
- *Prompt-as-control persists:* stage behaviour is enormous inline prose (the default blueprint's triage/spec/implement prompts run to many hundreds of lines with hard limits buried in text — "at most 5 short sentences," "never merge"). Scorers are themselves LLM judges — our own research pass noted Spotify built exactly this, never evaluated it, and removed it; Warp mitigates with sampling and cheap judges but the judge-reliability problem is inherited, not solved.
- *Vendor gravity:* paid plan for GitHub-hosted definitions, runs and metrics live in Warp's web app (not the definition repo), costs partly estimated, and the format is `v1alpha` — pre-stable, with a legacy `agents/` layout already coexisting with `workers/`.
- *No visible merge gate:* examples end at "a human merges"; there's no equivalent of V1's trial-merge + full-suite CI gate as the merge decider — review is advisory prose findings.

## 3 most steal-worthy ideas for the V2 rebuild

1. **Blueprint as data: a stage graph with declared input/output contracts per stage, where workers return outputs and never choose the next stage.** This is V1's FACTORY_WORKFLOW discipline made structural — the state machine becomes a file you can diff, validate, and replay, instead of a 69k-char manual sessions re-read.
2. **Scorers + benchmarks on your own history as the config-change gate.** Define 4–6 cheap sampled LLM scorers (task compliance, review quality, stage-transition compliance) as versioned files, and require any model/harness/prompt change to beat the incumbent on a fixed suite of past tickets before it lands — with cost-per-merged-PR and autonomy as the headline numbers. Warp's suite format (prompt + correctness criteria + pinned commits, tasks captured from real runs) is directly copyable.
3. **Gates as typed objects with revision-bound approval.** A gate declares what question is asked and what outputs close it; unrelated replies leave it open; a revised artifact needs a fresh approval at the new revision. This kills V1's whole class of "was that an approval?" prose-parsing bugs while keeping the human exactly where Leo wants them: plan approval, promotion, exceptions.
