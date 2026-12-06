# software-factory (nicolasmelo1) — Code Study

**Repo:** https://github.com/nicolasmelo1/software-factory (MIT), binary `sf`, v0.4.4. Scope note: this is **not** a ticket→PR factory — it runs no agents and dispatches no work. It is a guardrail harness that agent loops run inside: a CLI gate for hooks/CI that enforces a repo's architectural decisions. That narrower scope is precisely why it's interesting for V2's gate layer.

## Size

| Measure | Value |
|---|---|
| Files | 310 |
| Rust | 20,043 LOC in `src/` (45 files); 20,469 total `.rs` |
| Rule catalog | 44 YAML files (L0:4, L1:6, L2:8, L3:3, L4:9, L5:3, L6:11); 45 rules shipped, 38 enabled on itself |
| Docs | 76 Markdown files, ~4,650 lines (generated from code; `sf docs --check` fails on drift) |
| Tests | 218 inline `#[test]`s + proptest + fixtures (below) |
| Dependencies | 17 direct crates: clap, tree-sitter + 5 grammars (Py/TS/Go/Rust/Ruby), serde_yaml/json, globset, ignore, regex, sha2 |
| Largest files | `src/checks/plan_declaration.rs` 2,043 · `checks/cadence.rs` 1,725 · `checks/runtime_pin.rs` 1,176 · `fixtures.rs` 1,147 · `escapes.rs` 1,145 · `main.rs` 1,082 |

## Architecture map

- **Rule = one YAML entry, two halves.** Mandatory `statement` / `why` / `fix` prose (the catalog refuses to load without `why` and `fix`) plus a `check`. Worked example, `L1.SKIPPED_TESTS_STATE_A_REASON` (`catalog/L1/skipped-tests-state-a-reason.yaml`): the prose explains *why* a bare skip is a finding (a hole in coverage that reports green; the cheapest way to turn a red suite green) and why it must be AST-based (a line check flags correct multi-line skips and teaches people to ignore the rule). The check is a tree-sitter query per language matching a skip call with empty arguments, plus an `unless` query for TypeScript (skip call with a comment anchored directly above cancels the match — negation-over-siblings isn't expressible in one query, so two positive queries and a set difference).
- **Check kinds — the honest caveat.** Only 5 of 44 catalog rules are `kind: shape` and 4 are `text_pattern`. The rest dispatch to ~15 bespoke Rust implementations in `src/checks/` (`cadence` ×14, `toolchain` ×7, `lock` ×3, `nested`, `complexity`, `evidence`, `expiry`, `runtime_pin`, `command`…). The declarative form covers structural placement/grain rules; the load-bearing meta-rules are code.
- **Mutation proof (L5).** Every rule ships the smallest repo that violates it: compiled-in fixtures in `src/fixtures.rs` for the shipped catalog (e.g. `L0.EXCEPTIONS_HAVE_ONE_HOME` gets the same error class defined in a service file in all five languages) and per-repo `.software-factory/mutations/<RULE_ID>/` dirs. `sf verify` runs each enabled rule against its fixture and fails if it doesn't fire **in every language the rule declares a query for**; where a fixture carries a `fixed:` variant, verify also fails if the repair doesn't clear it. Generated hooks and CI run `verify` *before* `check`.
- **State, all in-repo under `.software-factory/`:** `policy.yaml` (which rule instances are on, scopes, ceilings; instances can carry a `when:` dependency-version condition read from the manifest), `ratchet.yaml` (pre-existing violations frozen with `review_by` dates — the build fails when a date passes), hash **locks** over policy/ratchet/local rules/hooks/workflow, `catalog.lock.json` (records each enabled rule's reach), and L3 **evidence** records whose digest of activation paths expires the evidence when the code moves.
- **Anti-weakening machinery (L2).** `FACTORY_CONFIG_IS_LOCKED` makes any guardrail edit show up as a deliberate re-lock line in the diff; `POLICY_ONLY_TIGHTENS` reads the *direction* of a policy change — disabling a rule, widening an exclusion, raising a ceiling, deferring a review date all fail; strengthening passes silently. `L5.NO_INERT_RULE` fails an enabled rule pointed at nothing (empty scope, version condition no longer matched) — it must be repointed or switched off *in writing* in `docs/rules.md`.
- **Pipeline & human gate.** `sf init` (or the `/factory-init` skill; an `interview/decisions.yaml` decision tree instantiates templated rules with the team's own names) → `sf verify` → `sf check`, wired into a generated pre-commit hook and GitHub workflow. Four agent skills (init, author, triage, evidence). Exactly one human gate, stated in `docs/method.md`: "An agent may propose policy. A human merges it." Agents may author rules, seed the ratchet, gate evidence — policy changes land only via human-merged PR. A nice touch for retry loops: after 3 failed attempts on a finding, `sf check`'s output appends an **escape log** (`src/escapes.rs`) — what was already tried on that finding, plus one minimal diff the tool itself proved clears the rule elsewhere.

## Against the V2 criteria

**Predictable — strongest axis.** Deterministic checks, hierarchical exit codes (tool-couldn't-run ≠ violations), catalog digest printed in `sf --version` because the rules ship inside the binary and a version number alone doesn't identify them.

**Clean/simple — genuinely.** One binary, 17 deps, no daemon, no database; the method is readable in an afternoon and the author treats that as a feature. The code's module doc-comments state the failure each module exists to prevent.

**Resilient — in its lane.** It can't be silently degraded: dead checks fail `verify`, inert rules fail `check`, weakened policy fails the tightening check, stale evidence expires itself. Failure modes are local and legible.

**Self-operating — deliberately not.** No scheduler, no dispatch, no unattended loop; it's a gate other systems invoke. Judged as a factory it's missing the factory; judged as a component it's complete.

**Weaknesses / scaling, honestly.** (1) Per-rule cost is high: prose + one query *per language* + one fixture *per language* + a docs section. For one or two languages and a few dozen structural rules that's sustainable; at five languages the fixture burden is already visible (1,147 lines of fixtures for 45 rules), and it grows multiplicatively, not additively. (2) The pattern only reaches what's structurally decidable — the author's own catalog proves it: most consequential rules (evidence expiry, tightening direction, plan cadence) escaped YAML into bespoke Rust kinds, and L6 explicitly owns no scanner, only asserting external tools stay wired in. Semantic rules ("this change is wrong") are out of reach by design. (3) Single-author, pre-1.0, and the catalog-in-binary model means an upstream release can turn a consumer's build red with no diff in their repo — the README itself warns to pin the tag. (4) The human-merge gate is a social convention backed by git, not a mechanism inside the tool; a determined agent with push rights can still merge.

## 3 most steal-worthy ideas

1. **`verify` before `check`: mutation-proven gates.** Every check ships a violating fixture *and* a repaired variant; CI fails if the check stops firing or fires on the fix. V1's blocked-line cross-check was a primitive instance — V2 should make this the acceptance test for every tier/guard/merge gate it has. A green gate that never fires is V1's most repeated silent failure, and this kills it mechanically.
2. **Direction-aware guardrail locking.** Hash-lock the policy + a tightening-only rule: loosening any gate requires a human-merged PR *about that gate*, while pre-existing violations are frozen in a ratchet with expiry dates that turn the build red. This is the concrete mechanism behind "agents can't relax the rules to go green" — stronger than V1's prose prohibitions and cheaper than review attention.
3. **Prose↔check pairing enforced in both directions, plus the escape log.** A rule with no `why` fails to load; prose quoting a nonexistent command fails the check (`L4.RULE_PROSE_NAMES_A_REAL_COMMAND` compares quoted commands against the actual CLI definition) — docs drift becomes a failing test instead of a discovery. And when an agent is stuck on a finding, show it what it already tried and one tool-proven way out, instead of letting it re-read the same static fix text — directly portable to V2's build/fix retry loops.
