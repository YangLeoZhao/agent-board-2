# Ticket batch 7: instructions that become checks

Prototyped on main at 21f7130; the prototypes for 01, 02, 03 also apply to 91c639e, and 04 and 06 were run there. All prototypes are reverted. "User" is processor time. The machine was shared with other sessions' model checks (load 14 to 24 on 4 cores), so trust it over wall time.

| # | Title | Lane | Files | Guarded paths |
|---|---|---|---|---|
| 01 | the build check's full-suite fallback leaves whole-system tests to CI | GUARDED | scripts/test.sh, scripts/test.test.ts | scripts/ |
| 02 | a job in the VM is told where the model checker is | unguarded | runner/agent.ts, sandbox.ts, sandbox-lima.ts, lima.test.ts, runner.test.ts | none |
| 03 | CLAUDE.md, DESIGN.md and the Devin prompt need the owner's approval | GUARDED | .github/CODEOWNERS, server/github/codeowners.test.ts | .github/ |
| 04 | pin every model-check config | GUARDED | scripts/configs.ts, configs.test.ts, configs.pin (new) | scripts/ |
| 05 | run the old version of every changed test against the new code | GUARDED | scripts/old-tests.ts, old-tests.test.ts (new) | scripts/ |
| 06 | a ticket's "Changes test:" lines reach the commit message | unguarded today | runner/job.ts, devin.ts, runner.test.ts, devin.test.ts, test/world.ts | none; runner/devin.ts becomes guarded once 03 merges |
| 07 | report it in CI: BY HAND, not for the factory | GUARDED | .github/workflows/ci.yml | .github/ |

## Order

First wave, all in parallel (no shared file): 01, 02, 03, 04, 05. Then 06 after 02, because both change `runner/runner.test.ts`. If 06 goes before 03 merges it needs no owner approval; after, it does. 07 by hand after 05.

04 is best after pull request 420 (415 has merged). If 04 merges first, 420 fails its test until someone runs `node scripts/configs.ts > scripts/configs.pin` on that branch.

02 and 06 take effect only when the runner on each Mac is redeployed. 02 needs no new VM image.

## Evidence

**01.** Cause confirmed by reading and running. Timed with one planted line, in `scripts/deploy/deploy.sh` or `README.md`:

| Change | Before: wall, user | After: wall, user |
|---|---|---|
| .sh | 15 min 23 s, 712 s | 4 min 23 s, 222 s |
| .md | 13 min 2 s, 733 s | 4 min 59 s, 241 s |

None of the four runs was green. All failures but one were tests over their time limit on the loaded machine. The other, in the ".sh after" run, was `scripts/keyed-run.test.ts` finding a cache directory gone while it copied `node_modules`; it did not recur in the ".md after" run. `keyed-run`, `install` and `deploy` tests then passed alone, 74 of 74, on main's code. The simulation files that timed out before are no longer in the fallback.
Prototype: `test.test.ts` 17 of 17. Main's script: 6 fail (the four changed tests, and two for the reworded line). End-to-end half removed: 2 fail. Rename source ignored: 1 fails.

**02.** Confirmed by reading: jar installed at `/opt/tla/tla2tools.jar` (`provision-image.sh:42`), no `TLA2TOOLS` in `agentEnv`, GitHub not in `allowed-hosts.txt`. Reproduced here with a build's environment and no `.tools`: `Could not find or load main class tlc2.TLC`. With `TLA2TOOLS` set, the first eight configs gave their expected results before I stopped the run at 900 s. Prototype: `lima.test.ts` 52 pass; with the spread removed, or another path, the new test alone fails. `npm test -- --changed` for it: 3 min 23 s, green.
The host cannot see whether the file exists in the VM, so the ticket sets the variable for every Lima sandbox instead of testing for the file.
**This fixes the missing jar, not the time.** The whole of `scripts/tlc.sh` took 713 s in CI on pull request 415's branch and 1,004 s on 420's; a session's default command limit is 900 s and the VM is slower. The script cannot run a single config. See decision 3.

**03.** `CODEOWNERS` on main is the only list: `server/github/observe.ts` reads it for the owner wait, and branch protection has "require code owner reviews" on (read live). No code, config or test repeats it. Prototype: 7 of 7. Without each new line, without `/spec/`, or with `CLAUDE.md` anchored, the test fails naming the path. The Devin prompt stays in `runner/devin.ts`: moving it is about 25 lines plus imports, over the brief's limit. Cost: any change to that adapter waits for the owner (four changes so far).

**04.** Prototype of 20 lines plus the test; 23 configs on today's main, 43 on 420's branch, and it read both. An invariant dropped, `expect:` edited, config deleted, constant lowered, invariant commented out in a graph config, config added: the pinned test failed all six times.
Not covered: a weaker formula under the same name in a `.tla` file. That stays with the owner's review of `spec/`.

**05 to 07 (the owner's fifth item, split).** Why three: the factory cannot push a workflow file, so the CI step must be made by hand; and the declaration needs a runner change.
Prototype run on 79 merged commits, each against its parent. 62 changed or deleted a test. Of the factory's 49, 4 had a failing old version (T134, T153, T157, T163); of the 13 made by hand, 6. I read the test changes of T157 and T163: both are intended (a query count, a new field in the test data). T153's ticket announced its change. I did not check the others one by one, and one hand-made commit (a68f7b4, pull request 363) may have failed only from load. Newly skipped tests: one, in that commit. Time per commit: median 4 s, longest 101 s, on the loaded machine.
Scenarios seen working: loosened, deleted, moved, moved and loosened, newly skipped, declared. A renamed shared test helper made 15 old files fail to load; each would need its own line.
Final prototype: 3 of 3 tests; each of the three planted mistakes fails one or more. For 06: the runner and Devin tests pass, and each fails on its planted mistake; `npm test -- --changed` for it: 1 min 48 s, green. The workflow step in 07 was not run.

**How an intended change is declared.** The ticket's author puts the line `Changes test: <path>` in the ticket. The runner copies it into the commit message, which the build agent cannot write. The pull request body was the other idea, but the factory leaves it empty, it can be edited later, and an edit does not rerun CI. For a pull request made by hand, its author writes the same line in a commit message; there it is the author's own word, which the reviewer sees.

**What the check cannot see.** A deleted or loosened test whose old version still passes: nothing is broken now, but the coverage is gone. A loosened helper file. The `*.conformance.ts` files, which `scripts/mutants.count` covers.

**Why it only reports at first.** About one factory ticket in twelve would have been blocked. A forgotten line cannot be repaired by the build agent: it would spend its rework and park. I did not verify how the factory treats a declaration pushed by hand onto its branch.

## Not verified

Nothing was run in the real VM: whether the installed image has the jar (ticket 02 asks its builder to look), and how long 01's shorter fallback takes there. That a session follows a `CLAUDE.md` in a subdirectory is Claude Code's documented behaviour, not tested here.

## Decisions for the owner

1. **Report first, or block at once?** I recommend that the changed-test check warns until about 20 pull requests have passed with declarations working, then blocks. Newly skipped tests block from the start. "Report first" or "block at once" answers it.
2. **New instruction files.** Agents may also follow files that do not exist here yet, such as `AGENTS.md` or anything under `.claude/`. A build could add one without your approval. I recommend adding `AGENTS.md @YangLeoZhao` and `.claude/ @YangLeoZhao` to ticket 03. It is not in the ticket. "Yes, add them" or "no".
3. **Model checks in a build.** The full set is too slow for a build. I recommend one more small ticket so that `scripts/tlc.sh` can take the names of the configs to run, with CI still running all. "Yes" or "no".

## Noticed in passing

`runner/install.test.ts` has the default 5 s limit and went over it (5.2 to 6.6 s) in all four loaded runs. It may do the same in the build VM.
