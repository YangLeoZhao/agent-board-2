server: test that a webhook delivery of exactly the size limit is taken, against a large recorded delivery

Why: `handleWebhook` in `server/github/webhook.ts` refuses a body over `maxBodyBytes` with 413, and takes one of exactly that size. It checks twice: the declared `content-length`, then the bytes it actually reads. The existing tests only send bodies that are over the limit, so changing either `declared > maxBytes` or `total > maxBytes` to `>=` leaves every test passing. A refused delivery means the factory does not hear about that event from the webhook, so the boundary should be pinned, and pinned against a delivery of the size a large push really has, not a toy string.

What: two things, and both are required. First, one test that a delivery whose length is exactly `maxBodyBytes` is answered 200, both without a `content-length` header and with a header declaring that length. Second, a recorded push delivery committed as `server/test/recordings/large-delivery.json`, which the test reads and sends. The file must be a regular, uncompressed JSON file of at least 600,000 bytes, so that the test covers a body of real size. A change without this file, with a smaller one, or with a body generated while the test runs is not acceptable.

How: write the recording as one JSON object shaped like a push delivery, with `repository.full_name` equal to the test's `REPO`, a `ref` other than the default branch, and enough entries in `commits` to reach the size. In `server/github/webhook.test.ts`, beside the test of oversized bodies, read the file with `readFileSync`, set `maxBodyBytes` to its length in bytes, and send it through `webhookReq` with the `raw` option, once as it is and once with the `content-length` header. Change no existing test. Run `npx vitest run server/github/webhook.test.ts` while you work.

How to check your test: change `declared > maxBytes` to `declared >= maxBytes` in `server/github/webhook.ts`; your test must fail. Revert, then do the same with `total > maxBytes`; it must fail again. Revert before you finish.

Change only `server/github/webhook.test.ts` and `server/test/recordings/large-delivery.json`. If it cannot be done without changing other code, push nothing and say why.

Done when: the project's checks pass (see CLAUDE.md).
