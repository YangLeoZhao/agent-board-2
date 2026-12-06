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

Stage 2 is complete. It unblocks nothing until issue 13 starts.
