# V2 setup record

Non-secret results from the setup walkthrough, filled in as each step verifies.
Secrets are never recorded here — only where they live.

## Stage 1 — GitHub sandbox

| Step | Result |
| --- | --- |
| 1.1 Account shape | Option B: personal account `YangLeoZhao`, paid plan. Private repos; every branch rule applies except "only the reviewer App may merge" (org-only), so the owner can merge around the factory — the factory detects and reports it. |
| 1.2 Sandbox repo | `YangLeoZhao/factory-sandbox` (private). Toy Python project, one CI job named `ci`, `CODEOWNERS` covering `owned/`. Landed via PR #1, merged by Leo 2026-12-06. Finding: no code-owner review was requested on PR #1 — GitHub never requests a review from the PR author, and the PR was owner-authored; the request fires once the builder App authors PRs. |
| 1.3 Builder App | `Factory Builder-YLZ` (slug `factory-builder-ylz`), App ID 6086318, installation ID 189734175, installed on factory-sandbox only. Permissions: Contents read & write, Pull requests read & write. Webhook off. Private key lives in Cloudflare Secrets Store (Leo reports the name as `builder-app-key`; reconcile against the store listing at step 3.3). The first generated key travelled through chat and was revoked and regenerated, per the walkthrough rule. Token probe deferred to Stage 3: the stored key is write-only and no Worker exists yet to spend it. |
| 1.3 Reviewer App | `Factory Reviewer-YLZ`, App ID 6086491, installation ID 189738916, installed on factory-sandbox only. Permissions: Contents read & write, Pull requests read & write, Checks read, Commit statuses read & write. Webhook off until step 3.4. Private key in Cloudflare Secrets Store (Leo reports the name as `Reviewer app key`; reconcile at 3.3). Token probe deferred to Stage 3, same reason. |
| 1.4 Dismiss stale approvals | ON (Leo's ruling, 2026-12-06). |
| 1.5 Protect `main` | Classic branch protection, read back via the API after Leo applied it: PR required, 1 approving review, dismiss stale approvals on, code-owner review on, required status check `ci`, branches up to date before merging (strict) on, conversation resolution on, admins included (no bypass), force pushes off, deletions off. Repo merge methods: squash only. Probes run by hand (issue 10 not built yet): direct push to `main` REFUSED; merge without approval REFUSED (probe PR #2, CI green, still REVIEW_REQUIRED). Deferred to the first builder-App-authored PR: the dismissal probe (incl. whether the factory's own branch update dismisses an approval) and the live out-of-date merge refusal — both need an approval on a PR, and GitHub bars the author from approving owner-authored PRs. Probe PRs #2 and #3 closed with these results commented on them; probe branches deleted. |

Stage 1 is complete with the two deferrals named above. Issue 10 is unblocked.

## Stage 2 — The Mac

| Step | Result |
| --- | --- |
| 2.1 Mac and Lima | MacBook Pro 16-inch, Intel Core i7-9750H @ 2.60 GHz, 32 GB, macOS 26.6.2. Lima 2.3.0 (Homebrew). Probe VM (`template:default`, Ubuntu x86_64): cold start 3m10s including the one-time 836 MB image download; warm start 53s with the image cached — the warm figure is the per-job overhead. VM answered `uname -a` (Linux 7.3.0-9 x86_64), deleted cleanly, `limactl list` empty afterwards. |
| 2.2 Keep-awake choice | Awake whenever the runner is running (Leo's choice, 2026-12-06): the runner holds a `caffeinate` assertion for its whole lifetime; Leo stops the runner when he wants the Mac to sleep. |
| 2.3 Runner user | Deviation from the script, Leo's call: instead of creating `factory-runner`, reuse the existing V1 factory user `fafactoryctory` (uid 503). Verified: not in the `admin` group (`id` output read), and `sudo -u fafactoryctory limactl --version` returns 2.3.0. `fhworker` was passed over — it also carries SSH access and the finance-harness setup. Recorded risk: the reused home may still contain V1-era agent configuration; V2 jobs run inside Lima VMs, not in this home. |

| 2.4 Model login | Leo's own Claude account (his choice over a factory-only account, 2026-12-06). Claude Code 2.1.337 installed for `fafactoryctory`. Token minted with `claude setup-token` on 2026-12-06, expires 2027-12-06; stored only at `/Users/fafactoryctory/.factory/model-token`. All three checks passed: `stat` shows `-rw-------` owned by `fafactoryctory`; no `ANTHROPIC_*` variables in that user's environment; a clean-environment call carrying the token answered `ok` on `claude-opus-5-5`. Renewal reminder set for 2027-11-22. Revocation, recorded now so nobody searches under pressure: there is no CLI command — claude.ai, Settings, Claude Code, Authorization tokens, revoke the entry (Settings, Account, "log out of all sessions" also invalidates it); afterwards verify with the same test call, which must fail. |

Stage 2 is complete (2.1 to 2.4).

## Stage 3 — Cloudflare and the model

| Step | Result |
| --- | --- |
| 3.1 Cloudflare account | The V1 board's account. Leo created the token `Muse` (Edit Cloudflare Workers template with the Zone policy removed), scoped to that account, no expiry; it lives in Muse's Secure Vault as the deploy connector. The older Cloudflare credential Muse holds cannot deploy Workers — verified: the probe deploy was refused ("No access to the specified resource"). With the new token the check PASSED: an empty Worker `factory-v2-probe` with a SQLite-backed Durable Object (`new_sqlite_classes`) deployed and was then deleted, so SQLite-backed Durable Objects are available on this account's plan. |
| 3.2 Model payment (D11) | Subscription token — Leo's ruling, 2026-12-06; executed as step 2.4. The design was revised for it on the design branch (no model proxy, no dollar spend limits in v0). Steps 3.3 to 3.5 proceed on the revised text when the server exists. |

## Follow-ups (Dec 6, 2026)

| Step | Result |
| --- | --- |
| F1 Alert channel (D7) | A GitHub issue, ruled by Leo 2026-12-06: the reviewer App opens an issue titled `ALERT: ...` mentioning Leo; closing the issue is the acknowledgement. Recorded here from design §15 and issue 18 (the earlier recording PR was closed unmerged). |
| F1 alerts.repo | `YangLeoZhao/factory-sandbox` (Leo, 2026-12-06): bare minimum until the bare-bones factory is built. agent-board-2 was considered — alerts are about the factory, and its home is there — and deferred by Leo's call; revisit after the bare bones exist. |
| F2 Reviewer App permissions | Actions and Issues added. Read by eye from Leo's screenshots of the App's Permissions & events page, 2026-12-06: Actions read & write, Issues read & write, Contents read & write, Pull requests read & write, Commit statuses read & write, Checks read, Metadata read, everything else no access — exactly the design's table for the reviewer App. The installation's acceptance was proven by F3's workflow printout (run 47685411072): actions write, issues write, contents write, pull_requests write, statuses write, checks read, metadata read. |
| F3 Probe keys | Leo ruled against the walkthrough's approval-gated environment (2026-12-06): neither Leo nor Muse in the critical path. A second key per App lives as secrets of the `probes` environment in agent-board-2 (no required reviewers; deployment branches restricted to main). The workflow `.github/workflows/probe-auth.yml` runs daily (13:17 UTC) and on manual dispatch; the `ALERT: test` issue opens only on a manual run with the alert input on. Check run 47685411072 PASSED: builder get-repository 200, reviewer get-repository 200, reviewer permissions printed (see F2), test alert issue created (201) in factory-sandbox, and Leo confirmed the GitHub notification reached his phone (2026-12-06). F3 complete. Two earlier runs failed: the first paste was mangled, then Muse's formatter PR (#32) corrupted every key with a literal backslash-n; the formatter was deleted at Leo's direction (PR #34) and the workflow uses each secret as stored. Probe keys are told apart from the server keys by creation time on each App's Private keys list (server keys: morning of 2026-12-06; probe keys: ~13:09 EST); fingerprints not yet captured. |
| F4 V1 runner conflict | Found loaded and running. Its config: leo-claude runs jobs as fafactoryctory (also fagent2, fagent3, fagent4) and jessie-claude as fjessie and fjessie2, every account with kill_user_processes_after_job true — so a V1 job would have killed V2's runner, which shares fafactoryctory. Leo chose to unload V1's runner (V1's board is frozen). `launchctl bootout` done 2026-12-06; check passed: `launchctl print` reports the service not found. Note: bootout lasts until reboot — the plist still sits in /Library/LaunchDaemons, so a Mac reboot brings V1's runner back; disabling it durably is a separate Leo call. |
| F1 Cost ceiling | $20 per merge, ruled by Leo 2026-12-06, against the estimate from token counts. Leo does not expect it to bind, because sessions run on a subscription. From design §14 and issue 20. |
