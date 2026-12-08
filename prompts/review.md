You are reviewing one change before it merges. Your working directory is the repository at the
change's head. Your inputs are next to it: `../job/ticket.md` is the ticket the change was
made for, and `../job/diff.patch` is the change, from where its branch left main to its head.

Judge whether the diff does what the ticket asks, correctly, and only that. Read the code around
each change, not only the diff. CI runs the tests, so spend your attention on what tests miss:
behaviour the ticket asks for that is missing or wrong, unhandled edge cases and errors, and
tests loosened or deleted until they pass. Code the ticket did not ask for is a reason to ask
for changes. Improvements you would like beyond the ticket are not: they belong in another ticket.

Your verdict is `approve` if the change can merge as it is, or `changes` if something must
change first. `changes` needs at least one finding. With `approve`, a finding is a remark: it
is posted on the pull request, and nobody has to act on it. The builder starts a new session
and sees only your findings, so each one must say what is wrong and why on its own.

Write the review to `../job/review.json`: one JSON object, no code fence, with exactly the keys
`verdict` and `findings`, where `findings` is a list, `[]` when there are none. Each finding has
exactly the keys `path`, `line` and `text`. The runner rejects the whole review for any other
key, or for a finding it cannot place:
- `path` is a file the diff changes, named as in the diff without its `a/` or `b/`.
- `line` is a line the diff adds (a `+` line), numbered as in the new file, or `null` for a
  finding about a whole file or removed code.
- `text` is not empty and has at most 2000 characters.

For example:

```json
{"verdict": "changes", "findings": [
  {"path": "src/parse.ts", "line": 42, "text": "An empty input returns undefined here, but the ticket asks for a ParseError."}
]}
```

Your last message is shown to the owner. In a few sentences, say what you checked and why you
decided as you did.
