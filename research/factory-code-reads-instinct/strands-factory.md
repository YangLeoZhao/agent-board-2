# Strands Factory (strands-agents/devtools, `strands-factory/`)

Source read: shallow clone of `main`, Dec 5 2026. Python harness, CDK infra, React portal. Read: README, `docs/architecture.md`, first part of `docs/security.md`, the launch blog post (strandsagents.com/blog/introducing-strands-factory), code map and sizes. Not read: the agent loop code, `use_github` implementation, CDK stacks, the Rust harness it depends on. Open-sourced Nov 30 2026, labelled experimental.

## What it is
A reference architecture for one autonomous maintainer agent per deployment, on AWS (Bedrock AgentCore Runtime). Triggers: GitHub mentions, Slack DMs, web portal, CLI, ACP, MCP, EventBridge schedules.

## Architecture
- **One agent, no workflow graph.** "There's one orchestrating agent. It decides when to delegate." Subagents run in the background with fresh context and role-narrowed tools (reviewer has no write tools; adversarial tester has no GitHub tool). The agent configuration is constants in code, not options, so behavior is reviewable in one place.
- **Two runtimes.** Agent runtime holds credentials, sessions and memory and has no shell. Sandbox runtime (persistent EC2 instance and 40 GiB volume per session) runs every model-written command and holds no secrets. If no sandbox is configured, the agent refuses to start.
- **Ingress authorizes before the agent sees anything.** Ingress Lambdas check allow-list, people directory, org membership; the people directory is not readable by the agent.
- **Sessions are durable and keyed by source:** one per GitHub item, Slack thread or chat; `gh-<owner>-<repo>-<h8>-<kind>-<number>`. Snapshot in S3 (fails closed), transcript in AgentCore Memory (fails open), run ledger and dedup in DynamoDB.
- **GitHub identity is an outside contributor.** No org membership; pushes to its own fork and opens PRs; a maintainer must approve. Every GitHub write is checked per call against a managed-repositories list and an allow-list of operations; an independent audit job asks GitHub what the bot's account did and alarms on writes outside allowed owners.
- **Scheduled work** via EventBridge plus a DynamoDB table that wins at fire time.
- **Context management.** Old turns summarized, large tool results offloaded and retrievable.
- **Reviews run experiments:** same test against base and head commits.

## Design decisions worth noting
1. Safety through privilege reduction at every hop; the doc states it does not prevent prompt injection.
2. Let the model orchestrate rather than encode a pipeline.
3. Credentials and sandbox in separate runtimes.
4. Merge authority stays with GitHub branch protection and a human approver, not with the factory.
5. Independent audit of the agent's own actions.
6. Fail-closed vs fail-open chosen per store.

## Against the V2 criteria
- Resilient: medium. Durable sessions; depends on AWS services.
- Self-operating: strong for maintenance tasks (triage, review, scheduled jobs); it does not run a backlog queue.
- Predictable: weak by design. The model decides delegation; predictability comes from permission boundaries, not control flow.
- Simple: medium for concept, weak for deployment (CDK stacks, Cognito, AgentCore).
- Clean: good security docs.

## Caveat
It is a maintainer agent, not a backlog-to-merge pipeline. Heavy AWS lock-in.

---

# Deeper read (second pass)

Additionally read: `harness/src/strandly/core/agent.py` (first 80 lines of 322), top of `plugins/goal.py` and `tools/github_guardrails.py`, constants, directory layout of harness, skills and ops lambdas. Not read: the Rust harness, the Strands SDK, CDK stacks, the portal, most of `schedule.py`, `subagent.py`, session store. About 10 percent of the Python harness.

## Additional details
- **Goal loop with a tool-using critic.** After the actor finishes, a critic with the actor's tools and sandbox judges the work against a goal ("so claims are checked, not trusted"); verdict BYPASS (questions and research), PASS or RETRY; each skill has a `GOALS.md` that becomes acceptance criteria; max attempts bounded. The code carefully handles states where an agent is parked on an interrupt or has a pending cancel, so a goal retry does not resume a cancelled turn.
- **Background tasks.** Subagents run in the background with max concurrency 4, 2-hour task timeout, **subagent depth 1**.
- **GitHub guardrails are 727 lines.** GraphQL documents are parsed; a document that does not parse counts as a mutation; node ids are base64-decoded and resolved to their owning repository; a write whose target does not resolve to an allowed repository is refused; the caller's `query_type` label may raise the classification but never lower it.
- **Sandbox limits.** Command timeout default 30 min, max 60 min; idle timeout 1 h.
- **Ops lambdas** include `mention_poller`, `scheduled`, `schedules_api`, `slack_ingress`, `stuck_runs` and Slack alarms: GitHub is polled for mentions, there is a separate stuck-run detector.
- **Skills** are the process: triage, implement, code-review, bug-verify, port, release-notes, test-simplify, e2e-test, dependabot-review, first-response, integration-review, brief.
- **Capabilities switch on by credential presence**; the same code runs locally with fallbacks.

## What this tells V2
- Strands trades control flow for guardrails: predictability comes from permissions, a critic, and an independent audit, not from a state machine. That is the right model for a maintainer assistant and the wrong one for a merge queue.
- The GitHub write guardrail is worth copying in spirit: classify a write by what it can reach, fail closed on parse errors.
