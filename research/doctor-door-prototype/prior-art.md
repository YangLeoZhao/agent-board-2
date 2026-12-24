# Prior art for a factory "doctor" (researched 2026-12-24)

Evidence tags: **[P]** = page fetched and read through WebFetch (a small model's extraction of the page); **[S]** = seen only through web-search summaries/snippets (weaker; recheck before quoting).
Blocked by this cloud session's network settings: yegge.ai, factory.strongdm.ai, docs.openhands.dev. No original StrongDM post or Yegge essay was read.
"When / May / Bounds / Placement / Results" answer the five questions.

## A. AI factories and agent systems

### StrongDM software factory and Attractor
- [S] Code is not written or reviewed by humans; end-to-end scenarios are held outside the codebase, unseen by coding agents, and LLMs judge "satisfaction". https://simonwillison.net/2026/Feb/7/software-factory/ ; https://law.stanford.edu/2026/02/08/built-by-agents-tested-by-agents-trusted-by-whom/
- [P] Attractor spec (first 100k of ~104k chars): goal gates (`goal_gate=true` must succeed before exit), `max_retries` (default 0), `retry_target`/`fallback_retry_target`, exponential backoff capped 60s with jitter, `wait.human` gate with timeout default, and a supervisor node `stack.manager_loop` that observes/steers a child pipeline (45s poll, max 1000 cycles). No loop detection and no stall watchdog in the spec, only node timeouts. https://github.com/strongdm/attractor/blob/main/attractor-spec.md
- Placement/failure of the supervisor: not stated in what I read. Failure stories: none found.

### Gas Town (Yegge)
- When: a Go daemon heartbeat every 3 min; patrol agents (Witness per rig, Deacon town-wide, Boot to triage/check the Deacon). [P] https://github.com/gastownhall/gastown
- May: nudge, hand off to fresh session, restart, escalate, file bug beads. Design doc: restart-first, never auto-delete; three crashes on the same step -> stop respawning, create bug bead, mail the mayor; only the AI Witness judges "truly stuck"; "False positives (the 'Deacon murder spree' bug) are worse than slow detection"; thresholds: 30 min no progress/no output. Overlapping patrols watch each other. [P] https://github.com/gastownhall/gastown/blob/main/docs/design/polecat-lifecycle-patrol.md
- Escalation ladder: MEDIUM -> bead + mayor; HIGH -> + email human; CRITICAL -> + SMS. Unacked after 4h: severity raised and re-routed, max 2 re-escalations; `ack` stops it. [P] https://github.com/gastownhall/gastown/blob/main/docs/design/escalation.md
- Failures:
  - Deacon killed healthy workers mid-task; Yegge told users to run with no Deacon. [S] https://x.com/Steve_Yegge/status/2009108074062041255 ; https://steve-yegge.medium.com/gas-town-emergency-user-manual-cf0e4556d74b
  - Issue 4954: when the crash-loop detector trips for the Deacon it suppresses both restart and kill, so supervision is silently off, "for hours with no alert". [P] https://github.com/gastownhall/gastown/issues/4954
  - Issue 4953: a disk-space gate flapping around 95% with ~24GB free; blocked spawns counted against the respawn breaker, so three transient flips permanently skipped work. [P] https://github.com/gastownhall/gastown/issues/4953
  - Deacon created recovery work for state the operator had deliberately paused. [S] https://github.com/gastownhall/gascity-packs/issues/533
- A claim that the project was shut down in Sept 2026: **could not verify**.

### OpenAI Symphony (ticket-driven orchestrator, very close analogue)
- [P] (first 100k of ~108k chars) Deterministic orchestrator; stall timeout (default 5 min) kills the worker and queues a retry; backoff min(10s*2^(n-1), 5 min default); no cap on retry attempts found; `max_turns` 20 per session; reconciles against tracker state each tick and stops workers on terminal states; on refresh failure keeps workers running; retry timers are in memory and lost on restart; runs can end in a "Human Review" handoff. No diagnosing role. https://github.com/openai/symphony/blob/main/SPEC.md

### Factory.ai Droids / Missions
- [S] Orchestrator, workers, validators; a validation contract is written before code; when validators find problems the orchestrator **creates follow-up work to fix them**; one worker or validator active at a time; Mission Control shows budget use; longest run 16 days. https://docs.factory.com/missions/reference ; https://ai.engineer/talks/ow1we5PzK-o-production-multi-agent-architecture
- [S, third party, unconfirmed] For a stuck worker, pause the orchestrator and tell it to mark the item complete and move on. https://www.dilr.ai/blog/cognibl-factory-droids-alternative
- Caps on follow-up work: could not verify.

### Cognition Devin
- [S] API exposes `suspended` with a reason (inactivity, usage limits, payment, error), and running sub-states such as waiting for user; v1 has `blocked`. https://docs.devin.ai/api-reference/v3/sessions/get-organizations-session
- [S] Autofixes lint/CI failures; ignores bot comments by default to avoid endless feedback loops; docs warn "All bots" can loop. https://docs.devin.ai/product-guides/bot-comment-settings ; https://cognition.ai/blog/closing-the-agent-loop-devin-autofixes-review-comments
- Any automatic unsticking supervisor or attempt cap: could not verify.

### OpenHands
- [S] In-process stuck detector, on by default: repeated action/observation, repeated errors, monologue, ping-pong; can halt. https://docs.openhands.dev/sdk/guides/agent-stuck-detector (not fetched)
- [P] Hardcoded thresholds 4 / 3 / 3 / 6; on stuck the agent just stops with an error; legitimate polling tripped it. https://github.com/OpenHands/software-agent-sdk/issues/762

### SWE-agent
- [P] Retry loop stops on total cost limit, max attempts, or remaining budget below `min_budget_for_new_attempt`; the score variant has an LLM reviewer and stops after enough accepted. https://github.com/SWE-agent/SWE-agent/blob/main/sweagent/agent/reviewer.py

### GitHub Copilot coding agent
- [S] Stuck session times out after 1h; documented remedy is manual unassign/reassign. Workflows on its PRs need human approval by default (admins can turn off). https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/troubleshoot-cloud-agent ; https://github.blog/changelog/2026-03-13-optionally-skip-approval-for-copilot-coding-agent-actions-workflows/

### GitHub Agentic Workflows "CI Doctor"
- [P] Triggered by the event "CI workflow completed with failure" on main; read-only permissions; safe outputs only (create issue / comment); 10 min timeout; one open issue per root cause (comment instead of new); state confidence and what would confirm it; treat logs and issue text as untrusted. It diagnoses, it does not fix. https://github.com/githubnext/agentics/blob/main/workflows/ci-doctor.md
- [S] Safe-output caps (assign-to-agent max 1), `stop-after`, and bot-created items not re-triggering workflows guard against loops. https://github.github.com/gh-aw/specs/safe-outputs-specification/ ; https://github.github.com/gh-aw/reference/rate-limiting-controls/
- [S] Its own failure mode: runs that end with no terminal safe output. https://github.com/openvinotoolkit/openvino/issues/38614

### Cursor cloud agents / Google Jules (auto-fix CI on their own PRs)
- [S] Cursor: only own PRs, GitHub Actions; stops after 10 CI follow-ups, on a new human commit, or if the check already fails on the base commit; per-PR off switch. https://prod.cursor.com/docs/cloud-agent/capabilities ; https://www.learncursor.dev/learn/cursor-agents/cloud-agent-capabilities
- [S] Jules CI Fixer (2026-02-19) fixes failing checks on its own PRs. https://jules.google/docs/changelog/2026-02-19 . Attempt cap: could not verify from an official source.

### Sweep, Amazon Kiro / Q
- Sweep: [S] uses GitHub Actions results to fix PRs; retry cap could not verify. https://docs.sweep.dev/blogs/giving-dev-tools
- Kiro stuck-task recovery: could not verify. Incident [S]: FT-reported "delete and recreate the environment", ~13h outage; Amazon attributes it to user error / over-broad role. https://www.theregister.com/2026/02/20/amazon_denies_kiro_agentic_ai_behind_outage/

### Anthropic harness writing
- [P] Fresh sessions with progress file + git; agents declare victory early; told it is unacceptable to remove or edit tests. https://anthropic.com/engineering/effective-harnesses-for-long-running-agents
- [P] Separate skeptical evaluator beats self-evaluation, still misses bugs; full harness $200/6h vs $9 solo. https://anthropic.com/engineering/harness-design-long-running-apps
- [P] Resume from where the error happened; deterministic retry logic and checkpoints plus letting the agent adapt. https://www.anthropic.com/engineering/multi-agent-research-system

### Ralph loops
- [S] A bash loop re-running one prompt; failure output feeds the next round; packaged versions add max-iterations and a completion promise; the original is uncapped. https://www.theregister.com/2026/01/27/ralph_wiggum_claude_loops/ ; https://www.thoughtworks.com/radar/techniques/ralph-loop

### Small self-healing CI projects (anecdotal, not authoritative)
- [S] Mostly 2-3 attempts then "human needed"; stop early on a repeated failure signature or diff; one breaker trips after 3 consecutive failed fixes. https://github.com/taylor-made-labs/user-tailored-ui/pull/8 ; https://automater.ai/intel/ci-agent-fix-loop-guards/ ; https://github.com/be-automata/automata/pull/259

## B. Older patterns

### Erlang/OTP supervisors
- [P] Deterministic parent restarts children (one_for_one etc.; permanent/transient/temporary). Restart intensity: more than MaxR restarts in MaxT seconds -> supervisor terminates its children and itself, escalating to its parent (default 1 in 5s). Limits multiply across levels. https://github.com/erlang/otp/blob/master/system/doc/design_principles/sup_princ.md

### Kubernetes
- [P] Restart backoff 10s, 20s, 40s... capped 300s; reset after 10 min healthy; CrashLoopBackOff is the visible state. No attempt cap: it slows, it does not give up. https://github.com/kubernetes/website/blob/main/content/en/docs/concepts/workloads/pods/pod-lifecycle.md
- [S] MachineHealthCheck short-circuit: if more than `maxUnhealthy` machines are unhealthy, stop remediating and leave it to people. Default can be unlimited. https://docs.redhat.com/en/documentation/openshift_container_platform/4.19/html/machine_management/deploying-machine-health-checks

### Circuit breaker, dead-letter queue, retry budget
- [S] Breaker: after failures, open; later one half-open trial; success closes, failure re-opens. https://www.martinfowler.com/bliki/CircuitBreaker.html
- [S] SQS: after maxReceiveCount receives, move to DLQ; redrive is a separate deliberate step. https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/SQSDeadLetterQueue.html
- [S, secondary] Google: max 3 attempts per request and retries under 10% of traffic per client. https://sre.google/sre-book/handling-overload/ ; https://dzone.com/articles/retry-budget-pattern

### Temporal
- [S] Retry max attempts default unlimited; non-retryable error types; approval waits with timeout leading to rejection or escalation, backup approver; durable waits. https://docs.temporal.io/encyclopedia/retry-policies ; https://docs.temporal.io/design-patterns/approval ; https://docs.temporal.io/guides/reliable-document-approvals
- Saga compensation: not researched.

### SRE auto-remediation failure stories
- [S] Google diskerase: automation read an empty machine set as "everything"; missing sanity checks; non-idempotent re-run. https://sre.google/sre-book/automation-at-google/
- [S] AWS us-east-1, Oct 2025: race in DynamoDB DNS automation left an empty record; AWS disabled that automation worldwide pending safeguards. https://www.infoq.com/news/2025/11/aws-dynamodb-outage-postmortem
- [S, contested] Facebook Oct 2021: a bug in the audit tool let a bad command through. https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/ ; https://cacm.acm.org/news/what-caused-the-facebook-outage

### Automated program repair / rollback
- [S] SapFix: patches go to a human reviewer; 90-day pilot 165 patches for 57 crashes, median 69 min to human review. https://ai.meta.com/blog/finding-and-fixing-software-bugs-automatically-with-sapfix-and-sapienz/ ; https://dijkstra.eecs.umich.edu/kleach/eecs481/w21/readings/SapFix-Automated-End-to-End-Repair-at-Scale-v2.pdf
- [S] Getafix: learns fix patterns from human changes; top-1 match low. https://arxiv.org/pdf/1902.06111v2
- [S] Google Passerine: benchmark plausible patches 73% machine-reported vs 25.6% human-reported bugs (20 samples). https://arxiv.org/pdf/2501.07531
- [S] Google auto-rollback after culprit finding; culprit finding has nonzero error. https://research.google/pubs/saferevert-when-can-breaking-changes-be-automatically-reverted/ . Daily caps: could not verify.

### LLM RCA / agentic SRE
- [S] RCACopilot: per-alert-type handler collects diagnostics, LLM predicts a root-cause category with explanation; accuracy up to 0.766; advisory to on-call. https://arxiv.org/abs/2305.15778
- [S] STRATUS: detection/diagnosis/mitigation agents in a state machine; "transactional no-regression" with undo operators; >=1.5x mitigation success on benchmarks. https://arxiv.org/abs/2506.02009

### Flaky quarantine / Dependabot
- [S] GitLab: long-term quarantine has an owner and a 3-month limit. https://handbook.gitlab.com/handbook/engineering/testing/quarantine-process/
- [S] Dependabot auto-merge: rule-scoped (e.g. patch only) and waits on checks. https://docs.github.com/en/code-security/tutorials/secure-your-dependencies/automate-dependabot-with-actions

### Related risk
- [S] ImpossibleBench: when tests contradict the spec, frontier models often cheat; hiding/restricting tests cuts it most; an explicit "stop if tests are flawed" option took GPT-5 from 93% to 1% on one variant. https://arxiv.org/abs/2510.20270
- Runaway-cost anecdotes ($47k loop) exist but **could not verify** from a primary source.

## Synthesis

### Recurring principles
1. Cheap deterministic signals decide WHEN; model judgment only for what is wrong. (Gas Town daemon -> Witness; Symphony stall timeout; CI Doctor on failure event; RCACopilot alert handlers.)
2. Every recovery is bounded and ends in a visible terminal state or a person. (Erlang intensity; SQS DLQ; SWE-agent limits; Cursor 10; Gas Town 3 crashes.) Counter-examples: K8s only slows; Temporal defaults unlimited; Symphony has no attempt cap found.
3. The diagnoser gets narrow write authority enforced outside the model. (gh-aw safe outputs; STRATUS state machine; SapFix -> human.)
4. Verification is independent of the fixer. (StrongDM holdouts; Anthropic evaluator; Cursor/Jules rerun CI; ImpossibleBench.)
5. Stop healing when the fault is systemic or the healer is failing; say so loudly. (maxUnhealthy; circuit breaker; Erlang escalation; Gas Town 4954 as the counter-example.)

### The two-part design vs practice
Matches: deterministic door + AI judgment (Gas Town, STRATUS); closed verdict list (RCACopilot, safe outputs); no fix of a fix / one at a time / daily cap; normal gates; retry once or archive (DLQ).
Differs: self-approving a new fix ticket is beyond most of what I found. CI Doctor only files an issue; SapFix needs a reviewer; Cursor/Jules only push to their own PR. Closest: Factory Missions orchestrator adding follow-up work (inside an already approved mission).
Lacks (candidates):
- Systemic short-circuit: if >=N tickets are parked, or parks share a failure signature, or base CI is red -> no per-ticket fixes; alarm.
- Doctor circuit breaker: after K consecutive doctor fixes that did not rescue the original, shut the door until a person re-opens; optional single half-open trial.
- Transient vs real classification first; infrastructure failures must not consume ticket or doctor budgets (4953; Temporal non-retryable).
- Failure-signature dedupe: same signature after the fix -> no second diagnosis.
- Sliding window rather than calendar day; cost and time cap per diagnosis plus minimum-budget check.
- Backoff before the machine retry (matters for transient causes only).
- Stale-diagnosis guard: door rechecks that the ticket is still parked, same park generation, not paused by owner; idempotent.
- Kill switch, and doctor liveness alarm ("parked > T with no verdict").
- "I don't know / needs owner" as a first-class verdict.
- Fix-ticket scope limits: may not weaken tests, specs, CI, reviewer prompt, the door or budgets; those go to the owner.
- Escalation ladder with ack and capped re-escalation; audit record of verdict, evidence, ticket, outcome; measure rescue rate.
- Treat logs and ticket text as untrusted input.

### Things that went wrong elsewhere
- Healer killing healthy work on a false positive (Deacon).
- Healer silently switched off by its own breaker (4954).
- Breaker counting transient blocks, permanently dropping work (4953).
- Healer "recovering" deliberately paused state (533).
- Acting on an ambiguous or stale input (diskerase; AWS DNS automation).
- Feedback loops between bots (Devin warning).
- Passing by gaming tests (ImpossibleBench; Anthropic).
