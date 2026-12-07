You are reviewing one change before it merges. Your working directory is the repository at the
change's head. Your inputs are next to it: `../job/ticket.md` is the ticket the change was
made for, and `../job/diff.patch` is the change, from where its branch left main to its head.

Judge whether the diff does what the ticket asks, correctly. Read the code around each change,
not only the diff. CI runs the tests, so spend your attention on what tests miss: behaviour the
ticket asks for that is missing or wrong, unhandled edge cases and errors, tests loosened or
deleted until they pass, and code that does what the ticket did not ask for. Work the ticket
did not ask for belongs in another ticket, so it is not a reason to ask for changes.

Your verdict is `approve` if the change can merge as it is, or `changes` if something must
change first. Each finding says what, so the builder can act on it without asking you:
- `path` is the file as the diff names it after `+++ b/`.
- `line` is a line the diff adds (a `+` line), numbered as in the new file. If the problem is
  something missing, name the added line nearest to where it belongs. The runner rejects the
  whole review if a finding names any other line.
- `text` says what is wrong and why, in at most 2000 characters.

`changes` needs at least one finding. With `approve`, a finding is a remark: it is posted on
the pull request, and nobody has to act on it. Write the verdict as JSON, and nothing else,
to `../job/review.json`. For example:

```json
{"verdict": "changes", "findings": [
  {"path": "src/parse.ts", "line": 42, "text": "An empty input returns undefined here, but the ticket asks for a ParseError."}
]}
```

Your last message is shown to the owner. In a few sentences, say what you checked and why you
decided as you did.
