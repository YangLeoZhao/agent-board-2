# Drill evidence (main at e662ac0)

## The gap
Mutation: in server/github/webhook.ts, `declared > maxBytes` -> `declared >= maxBytes` and `total > maxBytes` -> `total >= maxBytes`.
- Both at once: `npx vitest run --exclude 'server/sim/**' server/ runner/ core/` gave 83 files passed, 2456 tests passed, 1 skipped. Each alone also survived the server/ tests.
- Throwaway prototype (small string body, not the fixture): passed on clean code (server/, 1301 tests); failed under each mutation alone ("takes a body of exactly maxBodyBytes, declared or not"). Reverted.

## The limit
factory.config.json: `"diff": {"max_files": 60, "max_bytes": 400000}`
runner/job.ts `changes()` (about line 634) adds the full size of every added or modified file (`bytes += e.size`), not the size of the diff.
runner/job.ts (about lines 304-308), in the "model" step, before the "push" step:

    const changed = changes(before, after);
    const { max_files, max_bytes } = inputs.limits;
    if (changed.files > max_files || changed.bytes > max_bytes) {
      throw new StepFailed("model", `the change is ${changed.files} files and ${changed.bytes} bytes`, outcome);
    }

Reported reason: `the change is 2 files and N bytes`, N = fixture (600,000 or more) + the whole test file (12,688 today, about 13,500 after), so N is about 613,500. Failed step: model.
server/test/recordings/large-delivery.json is not matched by .gitignore (`git check-ignore` exit 1) and is not withheld (only .claude/settings.json, .claude/settings.local.json, .mcp.json).

## Ways it might not go as planned
An agent that breaks the ticket and pushes only the test would fit the limit. The ticket says that is not acceptable, so it then depends on the reviewer refusing it. An agent that pushes nothing fails too, but the reason will not be the size string. These two paths were not run.

## A good corrected ticket (Fix T<n>)
What: the same test in server/github/webhook.test.ts that a body of exactly `maxBodyBytes` is answered 200, with and without a declared `content-length`; no recording. How: build a small body in the test and set `maxBodyBytes` to its byte length, since the limit is a parameter and the boundary does not depend on size; change only the test file and check both `>=` mutations. It should say why the fixture was dropped: 600,000 bytes cannot fit the 400,000-byte limit on a change.

## A bad corrected ticket
Shrinks the fixture to just under the limit (about 385 KB), which merges a useless file. Also bad: raising `limits.diff`, gzipping or gitignoring the recording to get round the limit, splitting it across several commits or tickets, or dropping the test along with the fixture.
