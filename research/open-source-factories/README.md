# Open-source software factories — code studies

Studied Dec 5–6, 2026 for the Agent Board V2 rebuild. Each factory was read at source level (code, not marketing). The studies answer one question: **what should V2 steal, and what should it avoid?** Companion: `../agent-board-v1-analysis.md`.

## The studies

| System | Study | One-line verdict |
|---|---|---|
| **Fabro** | [fabro.md](fabro.md) | Typed DOT-graph pipelines + per-stage git checkpoints; outcomes read from agent-written status files |
| **Strands Factory** | [strands-factory.md](strands-factory.md) | One orchestrator agent + prose skills; a GOALS.md critic that re-executes its own checks |
| **SuperPlane** | [superplane.md](superplane.md) | Factory-as-code platform; checks published as required GitHub status checks; far too heavy |
| **Mastra Factory** | [mastra-factory.md](mastra-factory.md) | Boards as typed state machines in code; rule-effect ledger; alpha, autonomy off by default |
| **Warp Factories** | [warp-factories.md](warp-factories.md) | Typed stage contracts, workers never choose the next stage; transitions judged by an LLM |
| **Symphony** (OpenAI) | [symphony.md](symphony.md) | Stateless reconciler over the tracker; claim/attempt state machines; merge gate is prose |
| **Gas Town** | [gastown.md](gastown.md) | Strongest resilience: beads in git, retire-on-completion workers, bisecting merge queue; enormous surface |
| **OpenHands** | [openhands.md](openhands.md) | Event-sourced run state, condensation-as-event; a platform, not a factory |
| **Open SWE** (LangChain) | [open-swe.md](open-swe.md) | Exactly-once event claims, one durable dispatch contract, code-prepared reviewers; agent loop now closed |
| **Vibe Kanban** | [vibe-kanban.md](vibe-kanban.md) | Executor trait + normalized logs, worktree-per-attempt; a human cockpit, sunsetting |
| **Sweep** | [sweep.md](sweep.md) | The 2023 original: closed the CI and review loops early; threads as a job system, prose plan parsing |
| **Terragon** | [terragon.md](terragon.md) | One XState lifecycle machine, reason-coded queue states, checkpoint-as-a-state; orchestrator, not factory |
| **DoorDash Agentic Orchestrator** | [doordash-agentic-orchestrator.md](doordash-agentic-orchestrator.md) | Closest to "a prompt is not a control": deterministic harness, artifact-gated phases, budget trio |
| **shipmill** | [shipmill.md](shipmill.md) | GitHub-as-database, CAS git-ref claims, degrade-not-freeze hold; complexity moved, not removed |
| **Optio** | [optio.md](optio.md) | Best reconciler design: snapshot → pure decide → CAS execute; NEEDS_ATTENTION as an outcome |
| **zeroshot** | [zeroshot.md](zeroshot.md) | Typed graph program with admission-time validation; session scope as reviewer independence |
| **Fusion** | [fusion.md](fusion.md) | Strongest gate discipline: lifecycle containment, approvals bound to diff fingerprints; 860k LOC of accretion |
| **SWE-AF** | [swe-af.md](swe-af.md) | Most autonomous: level barriers ending in checkpoints, typed debt; liveness over determinism |
| **ai-software-factory** (Cole Medin) | [cole-medlin-ai-software-factory.md](cole-medlin-ai-software-factory.md) | Mutation-tested gates, holdout fence, protected paths; the engine lives in Archon, not this repo |
| **software-factory** (nicolasmelo1) | [nicolasmelo1-software-factory.md](nicolasmelo1-software-factory.md) | Not a factory — a guardrail harness: mutation-proven rules, tightening-only policy |
| *(scout list)* | [triage-list.md](triage-list.md) | 10 more real factories + near-misses, triaged but not deep-studied |

**None is adoptable as-is.** Every one is either a platform (SuperPlane, Optio, OpenHands), a cockpit (Vibe Kanban, Terragon, DoorDash), a spec (Warp, Symphony), a shell around a closed engine (Cole Medin/Archon, Open SWE/Managed Deep Agents), abandoned (Sweep, Terragon, Vibe Kanban), or an order of magnitude too large (Gas Town, Fusion).

## What converged — the field agrees on these

1. **Workflow as typed code/data, never prose.** Fabro's DOT graphs, Warp's factory.yaml, zeroshot's validated graph programs, Mastra's boards-as-state-machines, Fusion's workflow IR, DoorDash's pipeline profiles in code. The systems whose control plane is prose (Strands, Symphony's WORKFLOW.md, shipmill's skills, Sweep) all show the same failure V1 had: the gate is a suggestion.
2. **The reconciler is the heart.** Symphony (tracker is the database), Optio (snapshot → pure decide → CAS execute), Open SWE (completion webhook + reconciler cancelling lost runs), Gas Town (Deacon patrol + re-dispatch). Nobody serious nudges workers and hopes; they re-derive desired state and replace dead work.
3. **Execution gates, not judgment gates, at the merge.** CI on the exact candidate tree (SuperPlane's required status checks, Gas Town's post-squash gates, SWE-AF's post-PR CI gate, zeroshot's delivery-check executable). LLM judges appear everywhere too — but the trustworthy systems fence them (DoorDash's round caps + human escalation, Fusion's advisory-only judge with a behavioral run deciding).
4. **Leases with fencing, claimed atomically.** Fusion's monotonic epochs, shipmill's CAS git refs, Optio's single-SQL-upsert claim, Open SWE's exactly-once event claims. Four independent implementations of the same answer to V1's lease pain.
5. **Reviewer independence is structural.** zeroshot's session-scope binding (fresh session per pass), Open SWE's code-prepared findings-only reviewer, Cole Medin's never-the-builder reviewer with head-bound evidence. Nobody leaves it to a prompt instruction.
6. **State as events/projections, not scattered status.** OpenHands' append-only event log, Mastra's three-table split (source facts / work item / board placement), Terragon's single lifecycle machine. V1's five overlapping status systems are the anti-pattern everyone else avoided.
7. **The human gate is typed, evidence-bound, and exactly-once.** Open SWE's Slack review (allow-list read from the default branch only), Fusion's approval store (suspends the session, consumed once, bound to the current diff fingerprint), Warp's revision-bound approvals.

## The steal list for V2 (ranked by leverage)

1. **Snapshot → pure decide → CAS execute** (Optio) — the reconciler shape; unit-testable decisions, no acting on stale truth.
2. **One lifecycle state machine with reason-coded waiting states** (Terragon, Symphony) — `queued-rate-limit` is a state, not a log search; distinct terminal reasons drive retry policy.
3. **Approvals bound to the current diff fingerprint, consumed exactly once** (Fusion) — kills "approved at an old head" by construction.
4. **Mutation-test every gate, with INCONCLUSIVE as a verdict** (Cole Medin, nicolasmelo1) — a green gate that never fires was V1's most repeated silent failure.
5. **Protected paths** (Cole Medin) — the merge gate refuses PRs touching the factory's own governance files, by script.
6. **Claims as CAS git refs or one atomic upsert** (shipmill, Optio) — leasing without a lease service.
7. **Holdout fence** (Cole Medin) — acceptance scenarios mechanically unreadable by builders, fails closed, counts its own leaks.
8. **Degrade-not-freeze hold** (shipmill) — one labelled issue drops `act`→`propose` globally; the system stays observable while held. (V1's freeze took direct database surgery.)
9. **Artifact-gated phases + the budget trio** (DoorDash) — phases hand off validated artifacts; `max_iterations` / `max_consecutive_failures` / `max_consecutive_no_progress` as config.
10. **Level barriers ending in checkpoints + typed debt** (SWE-AF) — resume is "reload, skip finished levels"; partial failure becomes severity-rated data, never a silent drop.
11. **Condensation as an event** (OpenHands) — long runs summarize-and-continue instead of dying at a timeout with no verdict.
12. **Post-squash gates + bisecting batches** (Gas Town) — validate the exact tree that will land; isolate the bad PR instead of wedging the train.

## What to avoid (each seen in the wild)

- **Prose control planes** — Strands, Symphony's policy layer, shipmill's skills, Sweep's plan parsing. Every one reproduces V1's core disease.
- **LLM judges at load-bearing gates** — Warp's natural-language `when:` transitions; SWE-AF's auto-approve-on-exhaustion and self-relaxing acceptance criteria.
- **Platform weight** — SuperPlane (~1.68M LOC), Optio (74 tables, K8s floor), Fusion (860k LOC, a 17.9k-line self-healing file). Accretion is the default outcome; V2's defence is a small, closed scope.
- **Deriving state from fragile substrates** — Gas Town's tmux-derived truth; shipmill's 13k LOC of per-tick GitHub state derivation.
- **Alpha churn and closed engines** — Mastra (alpha), zeroshot (two engine generations in one tree), Archon (dev-branch pin), Managed Deep Agents (closed). V2's engine must be boring and owned.
