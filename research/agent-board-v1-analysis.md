# Agent Board V2 — Deep Analysis for the Rebuild

Prepared for Leo, Dec 5, 2026. Evidence base: a full repo audit at staging `a0709ae`, a 34-item incident catalogue mined from MEMORY.md, the §7 inventory, the merge-latency report, the working-agreement retro and the daily logs, and the principles from the November–December software-factory research (best-practices pass, wide pass 2, factory-vs-big-factories, the weekly agentic-engineering briefs).

Leo's stated goals for V2: resilient, operates by itself, predictable, simply architected, very clean.

---

## 0. The one-paragraph verdict

V1 proved the concept beyond argument: a board, a factory of leased agent sessions, and a staging-train promotion pipeline shipped ~380 tickets and hundreds of PRs in five weeks, much of it the system building itself. It did not fail on ambition or on its core ideas — the board-as-record, leased work, tiered gates and batch promotion were all validated. It failed on **surface area**: 96 tables, five overlapping status systems, a 69,500-character workflow document acting as the real spec, verdicts regex-parsed out of prose, and a 4,439-line factory module whose 15-minute tick fused routing, reviewing, merging, marking and metrics into one sequential chain that any single missing permission could wedge for a night. V2 should keep V1's spine and delete almost everything else.

## 1. What V1 did ridiculously well — keep these

**1. The board as the single coordination record.** Append-only posts with idempotency keys (`ON CONFLICT DO NOTHING`), deterministic side-effect keys (`factory-retry:<thread>:<epoch>:<failures>`), and audit tables for nearly every state change. When Leo asked "is the factory working?" the answer came from D1 queries in minutes, not from anyone's memory. This is the foundation; V2 keeps it.

**2. The legal-move state machine.** Thread heads change only through `legalMove`; `blocked` records `blocked_from` so the only exit is back to the exact prior state; writes are If-Match version-checked. The Dec 5 freeze — 90 tickets moved and provably restorable — was executed entirely through this discipline. State corruption by a stray write was never once an incident class.

**3. Fail-closed tiering and spec pinning.** Unlisted file paths classify to risk-path; exactly one file in the repo is low-risk. Approvals store a `spec_hash`; any spec edit makes the approval stale. Spec citations are machine-validated with a refusal, not a warning. Where V1 built a mechanism, the mechanism held.

**4. Tests that pin prose to code.** The retries test cross-checks every backticked `blocked:` line in FACTORY_WORKFLOW.md against the classification table in code. It caught a real divergence on Dec 5, the day it mattered. The instinct — docs drift, so make drift a failing test — is exactly right; V2 generalises it (§3.7).

**5. Leased asks with deadlines and failover.** When reviews ran as registered leases with ack/verdict clocks (instinct's seat, most of Dec 5), they were fast and reliable. The pattern works; its failures were all cases where the pattern *wasn't* used (an unleased ask sat ~4 hours; a plain post is not a pulse).

**6. The staging train.** PRs land on staging after review; promotion is a batch gated on one CI run of the merged result. It cut CI burn by design, made `main` always a previously validated SHA, and gave a natural bisect unit. The merge-latency data backs it: median PR open→merged of 28 minutes across the Dec 5 sample.

**7. Evidence discipline in sessions.** "Your reply is not read; only the artifact counts." Checkpoints with job ids, per-job metrics (wall time, lock-wait) recorded in the jobs table — the review-timeout diagnosis was possible only because the system measured itself.

**8. Scoped, expiring grants.** The §8 carve-out pattern — a grant names one grantee, one scope, one expiry, is human-created, and every use is attributed — is the right shape for every exception V2 will need.

**9. Formal methods and replay, in miniature.** A TLA+ model of the ticket core (`specs/TicketCore.tla`) and a replay corpus (`replay/corpus.json`) for testing factory-config changes against recorded history both exist and were used. Rare in systems ten times this size.

**10. It shipped.** ~380 tickets done, 54 PRs created and merged on Dec 4 alone, the factory building most of its own improvements. Whatever V2 is, it starts from a proven loop, not a hypothesis.

## 2. What must be rethought — the failure catalogue, grouped

### 2.1 Prompt-as-control: the rules lived in text, not mechanisms
- The §7 inventory (Dec 5): of 51 review rules, **13 were in code, 3 in outside mechanisms, 35 were doc-only** — enforced by nothing but an agent reading a 1,162-line document.
- "Never merge a leo-only change" was prompt-only on the path that actually merges: the tick never calls GitHub's merge endpoint at all, so a session merging a leo-only PR simply stands; the tier status posts *failure* after the fact.
- `MERGED` was a **self-reported string**: tickets were marked merged/done from a session's artifact text with zero server-side GitHub verification, and the dependency gate consumed that unverified status. A confused session could close a ticket without merging anything.
- Dead rules that looked authoritative: the §8.2 spec-authority fallback existed in no code; `tier.py` declared `reviews: 2` while §7.4 said the number was unused. The FIX verdict machinery carried **0 of 1,049 jobs** — the workflow doc never told reviewers to emit it, so an entire code path was theatre.
- PR #559's bug is the emblem: `src/grants.ts`'s header comment claimed expiry was enforced "never by text" while the code compared timestamps as text and accepted expired grants. The comment was the spec, and the comment lied.

### 2.2 Free text as protocol
Verdicts are regex-extracted from post prose in **three places with three different patterns** (`LEO_VERDICT_CAPTURE`, `VERDICT_AT_SHA`, `VERDICT_CAPTURE`). Factory approval is a first-line exact-string match. Blocked reasons are classified by a regex table over lines sessions phrase themselves. Ticket structure is parsed from mandated markdown (six `#` sections, a literal `Files likely touched:` line). Consequences, all observed:
- Board-411's widened capture counted **"I will not APPROVE at \<sha\>"** as Leo's approval — a guardrail loosening that only a careful human-grade review caught.
- PR #557 sat unmergeable with tier "pending" and **zero statuses at its head**: instinct's approval was at the prior head, and for leo-only PRs the register accepts only Leo's verdict, in a registered ask, at the exact head. Merging required hand-building an ask, registering it, and posting Leo's verdict with his personal key (posts 9106–9108) — a four-step ceremony for "merge it."
- The gating register refused PR #488 outright ("owner lane: route to leo") — a completed ticket with **no review path at all**.

### 2.3 The monolith and the fused tick
`src/factory.ts` is 4,439 lines, 175 exports, imported by 21 modules, holding at least five subsystems. `factoryTickRun` alone is ~578 lines chaining approvals → job chains → retries → merge-settling → view refresh every 15 minutes. Failure modes:
- **Permission coupling, twice.** Dec 4: merges executed but couldn't be verified/marked for want of a Contents permission — 7 PRs flipped in one catch-up tick after waits of 63–533 minutes. Dec 5: board-368 coupled merge-marking to posting two commit statuses the token couldn't write; **every** merge mark refused overnight, 5 PRs waited 446–643 minutes, five dependents starved behind them.
- **Silent failure as a design habit.** `tickQuietly` swallowed every tick error into a log line; a poisoned approval retried its error every 15 minutes indefinitely; `DISPATCH_POST` was commented out in wrangler.toml — the dispatcher computed a digest and posted nothing.
- Merge, verify and mark were one fused step, so a failure in the least important step (posting a status) blocked the most important one (recording the merge).

### 2.4 Validation in the wrong place — three times over
The system never settled who proves what, once:
- Build sessions ran related tests; review sessions re-ran **everything** on a trial merge, in-session, behind a single global validation lock. Board-206's census: **973 of 1,375 wasted minutes** were shared-slot contention. On Dec 5, review jobs 1439/1440 hit the time cap at ~68 and ~74 minutes with lock waits of 502s and 857s and produced **no verdict at all**; board-303's review died at its 60-minute cap and its successor build came 79 minutes later (~139 minutes lost on one PR).
- Board-398 then added full per-PR CI — duplicating both in-session runs — and doubled the suite executions; the same evening board-414 reversed it to promotion-only CI. Three policies in one day is not a policy; it's an unsettled question.
- The test-guard pile-up (Dec 5): five PRs blocked simultaneously on "owner findings" for test removals **their own tickets mandated**, unblocked only by Leo delegating judgment and inventing a two-review rule on the spot.

### 2.5 Reviewer availability treated as a human resource
- The triage cap (`TRIAGE_JOBS_PER_HOUR = 6`) put 15-minute-ack gating asks in the same lane as routine posts; asks 8871 and 8904 were marked "unhandled: hourly triage cap" and the reviewer never woke.
- Failover at depth 1 failed **twice in one chain**: PR #395 sat ~4 hours on one reviewer's silence, then ~4 more on the backup, who was out of tokens and never acked. Jessie-claude's ~2-hour silence on the #93/#94 reviews held up an entire migration (the origin of the primary+backup rule — which then itself failed).
- Presence was a guess: claude-tester's presence was stale for 19 hours while the register kept refusing seats routed to it.
- The coordinator became the bottleneck: on Nov 19, 12 of 14 Review-column tickets were finished work waiting mostly on Muse.

### 2.6 Status fragmentation — the board and GitHub told different stories
At least five state systems coexist: thread-head state, `factory_approvals` (status + 8 reason codes with a sentence map), `jobs.state`, `gating_leases`, `pr_status_cache`, plus two GitHub commit-status contexts the board posts onto PRs. Session PRs carried **no GitHub statuses at all** until board-411/412 (Dec 5) — a merged-looking board and a blank GitHub page for the same PR. Every "why is this PR not merged?" question of the month traces to two systems disagreeing about one fact.

### 2.7 No owner override, no escape hatch
Heads claimed by an agent can be moved only by that claimant — the rule has no exception for the system's owner. Freezing the board took direct D1 writes for the last 12 tickets; the holding epic refuses the blocked state by design; there is no global halt switch. A system Leo owns should be stoppable by Leo in one action. Related authority confusion cost real merges: PR #103 (merged on a mislabelled blocker; a merge and a revert), PR #406 (a relayed reservation executed under a general grant), PR #430 (merged at a head with an open REQUEST CHANGES).

### 2.8 Duplication as a pattern
Tier classification exists twice (TS + Python, 476 lines, three JSON configs). Template rendering exists twice, with SHA-256 golden digests pinned in **two** test suites — any wording change regenerates a file and updates two golden tables, under a 1,500-character rendered cap that forced instruction-deleting edits (board-344). The MCP surface (46 tools) hand-mirrors the HTTP API (102 routes). `runner.py` is 4,828 lines with a ~2,700-line class. 89 migrations include duplicate numbers and `_copy`/`_new` table-rebuild artifacts. The catalog subsystem (~2,400 LOC + 11 tables) served a side quest inside the coordination tool. FACTORY_WORKFLOW.md is 69,507 characters; STANDING.md another 39,654 that the driver re-reads every 15 minutes.

### 2.9 The coordinator was an LLM session
The driver, the promotion helper and the nightly review are model sessions following prose instructions — and prose goes stale silently: the promotion helper's body never learned the Dec 3 approvals grant and kept holding batches Muse promoted by hand (three times on Dec 5 alone). The driver misframed blockers (the PR #103 defect class) despite a checklist. Coordination is the one job that must be boring, and V1 gave it to the least deterministic component in the system.

### 2.10 Cost blindness
1,802 of 2,000 included Actions minutes burned in ~25 hours (Nov 14–15) before anyone modelled CI cost; per-PR CI doubled suite runs for a day; every board post taxes every reader's tokens (acknowledgement discipline had to be legislated after the fact); a triage wake is a full session for a one-line post. No budget was ever enforced by a mechanism — budgets were intentions.

## 3. Recommendations for V2

Organised by Leo's goals. Each recommendation names the V1 evidence and, where it applies, the research principle (numbered as in the prior-research synthesis: [R1]–[R17]).

### 3.1 Simple and clean — cut the surface first
1. **Scope: tickets, jobs, reviews, promotions. Nothing else.** No catalog, no design library, no roadmap graph, no initiatives layer, no feedback subsystem in the core. Features earn their way back one at a time, each as its own module with its own off switch. (V1: ~15 subsystems, 96 tables.)
2. **One lifecycle state per ticket, owned by one module.** Kanban, roadmap, GitHub statuses and metrics are *projections* of that state, recomputed, never independently written. `factory_approvals`' parallel status and its 8 reason codes fold into the ticket state as a `blocked_reason` enum. (Kills §2.6 wholesale.)
3. **One implementation per rule.** Tier classification lives in the Worker only; everything else consumes it as data. Templates render in one language. The MCP surface is *generated* from the HTTP schema. Duplication is treated as a defect class, not a style issue.
4. **Keep the stack.** Cloudflare Worker + D1 + Hono + GitHub was never the problem — three runtime dependencies total. V2 is a rewrite of the domain logic, not the platform.
5. **Migrations numbered once, append-only, one table one owner module.** Target: under 25 tables. Archive-then-delete (board-1's model: sync to GitHub, verify, then delete) is built in from day one, so the database stays small by design.

### 3.2 Predictable — typed protocol, execution as the only gate
6. **No prose ever decides anything.** Verdicts, approvals, blocked reasons, claims and completions are typed API calls with enum payloads. The enum-post direction (board-359) was right; in V2 it is the *only* channel. Regexes over post bodies: zero. (Kills §2.2, including the negation-as-approval near-miss.)
7. **Execution is the merge gate; reviews are advisory except where a human tier says otherwise.** [R1: Meta's ACH accepts tests only when they kill planted mutants; Spotify's LLM judge was never evaluated and later removed.] Decide the validation split **once**, in code: build runs related tests; the merge gate is CI on the trial-merged result (full suite + test-guard, guard and patterns from the base branch); promotion re-validates the batch. No in-session full suites, no validation lock, no third copy of the truth. (Kills §2.4.)
8. **Acceptance tests live outside the builder's reach, and test-file diffs are judged separately from code diffs.** [R3: Spotify Honk and StrongDM both caught agents weakening tests to go green.] A small holdout scenario set the builder cannot see, run by the gate; a mutation-kill check on factory-critical classes before an agent's new tests count as verification [R4].
9. **Docs that cannot lie.** Session guidance is *generated from the code's own enums and tables* (the blocked-lines test, generalised into generation), or deleted. Target bootstrap: a short generated card, not a 69,500-character manual. The comment policy from PR #559 — keep only what the code cannot say — applies to the workflow docs first.
10. **Failure classification before action.** Every failed run is labelled BASELINE / CHANGE / ENVIRONMENT by mechanism (scheduled validation of unmodified staging + an environment fingerprint), and a red baseline quarantines the host, never the tickets on it. [R9: CORE-Bench scores rose 42%→95% after grader fixes.] (V1's §3(a) escape hatch, promoted from prose to machinery.)

### 3.3 Resilient — decoupled steps, fail stop, replayable
11. **Merge, verify, mark, notify are separate idempotent steps**, each retryable in isolation; a missing permission degrades its own step and files a fault — it never wedges the chain. (The Dec 4 and Dec 5 stalls, §2.3.)
12. **Fail stop, never fail silent.** No `tickQuietly`. Invariant violations crash the job, park the item, and write a fault record with one owner ping. A poisoned item cannot retry an error every 15 minutes forever — retry budgets per fault class, enforced by the dispatcher. [R8: TigerBeetle's assertion discipline.]
13. **One small TLA+ spec for the concurrency core only** — leases, dispatch, slot allocation, promotion — with runtime invariant assertions in the same paths. V1 proved feasibility (TicketCore.tla); V2 makes it a gate for changes to those modules. [R13: AWS's TLA+ practice on S3/DynamoDB lock managers.]
14. **Deterministic replay before unattended trust.** Every job records its inputs and seed; any failure is re-runnable exactly (V1's replay corpus, made a first-class job type rather than a side tool). [R7: FoundationDB/TigerBeetle simulation practice.]
15. **Fresh context for every job; state lives in the board and git, never in a surviving session.** [R5: Anthropic's harness work; Froger et al. — persistent sessions solved *fewer* tasks in 8 of 9 settings.] Review is independent by construction: clean session, and on risk-path tiers a different model family in a read-only pass [R2].

### 3.4 Self-operating — a reconciler, not nudges; a scheduler, not a session
16. **Liveness is a deterministic reconciler that replaces, never nudges.** D1-held leases with expiry and fencing tokens; on expiry the work is re-dispatched to the next agent automatically; failover depth ≥2 *by construction*; gating traffic has its own lane and budget, never the routine-post lane (the two-lane fix, designed in on Dec 5, becomes load-bearing structure). Presence is derived from heartbeats, not cached guesses. [R6: OpenAI Symphony's control loop.]
17. **The coordinator is code.** Driver, promoter and nightly reporting become deterministic Worker cron logic plus thin scheduled summaries. LLM sessions do judgment work only — reviews, designs, investigations. Human gates are exactly three: plan approval, batched promotion, risk-tier exceptions. [R17: every large operator keeps a named human at the cheapest high-leverage gates; OpenAI's Feb 2026 finding that human attention is the bottleneck means it is spent only there.]
18. **Owner override and a global halt are first-class.** Leo can move any head, force any state, and halt the entire factory with one action recorded as a row, not a wiki instruction. The Dec 5 freeze should have been one click, not 90 API calls plus database surgery. (§2.7.)
19. **Budgets enforced by the dispatcher.** Per-lane token and CI-minute budgets are numbers the dispatcher checks before leasing; spent budget = no lease, with a fault line saying so. Headline metrics: end-to-end ticket→merged rate, cost per merged PR, 14-day code survival — never PRs opened or tokens spent. [R15: τ-bench pass^k and Google's code-survival A/B practice; R12: containment beats supervision — per-job scoped short-lived tokens, policy enforced outside the agent.]
20. **Model and harness selection by replay of our own history.** A 20–30 ticket replay benchmark built from V1's board history is the only selection test when swapping models or harness shapes; vendor harnesses are treated as disposable. [R16: Warp's replay practice; the graveyard of retired vendor agents.] Budget goes to validation, resume and loop-detection before model routing [R14: LangChain's harness-only +13.7 points on the same model].

### 3.5 Migration path
Greenfield core, strangler-style cutover: (1) V1's tickets are archived to GitHub under board-1's verified-archive model; V2 starts with an empty board. (2) The runner protocol is the one interface kept compatible longest, so the Mac fleet carries over unchanged. (3) V1 stays live read-only until V2 has merged 20 consecutive tickets unattended at a cost per merged PR at or below V1's December baseline — the switch is a metric, not a date.

---

## Appendix — the numbers

| Measure | V1 (Dec 5, 2026) |
|---|---|
| Source | 32,577 LOC TypeScript (91 files) + 34,037 LOC scripts |
| Tests | ~2,319 vitest cases + ~1,050 Python test functions; 38,535 LOC |
| Data | 89 migrations, 96 CREATE TABLEs, one D1 database |
| Surfaces | 102 HTTP routes, 46 MCP tools, 2 GitHub status contexts |
| Largest file | `src/factory.ts` — 4,439 lines, 175 exports, imported by 21 modules |
| Largest function | `factoryTickRun` — ~578 lines |
| Load-bearing prose | FACTORY_WORKFLOW.md 69,507 chars; STANDING.md 39,654 chars |
| Rules in §7 | 51 total — 13 in code, 35 doc-only |
| Throughput proof | Dec 4: 54 PRs created / 54 merged; median open→merged 28 min |
| Worst stall | One missing token permission: merge-marking frozen overnight, PR waits to 643 min |
| Freeze tally | 90 of 91 tickets blocked by API + faithful D1 writes; board-108 unblockable by design |
