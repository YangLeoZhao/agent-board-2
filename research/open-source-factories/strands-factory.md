# Strands Factory — Code Study

**Repo:** https://github.com/strands-agents/devtools/tree/main/strands-factory (factory lives in the `strands-factory/` subdir of the devtools monorepo). Apache-2.0, v0.1.0, "Development Status: 3 – Alpha," released Nov 30, 2026. **Correction to the brief:** the factory code is Python, built on the Python Strands Harness (`strands-harness>=0.5.0,<0.6.0`); the Rust harness/SDK is a separate repo that this factory's own deployment ("Strandly") happened to write.

## Size

511 files. Python ≈88,100 LOC total: ~42,200 production (harness 98 py files, CDK infra, dashboard API, sandbox, CLI) and ~46,000 test LOC — 141 test files, 2,614 test functions, with fakes for AgentCore/S3/models (`tests/fake_agentcore.py`, `scripted_model.py`). Dashboard adds ~17,600 LOC TS/TSX. Largest file: `harness/src/strandly/sandbox/runtime.py` (2,762 lines); next `serve/agentcore_app.py` (1,420), `ops/schedules/service.py` (1,214), `tools/github_guardrails.py` (727). Core deps are lean: `strands-agents[openai,anthropic]`, `anthropic[bedrock]`, `pydantic`, `graphql-core`; AWS CDK/Bedrock AgentCore/boto3 are optional extras.

## Architecture map

- **One agent, no workflow graph.** Every surface funnels into `core/agent.py: assemble_agent()` wrapping `create_harness()`; model/tools/prompt are constants in code, not config. The orchestrator decides what a job is and delegates via a `subagent` tool across three model tiers (`fast`=Haiku, `default`=run model, `advanced`=Fable at max effort); subagents start with clean context and a short brief.
- **Workflows are prose skills.** 14 packaged skills (`skills/{triage,first-response,bug-verify,implement,code-review,dependabot-review,port,release-notes,e2e-test,…}`), each a `SKILL.md` protocol plus role prompts (reviewer, adversarial-tester, api-bar-raiser, reproducer) and a `GOALS.md` of acceptance criteria.
- **Quality loop.** `plugins/goal.py` runs a critic over the SDK GoalLoop — unlike the stock judge, the critic gets the actor's tools and sandbox "so claims are checked, not trusted" — verdict PASS/RETRY/BYPASS, criteria = the GOALS.md of every skill used, capped at `GOAL_MAX_ATTEMPTS` (3).
- **Two runtimes.** Agent runtime (AgentCore microVM) holds the GitHub write token, config secret, sessions, memory — and has **no shell**. Every shell/file tool crosses to a separate sandbox runtime (EC2, one persistent 40 GiB EBS workspace per session, idle-stop 1 h, delete after 5 days) that holds only a narrower git credential. Agent refuses to start without a sandbox.
- **Triggers.** GitHub via a polling Lambda (`ops/lambdas/mention_poller/`, notifications API + DynamoDB dedup backstop, fail-closed dispatch, 👀 ack reaction); Slack ingress Lambda; portal/CLI/ACP/MCP; a GitHub Action. Schedules: DynamoDB job store + one EventBridge schedule per job (`ops/schedules/`, 1,214-line service), fire-and-forget with `queueStrategy: "reject"` if the session is busy.
- **State.** Session snapshot + context stash in S3 (fail-closed), verbatim transcript and long-term team/personal memory in AgentCore Memory (fail-open), run ledger/work products/people directory in DynamoDB. Session id is derived deterministically per GitHub item (`gh-<owner>-<repo>-<sha8>-<kind>-<number>`), so any surface resumes the same thread; context manager summarizes old turns and offloads large results to the stash.
- **Failure handling.** `core/retries.py` widens model-call retries to transient infra errors (classified by error text, backoff 8 s→120 s); `ops/lambdas/stuck_runs.py` scans the ledger, gauges runs stuck >30 min, and reaps orphans past max lifetime to `failed`.

## Against the V2 criteria

**Resilient — strong.** Stuck-run reaper, transient-error retry with history intact, fail-closed session store and schedule flags, dedup backstop so a crashed poll doesn't double-dispatch, sandbox self-pruning at 85% disk. Weak: GitHub ingress is polling, not webhooks (latency, API budget); several stores fail open (transcript/memory), so audit history can silently gap.

**Self-operating — mixed.** Scheduled hygiene jobs, self-managing sandbox TTL, alarms + independent write-audit are genuinely autonomous. But merge is *never* autonomous: the bot is deliberately an outside contributor (not an org member, fork-based PRs) and branch protection requires a human approver — autonomy is capped by design. Deployment also demands a dedicated AWS account, ~17 CDK stacks, hand-placed tokens; it's a reference architecture, not a turnkey system.

**Predictable — weakest axis.** There is no state machine for a ticket's life; behaviour is whatever the orchestrator LLM infers from SKILL.md prose plus a prompt composed in `core/prompt/compose.py`. The GOALS critic is itself an LLM. Two runs of the same issue can take different paths; correctness rests on the critic loop and human review, not on deterministic gates.

**Simple — split verdict.** Conceptually very simple: one agent factory, one loop, skills as folders, "deployments differ only in identity." Operationally heavy: two AgentCore runtimes, S3 + DynamoDB + AgentCore Memory, EventBridge, Cognito, ~17 CDK stacks — a lot of AWS surface for a small team to own.

**Clean — strong.** Test LOC exceeds production LOC; heavy doc-comments explain *why* (e.g., guardrail classification rules); docs (architecture/security/operations) are unusually honest about limits ("does not prevent prompt injection; it limits what an injected instruction can reach"). Blemish: `sandbox/runtime.py` at 2,762 lines is a monolith, and prompt/skill prose carries load-bearing logic that tests can't reach.

## 3 most steal-worthy ideas

1. **Buy autonomy with permissions, not prompts.** Split the decider from the executor: agent holds credentials but no shell; sandbox holds a shell but no secrets; the GitHub identity is an outside contributor that *cannot* push, so hours of unsupervised work are safe by construction. Directly answers V1's fused-tick/permission-coupling failures.
2. **GOALS.md + tool-using critic.** Every workflow ships a written acceptance-criteria file, and a fresh-context critic *re-runs the deciding script/gates itself* before accepting (bug-verify: "a clean run of the wrong code path proves nothing"), bounded at 3 attempts. Verification as re-execution, not self-report — the opposite of V1's self-reported `MERGED`.
3. **Enforcement inside the tool layer, audited out-of-band.** `use_github` parses the GraphQL AST, resolves every mutation target to an allow-listed repo, refuses unresolved targets, throttles writes, and caps daily writes — and a *separate* scheduled job asks GitHub what the bot actually did and alarms on anything outside the allow-list, catching even a leaked token. Gates as code at the single choke point, plus an independent check that the gate worked.
