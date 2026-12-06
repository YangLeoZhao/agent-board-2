# shipmill — Factory Study

**Repo:** https://github.com/shipmill/shipmill (MIT, v0.236.1, alpha; studied by reading text only — nothing executed).

## Size

| Measure | Value |
|---|---|
| Files | 1,903 (541 `.py`, 1,050 `.json` mostly eval fixtures) |
| CLI source | **62,206 LOC** Python across 106 modules in `src/shipmill/` |
| Skill scripts | **38,529 LOC** Python inside the 6 Claude Code skills |
| Tests | ~149k LOC, **7,574 test functions** |
| Runtime dependencies | **Zero** — `pyproject.toml: dependencies = []`, stdlib only (Python 3.14) |
| Largest files | `cli.py` 6,703 · `gate.py` 5,347 · `app_gh.py` 2,274 · `doctor.py` 2,110 · `status.py` 2,062 · `item_status.py` 2,034 · `github.py` 1,987 |
| Process weight | 116 numbered spec docs, a decisions register past D-99, 4,279-line CHANGELOG; it releases itself through its own lanes |

## Architecture map

- **Two halves.** The *release side* is plain GitHub Actions: `init.py` generates workflows (`prepare/publish/release/deploy/operate/land`) into the user's repo; the CLI + `.github/shipmill.toml` policy drive lanes (dev/rc/stable/hotfix), CI runs on the exact release commit before tagging, `shipmill operate` does health checks, bake time, environment promotion and automatic rollback with an incident issue on failure (`operate.py`, `land.py`, `policy.py`).
- **The agent side is not serverless — it's a local daemon.** `gate.py` (5,347 lines) runs under launchd on the maintainer's host: each tick it derives the repo's state by running the ship-watch skill's `watch_state.py` (8,636 lines), asks Claude Code which sessions are alive, and launches a background session (`claude --bg` / detached `claude -p`) only when there is work, no live session, and the state changed since last launch. Triage/fix/land are prose skills; the gate is the only scheduler.
- **GitHub-as-database, genuinely.** Work state is issues, labels, PRs, tags, milestones, deployments — nothing else. The cleverest piece: **claims are git refs** (`claims.py`, spec 102): `refs/shipmill/claims/<N>` points at an empty-tree commit whose message names holder + lease expiry; take/renew/release are compare-and-swap ref writes GitHub itself arbitrates, notifying nobody and touching no issue.
- **Autonomy policy** (`autonomy.py`, 311 lines, the cleanest file in the repo): `[autonomy]` in the TOML gives each stage `observe < propose < act`; defaults are opinionated (triage/fix act, **land proposes** — merging stays human until configured, intake can never act, revert observes). `shipmill autonomy` prints configured vs effective level *and its source* (default/config/prompt/hold) for every stage.
- **The hold:** any open issue labelled `shipmill-hold` drops every `act` to `propose` repo-wide (`Hold.read` → `effective()`); openable from a phone, no deploy, no config edit. It degrades rather than freezes — observation and proposals continue.
- **Failure handling:** failed deploys roll back and open incidents; a red default branch has its own `revert` stage (default observe); a "leaks" concept (`docs/leaks.md`) tracks work that escaped the pipeline; the ship-watch skill exists solely to catch stalled releases, missing uploads and untriaged issues after the fact.

## Judgment vs the V2 criteria

**The "simplest design in the field" claim: true of the concept, false of the implementation.** The architecture diagram really is the smallest of all six systems studied in its wave — no server, no database, one config file, zero dependencies. But the complexity didn't vanish; it moved. Deriving trustworthy state from GitHub artifacts every tick costs an 8,600-line state script plus 5,200- and 4,600-line siblings; the scheduler is a 5,300-line local daemon; the CLI is 62k LOC with a 6,700-line `cli.py`. Total first-party Python ≈ 250k LOC — more than Fabro's factory layer. Simplicity here is *operational* (nothing to host, nothing to back up), not *code* simplicity.

**Strengths**
- *Resilient (state):* there is no database to corrupt, wedge or back up; kill the host and the worst case is re-deriving state from GitHub. CAS claim refs are the best leasing mechanism in any system studied — GitHub is the arbiter, expiry is in the commit message, a claim notifies nobody.
- *Predictable (policy):* autonomy is typed, ranked, per-stage, and self-reporting with provenance (`shipmill autonomy` shows configured/effective/source). The hold is a *degrade* switch, not a kill switch — strictly better than V1's freeze-by-surgery.
- *Clean (discipline):* zero runtime dependencies; every module opens with a docstring stating its spec number and contract; 7,574 tests; decisions numbered and cited inline (D-63, D-99).
- *Self-operating (release half):* lanes + operate genuinely run unattended in Actions, including rollback — the only studied system whose automation extends past merge to production.

**Weaknesses / gaps**
- *The agent half is hostage to one laptop:* the gate is launchd on the maintainer's machine; sleep the machine and triage/fix/land stop (only Actions keep running). "No server" means "your Mac is the server," with none of a server's supervision.
- *Predictability ends where the skills begin:* triage/fix/land are prose `SKILL.md` protocols executed by Claude Code sessions; the gate decides *when* to launch, never *what happens inside*. Same prompt-as-control exposure as Strands.
- *State derivation is the hidden monolith:* because GitHub is the database, every "what is true?" question is a fresh multi-thousand-line derivation (`watch_state.py`, `item_status.py`, `status.py` ≈ 13k LOC combined) re-run per tick — V1's D1 queries were cheaper and more direct.
- *Alpha churn, self-declared:* policy keys change between minor versions; 116 specs and counting suggests a design still accreting surface (goals, intake, upgrades, reverts…) — the minimal core is growing the same barnacles V1 grew.

## 3 most steal-worthy ideas

1. **Claims as CAS git refs.** Leases arbitrated by the git host itself: ref create = take, `updateRefs` from the read tip = renew/takeover, refusal = taken. No lease table, no fencing-token code, no notification noise. Directly replaces V1's gating-lease machinery for any git-hosted V2.
2. **Autonomy as a ranked, per-stage policy with provenance — and a hold that degrades instead of stops.** `observe/propose/act` per stage in one config file, an `autonomy` report showing configured vs effective vs source, and one labelled issue that drops `act`→`propose` globally. This is Leo's halt switch done right: one action, reversible, and the system stays observable while held.
3. **Zero-dependency, policy-in-one-file discipline for the deterministic half.** The release/deploy/rollback machinery — the part that must never improvise — is stdlib-only Python driven by a single TOML the owner writes, running in commodity CI. It proves the coordinator-as-code recommendation from the V1 analysis can go further than we assumed: even deployment can be policy + CLI, no service at all.
