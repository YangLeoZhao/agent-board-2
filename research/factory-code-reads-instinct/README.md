> Second, independent read by Instinct (Dec 5-6, 2026). Muse's studies of the same systems are in `research/open-source-factories/`; this folder is kept separate so nothing there is overwritten. Control-path reads, not full-codebase audits; each file lists what was not read.

# Open-source software factories: code-level notes

Prepared Dec 5 2026 for the V2 rebuild. Criteria from Leo: resilient, operates by itself, predictable, simply architected, very clean.

Depth, stated plainly: I cloned Fabro, SuperPlane and Strands Factory (shallow, `main`) and the `mastracode/factory` folder of Mastra. I read their design docs, READMEs, package layout and the heads of a few key files. I did not trace full code paths, run anything, or read the bulk of any codebase (hundreds of thousands of lines). Warp Factories I only read the product page. Treat each study as an architecture survey, not an audit. Claims in "went wrong" areas are mine, not the projects'.

| | Fabro | SuperPlane | Mastra Factory | Strands Factory | Warp Factories |
|---|---|---|---|---|---|
| Language | Rust | Go + React | TypeScript | Python (+CDK) | unknown (hosted) |
| Core model | DOT workflow graph per run | Canvases; factory = work orders + lines | Boards, phases, cards, rules | One orchestrator agent + subagents | `factory.yaml` blueprint |
| Process defined by | Versioned graph | Canvas wiring | Board definition + skills | Code constants + skills | YAML + prompts |
| State | SQLite, two append-only logs, git checkpoints | Postgres + RabbitMQ | Storage domains, leases | S3, DynamoDB, AgentCore Memory | unknown |
| Crash safety | Writer lease, required finalization | DB truth + sweeps + acks | Leased decision queue + heartbeats | Durable sessions; audit job | unknown |
| Merge authority | Human gates; PR via finalizer | Check handlers, merge confidence | Self-review gate on head SHA | Human approver via branch protection | unknown |
| Size feel | Very large | Very large | Large | Medium | n/a |
| Deploy | Single binary or compose | Postgres + RabbitMQ + workers | Needs Mastra host | AWS CDK | Hosted |

## Patterns worth borrowing
1. **Records are the truth, views are folds** (Fabro). One ordered event stream per run with a resumable cursor; things must be records, not logs.
2. **Required finalization before "finished"** (Fabro). A run is not done until publication resolves. Maps to V1's merge-pinned-to-SHA lesson.
3. **DB is authoritative, with sweeps that repair lost messages** (SuperPlane). Event-driven for speed, periodic reconcile for safety.
4. **One writer for lifecycle state, one event per transition** (SuperPlane work orders). The best fit for TLA+ modeling.
5. **Leased decision queue with crash recovery and race tests** (Mastra dispatcher).
6. **Gate on the reviewed head SHA** (Mastra self-review gate; SuperPlane PR revisions).
7. **Untrusted input is quoted as data and trust flags live on the work item** (Mastra).
8. **Privilege reduction instead of trusting the model** (Strands): agent without shell, sandbox without secrets, bot as outside contributor, independent audit of what the bot did.
9. **Process as reviewable files** (Fabro DOT, Warp YAML, Mastra board definitions).
10. **Written engineering rules enforced by lint/CI** (Fabro panic policy, clippy bans; SuperPlane model tx-debt counter).

## Patterns to avoid
- Breadth. SuperPlane has about 50 integrations and a factory flagged experimental inside a general product; Mastra's API has dozens of query combinations; Fabro is about 190k lines of Rust in the major crates (my count, tests excluded). This is V1's sprawl again.
- LLM-decided routing as the control plane (Strands, partly Warp). Fine for maintenance chat, weak for "predictable".
- External engine dependencies pinned by branch (Fabro on Petri).
- Heavy infra (Postgres + RabbitMQ + fleet manager; AWS AgentCore) for a small team.

## Fit to V2 (my read)
- Closest process model: Fabro (deterministic graph, human gates, git checkpoints, small enough surface to copy ideas).
- Closest state discipline for TLA+: SuperPlane work-order lifecycle plus Mastra revision-checked moves.
- Closest safety model: Strands.
- None showed a merge queue with deploy and cost control in the parts I read.

## Per-project notes
[Fabro](fabro.md) | [SuperPlane](superplane.md) | [Mastra Factory](mastra-factory.md) | [Strands Factory](strands-factory.md) | [Warp Factories](warp-factories.md)

## Depth reached (second pass)

| Project | Read in depth | Not read |
|---|---|---|
| Fabro | Run lifecycle docs, recovery planner, admission, server-side worker/lease/restart doc, PR supervisor, failure model | Petri engine (separate repo), agent loop, sandbox providers, web app, most of the 68k-line server |
| SuperPlane | Node queue worker, start of node executor and finalizer, factory design doc in full, runner and fleet READMEs | Action execution, integrations (280k lines), billing, RBAC, UI |
| Mastra Factory | Dispatcher claim loop and constants, lease SQL layer, transition service options, card run-state schema | ~80 percent of the dispatcher, routes, integrations, UI, SDK |
| Strands Factory | Architecture and security docs, goal loop, GitHub guardrail head, constants | Rust harness, SDK, CDK, portal |
| Warp | Product page only | Everything else |

"Full codebase" reads of these (several hundred thousand lines combined) were not done; I read the control paths that decide how work is leased, retried, recovered and gated.

## Cross-cutting findings from the control-path reads
1. **Every one of the strong systems treats the database as truth and messages as hints**, and has a sweep that repairs missed hints (SuperPlane: 1 min and 5 min sweeps; Mastra: `nextClaimableAt` plus 60 min recheck, 10 min heartbeat; Fabro: 30 s PR scan, startup reconcile).
2. **Completion is idempotent and counted once.** Mastra remembers the last 8 run ends, failures and moves per card; Fabro returns the same result on a committed resume; SuperPlane writes one status event per transition.
3. **Not all failures are retried.** Mastra parks auth and quota failures for a person; Fabro classifies six failure classes and aborts loops by failure signature; both cap approvals and attempts.
4. **Human gates fail closed** (Fabro) and **approvals park rather than block** (Mastra `proposed` state).
5. **Pin what ran.** Fabro pins the admitted graph by digest; Mastra and SuperPlane gate on the head SHA.
6. **Resource limits are explicit constants with comments** (lease 30 s, 10 in flight, 5 attempts, 6 h hang timeout, depth 8, depth 1 subagents).
