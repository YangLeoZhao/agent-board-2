# More open-source software factories — triage list

Scout pass, Dec 5, 2026 (stats verified against the GitHub API). These were found but not given full code studies; the strongest were promoted to full studies in this folder (DoorDash Agentic Orchestrator, shipmill, Optio, zeroshot, Fusion, SWE-AF, ai-software-factory (Cole Medin), software-factory (nicolasmelo1)).

## Verified real, not deep-studied

- **GitHub Agentic Workflows** (github/gh-aw, MIT, ★5,791) — markdown-defined agentic workflows compiled to locked-down GitHub Actions; a pipeline toolkit, not a board/queue factory.
- **Andon** (mitaku/andon, Apache-2.0, ★230) — one-person factory, kanban→review→merge.
- **CodeAF** (Agent-Field/CodeAF, Apache-2.0, ★897) — single-binary factory harness tuned for open models.
- **factory (Addy Osmani)** (github.com/addyosmani/factory, MIT, ★426) — installs a factory *operating model* into a repo: issues become a work queue, scheduled agents triage, implement, test, review and open draft PRs. Factory-as-configuration rather than a platform; Osmani coined the "light factory" framing; slower commit cadence.
- **ai-software-factory (piomin)** (github.com/piomin/ai-software-factory, **no license file detected**, ★240) — issues and PR comments become PRs via OpenCode agents running as Tekton pipelines on Kubernetes/OpenShift with an in-cluster vLLM model and a build-test-verify gate before human approval. Full factory on a completely different substrate (CI-native, self-hosted models) — interesting contrast, but the missing license needs resolving before any reuse.

## Near-misses rejected

- **SWE-agent / mini-SWE-agent** (MIT, ★20,924) — single-agent harness; batch mode is benchmark evaluation, no tracker, board or merge gates.
- **AutoCodeRover** (★3,108) and **Agentless** (MIT, ★2,139, untouched since Dec 2024) — research prototypes for issue resolution; no factory machinery.
- **goose** (Apache-2.0, ★57,341), **claude-squad** (AGPL-3.0, ★8,931), **Crystal** — single-agent assistant / parallel session managers; the human is the orchestrator.
- **Conductor** — closed source (Melty Labs).
- **Taskmaster AI** (★28,597) — task-decomposition aid inside one agent's session; license is source-available, not OSI.
- **Devika** (MIT, ★19,546) — single-agent Devin clone, stalled since Sep 2025. **GPT-Engineer** — repo archived.
- **MetaGPT** (★71,575) and **ChatDev** (★34,929) — multi-agent frameworks/simulated companies; they generate projects from a prompt, they don't run a tracker→PR pipeline.
- **StrongDM Attractor** (Apache-2.0, ★1,364) — a *spec* for a non-interactive coding agent, not a runnable factory (and flagged unmaintained). **loki-mode** — BUSL, source-available only. **Gas City** (gastownhall/gascity) — real and open, but it's Gas Town's parts repackaged as an SDK, so it belongs to the already-studied family.

**Source worth bookmarking:** varun1505/awesome-software-factories — a maintained curated list in exactly this space; several finds above came from it.
