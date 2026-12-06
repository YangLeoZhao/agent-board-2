# Open-source factory studies — comparison synthesis

Five code-level studies, each judged against Leo's V2 criteria (resilient, self-operating, predictable, simple, clean). Companion to [Agent Board V1 — deep analysis](../agent-board-v1-analysis.md). Studies: [Fabro](fabro.md) · [Strands Factory](strands-factory.md) · [SuperPlane](superplane.md) · [Mastra Factory](mastra-factory.md) · [Warp Factories](warp-factories.md).

## The headline

None of the five is adoptable as V2 — all are alpha/pre-1.0, a closed runtime with a public definition layer (Warp), or platform-scale (SuperPlane ~1.68M LOC; Fabro ~212k production Rust plus two external engines; Strands ~17 AWS CDK stacks). But they converge, independently, on the same handful of design moves — and those moves match what V1's own incident record taught. That convergence is the useful output: **the industry is settling on typed workflow-as-code, execution-based gates, and permission-shaped safety. V1's failures came exactly where it deviated from those.**

## Side by side

| | Definition of the pipeline | Merge gate | Human gates | State model | Biggest weakness |
|---|---|---|---|---|---|
| **Fabro** | DOT graph file, parse-validated; loops/retries are explicit edges | PR pipeline in code; no execution gate in evidence | Typed gate nodes (yes_no / choice / freeform), wait forever | Per-stage git checkpoints on a run branch + SQLite run store with leases | Stage outcomes read from an agent-written `status.json`; engine is two external repos; resume needs the retained workspace |
| **Strands** | None — one orchestrator agent + prose `SKILL.md` protocols | Never autonomous: bot is an outside contributor, human approves | Branch protection (human approver) | S3 snapshots, DynamoDB ledger, AgentCore Memory | Predictability: no state machine at all; behaviour is whatever the LLM infers from prose |
| **SuperPlane** | One YAML file (`kind: Factory`), stages + automations, applied by CLI | **Checks as first-class records, verdict published as a required GitHub status** | `auto_advance: false` stage | Postgres + RabbitMQ, durable-execution workers | Scale: two fused products, 732 migrations; intake score + merge-confidence are LLM judgments at load-bearing gates |
| **Mastra** | Boards as typed state machines **in code**; first-match event rule lanes in DB | GitHub's normal process (Factory steps aside after merge) | Three distinct: accept ≠ plan approval ≠ merge | **Three-table split**: source facts / work item / board placement, revision-checked moves | Alpha churn (APIs deprecated under users); autonomy off by default; heavy stack |
| **Warp** | `factory.yaml` blueprint: stages with typed input/output contracts | None visible — examples end at "a human merges" | Typed gate objects; revised artifact needs fresh approval at the new revision | Closed server; definitions in git | Runtime is closed; transitions are natural-language `when:` strings judged by an LLM; scorers are LLM judges |
| **V1 (ours)** | 69.5k-char prose manual + code | Trial-merge + full suite (in review sessions, then CI) — strongest gate of the six when it ran | Leased asks; Leo tiers | D1, five overlapping status systems | Prompt-as-control; prose-parsed verdicts; fused tick |

## What they all teach (the steal list for V2)

1. **The pipeline is a file, not a document.** Fabro's DOT, SuperPlane's YAML, Warp's blueprint, Mastra's board-in-code all make the workflow diffable, validatable and replayable. V2's workflow definition should be a small typed file the engine parses and refuses when invalid — the structural fix for V1's 69,500-character FACTORY_WORKFLOW.md.
2. **Workers return typed outputs; they never choose the next stage** (Warp's contracts, Fabro's edges, Mastra's exit tools). Routing by prose verdicts and regexes is V1's single most expensive habit.
3. **Enforcement lives outside the agent's reach.** SuperPlane publishes the verdict as a *required GitHub check*; Strands makes the bot an outside contributor who cannot push and splits credentials (decider holds tokens, no shell; sandbox holds a shell, no secrets); Strands also audits the bot's actual GitHub writes out-of-band. V2: gates at the tool/host layer, scoped per-job tokens, an independent audit that the gate worked.
4. **Verification is re-execution, not self-report.** Strands' GOALS critic re-runs the deciding checks itself; SuperPlane's checks are typed records from one reporting path; Warp separates delivery from merge evidence. V1's self-reported `MERGED` string is the anti-pattern all three avoid.
5. **Separate provider facts from process state** (Mastra's three-table split). GitHub sync refreshes source facts on their own revision counter and can never clobber an in-flight stage move — the direct cure for V1's board/GitHub story divergence.
6. **Every automated effect leaves a ledger entry** (Mastra's rule-effect ledger: status, attempts, last error, retry/dismiss). "Why didn't this move?" must be a query, not an investigation.
7. **Checkpoint into git per stage** (Fabro's trailers on a per-run branch). Recovery, audit and fork become ordinary git operations; no bespoke snapshot store to reconcile.
8. **Config changes are gated by benchmarks on your own history** (Warp's scorers + benchmark suites, cost-per-merged-PR and autonomy as headline metrics; Fabro's model stylesheet makes routing itself a one-line reviewed change). This operationalises the research principle V1 never built: replay past tickets before adopting a model/harness/prompt change.
9. **Intake is a gate, not a queue** (SuperPlane's readiness scoring + owner-from-CODEOWNERS). Route and score before dispatch; unscored work never reaches a builder. (Caveat: the score is an LLM judgment — use it to route and to ask for clarification, never as a silent blocker.)

## What to avoid (also convergent)

- **Prose as the control plane.** Strands (skills as protocols) and Warp (hundreds of lines of inline stage prompts, natural-language transitions) both re-create V1's core disease inside otherwise modern designs. Where their behaviour matters most, it is least inspectable.
- **LLM judges at load-bearing gates.** Warp's scorers, SuperPlane's merge-confidence, Strands' critic are all model judgment at the point of decision. Our prior research is blunt: Spotify built exactly this, never evaluated it, and removed it. Judges are fine for sampled quality telemetry (Warp's 25% sampling is the right dose) — never as the merge decider.
- **Platform weight.** Every one of these carries infrastructure a 2–3-person team would drown in (fleet managers, RabbitMQ, pgvector, 17-stack CDK, a Petri-net engine). V1's Worker + D1 + one Mac runner fleet remains the right operational footprint.
- **Alpha churn as a dependency.** Fabro ships nightly 0.423, Mastra deprecates its own board APIs mid-flight, SuperPlane's factory is months old. Borrow their designs; do not inherit their release cadence.

## Net recommendation

Build V2 as our own small core (per the V1 analysis: tickets, jobs, reviews, promotions; one lifecycle state; deterministic reconciler) with the workflow defined as a typed file in the Fabro/SuperPlane/Warp shape, checks enforced as required GitHub statuses in the SuperPlane shape, credentials split in the Strands shape, the data model split in the Mastra shape, and Warp's benchmark-before-adopt loop as the way every future change to the factory itself gets accepted.
