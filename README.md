# agent-board-2

Software factory v2: core loop, TLA+-verified state machines. A ticket goes from
approval to a merged pull request, and TLC checks every state transition in CI.

- [DESIGN.md](DESIGN.md): the design, what TLC proves, and the build order.
- [spec/](spec/): the TLA+ specs, the source of truth for every state transition.

Check the specs (needs Java 11 or later):

    scripts/fetch-tlc.sh && scripts/tlc.sh

Status: the shared types, the reducers of all three specs, `step` and the runner are built; the runner's Lima sandbox is built and awaiting its Mac checks. There is no server yet.

## Research

- [V2 technical design](research/v2-tech-design.md) — every primitive, its fields and states, and how they work together (proposal, Dec 6, 2026).
- [V2 setup walkthrough](research/v2-setup-walkthrough.md) — the setup only Leo can do, as a step-by-step script for Muse.
- [V2 build issues](research/v2-build-issues.md) — the source text of the twenty GitHub issues that build the design.
- [Agent Board V1 — deep analysis](research/agent-board-v1-analysis.md) — what V1 did well, what must be rethought, and the V2 recommendations (Dec 5, 2026).
- Open-source factory studies (in `research/open-source-factories/`): code-level studies of Fabro, Strands Factory, SuperPlane, Mastra Factory and Warp Factories, each judged against the V2 criteria (resilient, self-operating, predictable, simple, clean), plus a comparison synthesis.
