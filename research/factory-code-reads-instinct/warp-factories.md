# Warp Factories (warp.dev/factories)

**Not a codebase read.** Source read: the public product page https://www.warp.dev/factories (fetched Dec 5 2026). The `warpdotdev/warp` GitHub repo is the terminal client; I did not find the Factories platform source there. `warpdotdev/warp-factory-examples` and docs.warp.dev/factories exist but I did not read them. Leo typed "wrap factories"; this assumes Warp.

## What the page says
- "Open infrastructure for teams to build measurable, self-improving software factories." Factories as code in a `factory.yaml` (`schemaVersion: v1alpha2`).
- The file defines name and alias (the Foreman's @-handle in Slack and Linear), repositories, secrets (encrypted at rest, injected as env vars during runs), MCP servers, integrations (Slack, Linear), `agentDefaults` (model, runner, environment) and a `selfImprovement` block (reviewer type, failed-run threshold).
- A **blueprint** is a staged graph: a Foreman worker routes work through stages (triage, plan, implement, review, recap), each with a worker, a prompt file, and `to:` transitions with natural-language `when:` conditions.
- Observer agents score runs and open PRs against the factory config. Access by API, CLI, SDK, MCP, web, mobile.

## Takeaways (from the spec shape only)
1. The whole factory, including roles and stage routing, is one declarative file in version control.
2. A self-improvement loop where the config changes via PR.
3. Transitions are described in prose and decided by an agent, so routing is less deterministic than Fabro's graph.

## Unknown
Execution model, state storage, failure handling, licensing of the platform. Treat the architecture as unverified.
