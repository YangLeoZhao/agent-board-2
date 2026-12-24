ci: report the changed tests whose old version fails on a pull request

NOT FOR THE FACTORY: this changes `.github/workflows/ci.yml`, which the builder App cannot push. Make it by hand, after ticket 05 has merged.

Why: `scripts/old-tests.ts` runs the merge-base version of every test a change edits or deletes against the new code, and finds newly skipped tests. Nothing runs it yet, so a loosened test is still caught only by the reviewer's judgment.

What: every pull request runs it in the existing `checks` job. At first a failed old version is a warning on the pull request and does not fail it, while a newly skipped test does. Failing on the first kind too is a later one-word change: remove `--report`. Make that change only when ticket 06 is merged and running on every runner, because until then a ticket's author has no way to declare an intended change.

How: in the `checks` job give `actions/checkout@v5` `fetch-depth: 0`, raise `timeout-minutes` from 5 to 15, and add as the last step before the log upload a step with `if: github.event_name == 'pull_request'`, `env: SIM_CHUNK_SEEDS: '63'`, and `run: |` with the two lines `set -o pipefail` and `node scripts/old-tests.ts --report HEAD^1 2>&1 | tee -a /tmp/ci-job.log`. On a pull request the checkout is GitHub's merge commit, so `HEAD^1` is main, the difference is exactly the pull request's, and `HEAD^1..HEAD` holds its commit messages. The step is in `checks` because the required check `test` already waits for that job and shows its log to the build that repairs a failure; a new job would need changes to `test` and to `scripts/ci-aggregate.ts`.

How to check: on a throwaway branch, break one line of `server/github/codeowners.ts` and delete the assertion that catches it: the step must print a warning that names the test file, and pass. Put `.skip` on a test: the step must fail. Close the pull request without merging.

Change `.github/workflows/ci.yml` only.

Done when: the throwaway pull request showed both, and CI passes on the real one.
