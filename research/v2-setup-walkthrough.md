# V2 setup walkthrough: instructions for Muse

**For Muse.** Leo has to set up accounts, repositories and credentials that no agent can create for him. Your job is to walk him through it, one step at a time, and to verify each step before moving on. This file is the script. `research/v2-tech-design.md` ("the design") says why each thing is needed.

## How to run the walkthrough

1. **One step at a time.** Give Leo one step, wait until it is done, verify it, record it, then give the next. Never send the whole list.
2. **Say why first.** Open each step with one sentence on what it unblocks. Leo decides faster when he knows what a step buys.
3. **Verify, do not trust.** Every step has a check. Run it yourself where you have access. Where you do not, ask Leo to run the command and paste the output. "Done" without the check's output is not done.
4. **Never handle a secret in chat.** Do not ask Leo to paste a key, token or private key, and do not print one. Secrets go from the place they are created straight into the store the step names. If Leo pastes one by mistake, tell him to revoke it and make a new one.
5. **Check the current documentation.** GitHub's and Cloudflare's screens change. Where this file names a menu or a permission, confirm it against their current docs before you tell Leo where to click. If they differ, follow the docs and fix this file in the same pull request.
6. **Stop on a mismatch.** If a check fails, or GitHub or Cloudflare does not offer what a step assumes, stop and tell Leo exactly what you found. Do not work around it. A setting that cannot be applied is a finding about the design.
7. **Decisions are Leo's.** Four steps contain a decision. Give the recommendation and its cost in two sentences, and let him choose. Record what he chose.
8. **Record as you go.** Write the non-secret results into `research/setup-record.md` and open a pull request for it when a stage is complete.

The setup is in four stages. Each stage is needed only when the build reaches the issues it unblocks, so do not start a stage early.

| Stage | Unblocks | When |
|---|---|---|
| 1. GitHub sandbox | issue 10, the probes | done, Dec 6, 2026 |
| **Follow-ups F1 to F4** | issues 10, 12, 13 and 18 | **now** |
| 2. The Mac | issues 13, 14 and 15: the runner, its sandbox and its model login | done, Dec 6, 2026 |
| 3. Cloudflare | issue 17, the first end-to-end run | 3.1 done. The rest when issue 09 is green |
| 4. Alerts | issue 18 | when issue 17 is green |

---

## Follow-ups: do these next

A review of the build issues against the setup record found four things. F1 only needs recording. F2 to F4 need Leo. Do them in order: F3's check also proves F2.

### F1 Record two rulings

**Why.** Leo ruled both on Dec 6, 2026, and the pull request that first recorded them was closed without merging. They are now in the design (§15, §14) and in issues 18 and 20.

- **The alert channel is a GitHub issue**, for now: the lowest lift. The reviewer App opens an issue titled `ALERT: ...` that mentions Leo. Closing the issue is the acknowledgement.
- **The cost ceiling is $20 per merge**, against the estimate from token counts. Leo does not expect it to bind, because sessions run on a subscription.

**You do.** Add both to `research/setup-record.md`. Nothing for Leo to do.

**Ask Leo one thing:** which repository alert issues are opened in. Recommended: the repository the factory is working on, which today is `YangLeoZhao/factory-sandbox`. The reviewer App is already installed there, so nothing new is needed. **Record** his answer as `alerts.repo`.

### F2 Give the reviewer App two more permissions

**Why.** The setup record shows the reviewer App with Contents, Pull requests, Checks and Commit statuses. Two are missing.

| Permission | Level | What breaks without it |
|---|---|---|
| Actions | read and write | rerunning a failed CI run is refused. That is how the factory tells a flaky test from a broken change (issue 12, probe 9) |
| Issues | read and write | the App cannot open an alert issue (issue 18) |

The builder App needs no change.

**Leo does.** Confirm the path against GitHub's current docs before you read it out.

1. Opens the reviewer App, `Factory Reviewer-YLZ`, in his account's developer settings, under GitHub Apps.
2. Under "Permissions & events", repository permissions: sets **Actions** to read and write, and **Issues** to read and write. Saves.
3. GitHub then asks the account where the App is installed to accept the new permissions. Leo opens his installed GitHub Apps, finds `Factory Reviewer-YLZ`, and accepts the request. Until he accepts, the App keeps its old permissions.

**Check.** F3's workflow prints the installation's permissions. They must include `actions: write` and `issues: write`. Until F3 exists, ask Leo to read you the permission list on the installation's page, and say in the record that it was read by eye.
**Record** the App's permissions after the change.

### F3 Keys that the probes can read

**Why.** Issue 10 runs fourteen probes against the sandbox, and each one has to sign in as an App. The Apps' keys are in Cloudflare's secret store, which can be written but not read back. So today nothing outside a deployed Worker can sign in as either App, and issue 10 cannot run.

**Ask Leo to choose.**

| Option | Gets | Costs |
|---|---|---|
| A second key per App, kept as secrets of a GitHub Actions environment that needs Leo's approval for every run (recommended) | the probes run from a workflow he starts and approves. The keys never touch chat or an agent's machine, and a branch cannot read them without his approval | two more keys exist. Each run needs one click from Leo |
| Run the probes inside a Cloudflare Worker bound to the existing keys | no second copy of any key | every probe change is a deploy, and results have to be fetched back out |
| Put a second key in the builder agent's own secret store | the simplest to run | a copy of each key lives with an agent |

GitHub allows an App several private keys at once. A second key does not disturb the one in Cloudflare, and can be revoked by itself.

**If he chooses the first, Leo does.**

1. In `YangLeoZhao/agent-board-2`, under Settings, Environments: creates an environment named `probes`, and adds himself as a required reviewer. Confirm in GitHub's docs that required reviewers are available for a private repository on his plan. If they are not, stop and tell him: the approval gate is the point of this option.
2. For each App, in its settings under "Private keys": generates a private key. A `.pem` file downloads.
3. In the `probes` environment, adds two secrets by pasting each file's whole content into GitHub's form: `PROBE_BUILDER_APP_KEY` and `PROBE_REVIEWER_APP_KEY`. Nothing is pasted into chat.
4. Deletes both downloaded files and empties the trash.

**You do.** Open a pull request that adds `.github/workflows/probe-auth.yml`: started by hand, in the `probes` environment. For each App it signs in with the probe key, creates an installation token for `factory-sandbox`, and prints only the HTTP status of "get a repository". For the reviewer App it also prints the installation's permission list, and opens one issue titled `ALERT: test` in the repository from F1 that mentions Leo. It prints no key and no token. Leo merges it.

**Check.** Leo starts the workflow. It waits for his approval, which shows the gate works. After he approves:
- both sign-ins answer 200
- the reviewer App's permissions include `actions: write` and `issues: write`, which completes F2
- Leo's phone shows a GitHub notification for `ALERT: test`. If it does not, his GitHub mobile notifications for mentions are off, and alerts would not reach him: fix that now. He then closes the issue.

**Record** the environment's name, the two secret names, and each probe key's fingerprint as GitHub shows it in the App's settings, so the probe key can be told apart from the server's and revoked alone. Never the keys.

### F4 Check that V1's runner cannot kill V2's

**Why.** V2's runner runs as the macOS user `fafactoryctory`, which V1 used. V1's runner has an option that, after each job, kills every process of its job user. If V1's runner is still loaded on the Mac and that user is one of its job users, it will kill V2's runner and its virtual machines.

**Leo does.** Runs this and pastes the output:

```bash
sudo launchctl print system/com.agentboard.runner
```

- It says the service could not be found: V1's runner is not loaded. Done.
- It prints a service: V1's runner is loaded. The output shows the path after `--config`. Ask Leo to show, from that config file, each account's `run_as_user` and `kill_user_processes_after_job`, and nothing else from the file.

**If V1's runner is loaded and `fafactoryctory` is one of its job users, ask Leo to choose.**

| Option | Gets | Costs |
|---|---|---|
| Unload V1's runner (recommended while V1's board is frozen) | V2's runner is safe | V1 runs no jobs on this Mac until it is loaded again |
| Give V2 a macOS user V1 never used | both can run | redo steps 2.3 and 2.4 for the new user, including a new token file |

**Check.** After his choice, the first command reports no service, or the config shows `fafactoryctory` is no longer a V1 job user.
**Record** what was found and what he chose.

**The follow-ups are done** when F1 to F4 are recorded. Tell Leo that issue 10 is unblocked, and that issues 12, 13 and 18 no longer wait on him.

---

## Stage 1: the GitHub sandbox

### 1.1 Decide where the sandbox repository lives (decision D6)

**Why.** The factory relies on GitHub to refuse bad merges. Those rules need branch protection, and on a private repository branch protection needs a paid plan. One rule, "only the factory may merge", is offered only to repositories owned by an organization.

**Ask Leo to choose.**

| Option | Gets | Costs |
|---|---|---|
| A private repository in an organization on a paid plan (recommended) | every rule in design §10.1, including "only the reviewer App may merge" | a paid organization plan |
| A private repository on his personal account with a paid plan | every rule except "only the reviewer App may merge". A person with write access could then merge around the factory, which the factory detects and reports but cannot prevent | a paid personal plan |
| A public repository | the rules without a paid plan | the sandbox's code and pull requests are public |

**Check.** None yet. **Record** the owner, and the plan.

### 1.2 Create the sandbox repository

**Why.** The probes and the first end-to-end runs need a repository that is safe to break.

**Leo does.** Creates a private repository named `factory-sandbox` under the owner from 1.1, with a README, and gives you write access.

**You do**, by pull request to the sandbox, which Leo merges:
- A toy project with a real test suite that takes under a minute. Any language. It only needs tests that can pass and fail.
- A workflow `.github/workflows/ci.yml` with one job named `ci`, triggered by `pull_request` and by `push` to `main`.
- A `CODEOWNERS` file that gives one directory, `owned/`, to Leo's GitHub user, and a file in that directory.

**Check.** A pull request that changes a test shows a check named `ci`, and a push to `main` runs it too. A pull request touching `owned/` shows Leo as a requested code owner.
**Record** the repository's full name and the check name.

### 1.3 Create the two GitHub Apps

**Why.** The builder App pushes branches and opens pull requests. The reviewer App approves and merges. Splitting them means a runner, which only ever holds a builder token, can never approve or merge its own work. Design §3.14.

**Leo does**, twice, in the settings of the owner from 1.1. Confirm the permission names against GitHub's current docs before you read them out.

| | Builder App | Reviewer App |
|---|---|---|
| Name | `factory-builder-<owner>` | `factory-reviewer-<owner>` |
| Contents | read and write | read and write |
| Pull requests | read and write | read and write |
| Checks | none | read |
| Commit statuses | none | read and write |
| Actions | none | read and write |
| Issues | none | read and write |
| Metadata | read | read |
| Webhook | off | off for now. Stage 3 turns it on |
| Where it can be installed | only this account | only this account |

Then, for each App: installs it on `factory-sandbox` only, and generates a private key.

**Where the keys go.** For stage 1 the probes run from your own environment. Leo saves each downloaded `.pem` file directly into the secret store you use for this work. He does not open it, paste it, or commit it. In stage 3 the same keys go into the Worker's secrets.

**Check.** With each App's key, create an installation token limited to `factory-sandbox` and call "get a repository" with it. Both succeed. A builder token asked to approve a pull request it opened is refused: that is probe 4, and it is fine to run it now.
**Record** each App's id, slug and installation id. Never the keys.

### 1.4 Decide whether approvals are dismissed on new commits (decision D5)

**Why.** This is the GitHub-side lock against someone adding a commit after an approval and merging it. Design §10.1 and §6.5.

**Ask Leo to choose.**

| Option | Gets | Costs |
|---|---|---|
| On (recommended) | GitHub itself drops an approval when the pull request changes | if GitHub also treats the factory's own "merge main into the branch" as a change, Leo is asked to approve an owner-path pull request a second time. Probe 6 will measure whether it does |
| Off | Leo is never asked twice | the factory's own check is the only guard against a commit added after approval |

**Record** the choice.

### 1.5 Protect `main`

**Why.** These settings are the second, independent lock on every merge property the specs prove. Design §10.1 has the full table and what each one guarantees.

**Leo does.** Adds a ruleset, or branch protection, for `main` on `factory-sandbox`:

- Changes only by pull request. No direct pushes, no force pushes, no deletion.
- Required status check: `ci`.
- Branches must be up to date before merging.
- One approving review required.
- Dismiss approvals when new commits are pushed: as chosen in 1.4.
- Review from code owners required.
- Squash merging only. Turn the other merge methods off in the repository settings.
- No bypass for anyone, administrators included.
- If the owner is an organization: only the reviewer App may merge into `main`.

**Check.** Run the probes of issue 10. They are the check for this step: a direct push to `main` is refused, a merge of a red or out-of-date head is refused, a merge without approval is refused. If issue 10 is not built yet, check the three by hand with a throwaway pull request, and say so in the record.
**Record** which settings were applied, and any that GitHub did not offer.

**Stage 1 is done** when 1.1 to 1.5 are recorded and the pull request with the record is open. Tell Leo that issue 10 is unblocked.

---

## Stage 2: the Mac

Runners run on Leo's Mac for now, with one Lima virtual machine per job (design §9, decision D1).

### 2.1 Check the Mac can run Lima

**Why.** A job runs code a model wrote. The virtual machine is what keeps that code away from Leo's files and logins.

**Leo does.** Installs Lima with Homebrew. Tells you the Mac's model, processor and macOS version.

**Check.** Ask Leo to run these and paste the output. Read the result yourself: do not accept "it worked".

```bash
limactl --version
```

```bash
time limactl start --name=factory-probe --tty=false template://default
```

```bash
limactl shell factory-probe uname -a
```

```bash
limactl delete --force factory-probe
```

The machine starts, answers, and is gone afterwards (`limactl list` shows nothing). **Record** the Lima version and the start time. If the start takes more than two minutes, record it and tell Leo: start-up time counts against every job's time limit.

### 2.2 Keep the Mac awake while the runner runs

**Why.** A sleeping Mac builds nothing. The factory treats "no runner online" as a normal state and alerts after 10 minutes, but it is better not to cause it.

V1 solved this in its runner config with `prevent_sleep`, which holds a `caffeinate` assertion while the runner is alive. V2's runner does the same (issue 13).

**Ask Leo** which he wants: the Mac stays awake whenever the runner is running, or only while a job is in progress. **Record** the choice. Nothing to install: `caffeinate` ships with macOS.

### 2.3 A place for the runner

**Why.** V1's runner needed a second macOS user per account because its agents ran on the host. V2's agents run inside a virtual machine, so one ordinary user is enough. The runner still holds one credential of its own and must not share a home directory with Leo's daily work.

**Leo does.** Creates a standard, non-administrator macOS user named `factory-runner`.

**Check.** `id factory-runner` shows the user and that it is not in the `admin` group. That user can run `limactl --version`.
**Record** the user name.

### 2.4 The model login (decision D11, ruled)

**Why.** Every build and review is a Claude Code session on Claude Opus 5.5, paid for by a Claude subscription. Leo ruled that on Dec 6, 2026. The login is a token made once on the Mac. The runner passes it into each job's virtual machine. Design §9 says what protects it there and what does not.

**Ask Leo to choose which account.**

| Option | Gets | Costs |
|---|---|---|
| An account used only by the factory (recommended) | the factory's usage limits and Leo's own do not compete, and a leaked token exposes nothing of his | a second subscription |
| Leo's own account | nothing extra to pay | a busy factory can use up the limit he works under, and a leaked token is a login to his account |

V1 used two accounts, one runner slot each. More accounts later means more slots and more usage before a limit.

**Leo does**, logged in on the Mac as `factory-runner`. Confirm each command against Claude Code's current documentation before you give it.

1. Installs Claude Code for that user.
2. Runs `claude setup-token` and signs in with the chosen account in the browser. The command prints a token and does not save it.
3. Puts the token into the file `~/.factory/model-token`, by pasting it into an editor in that same terminal, and sets the file to be readable by that user only. He does not paste it into chat or anywhere else.
4. Sets a calendar reminder: the token lasts one year.

**Check.** Ask Leo to run these as `factory-runner` and paste the output. None of them prints the token.

```bash
stat -f '%Sp %Su' ~/.factory/model-token
```

It must show `-rw-------` and `factory-runner`.

```bash
env | grep -c '^ANTHROPIC_'
```

It must print `0`. An `ANTHROPIC_API_KEY` in that user's environment would silently replace the subscription.

```bash
env -i HOME="$HOME" PATH="$PATH" CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.factory/model-token)" claude -p --model claude-opus-5-5 --max-turns 1 "Reply with the single word ok."
```

It must answer `ok`.

**Record** which account, by a label and not its email, the date the token was made, and the date it expires. Never the token.

**If the token is ever suspected of leaking**, it is revoked and replaced the same day. Find the current way to revoke it in Claude's documentation now, and record where, so nobody has to look for it under pressure.

**Stage 2 is done** when 2.1 to 2.4 are recorded.

---

## Stage 3: Cloudflare

### 3.1 The Cloudflare account

**Why.** The server is one Worker and one Durable Object with SQLite storage (design §1).

**Leo does.** Tells you which Cloudflare account to use. V1 runs on one already. Creates an API token that can deploy Workers on that account only, and stores it as a secret for the deployment, never in chat.

**You do.** Confirm in Cloudflare's current docs that SQLite-backed Durable Objects are available on the account's plan. If they are not, stop and tell Leo before anything is deployed.

**Check.** With the token, a deploy of an empty Worker named `factory-v2-probe` succeeds, and deleting it succeeds.
**Record** the account name and the plan. Never the token.

### 3.2 The Worker's secrets

**Why.** The server needs the two App keys, the webhook secret and the owner's token. They exist nowhere else: no runner and no sandbox ever holds them. The server holds no model credential: sessions use the token from step 2.4, which stays on the Mac.

**Already done.** Both App keys are in Cloudflare's secret store. `research/setup-record.md` has the names Leo reported for them. Read the store's listing and reconcile the names with the record before issue 17 binds them.

**Leo does.** Adds two more secrets to the same store, pasting each value into Cloudflare's form or the command line's prompt, not into chat.

| Secret | From |
|---|---|
| the webhook secret | a new random value Leo generates. He enters the same value in step 3.3 |
| the owner's token | a new random value. It is the bearer token for Leo's command-line client |

**Check.** The store's listing shows four names. It never shows values.
**Record** the four names exactly as the store lists them.

### 3.3 Turn on the reviewer App's webhook

**Why.** A webhook tells the server "look at this pull request now". Without it the server still works, by its 60-second sweep, only slower.

**Leo does.** In the reviewer App's settings: turns the webhook on, sets the URL to the deployed Worker's `/github/webhook`, sets the secret from 3.2, and subscribes to `pull_request`, `pull_request_review`, `check_run`, `check_suite`, `status`, `push` and `issues`.

**Check.** GitHub's "recent deliveries" for the App shows a delivery answered with a 2xx. A delivery with a wrong signature is refused: change one character of the secret in a test request and see a 401.
**Record** the webhook URL.

### 3.4 Register the runner

**Why.** The Mac's runner needs its own credential to ask the server for work.

**Leo does.** Runs the owner client's `runners add leo-mac` and stores the credential it prints, once, in a file readable only by the runner's macOS user.

**Check.** The runner, started by hand, asks for work and gets "none". `GET /factory` shows the runner as seen.
**Record** the runner's name.

### 3.5 Cloudflare Access for the owner's browser

**Why.** The status page and the owner's commands must answer only to Leo. In a browser that is Cloudflare Access (issues 08 and 19). The command-line client uses the owner's token from 3.2 instead.

**Leo does.** In Cloudflare's Zero Trust settings: adds an Access application for the deployed Worker's address, with a policy that allows only his own email. Confirm the current names of these screens before you read them out.

**Check.** The Worker's address in a private browser window asks for sign-in. After Leo signs in, the status page loads. A request with no Access token and no owner token gets a 401.
**Record** the Access application's name.

**Stage 3 is done** when issue 17's straight-path scenario merges a pull request on `factory-sandbox`.

---

## Stage 4: alerts

### 4.1 The alert channel (decision D7, ruled)

Leo ruled it on Dec 6, 2026: a GitHub issue, for now. Follow-ups F1 to F3 did the setup: the reviewer App can open issues, and a test alert reached Leo's phone. Nothing more to set up.

### 4.2 See real alerts arrive

**Why.** Both of V1's overnight stalls were recorded within minutes and seen ten hours later.

**Check**, once issue 18 is built. Park a test ticket: an `ALERT:` issue appears and Leo's phone shows it within a minute, a comment follows at 15 minutes, and it stops when he closes the issue. Stop the server's timer in staging: `ALERT: factory down` appears within 10 minutes.
**Record** that both arrived, with the times.

### 4.3 The cost ceiling (ruled)

Leo ruled it on Dec 6, 2026: $20 per merged pull request, against the estimate from token counts at list prices. He does not expect it to bind, because sessions run on a subscription. Nothing to do here. Before the cutover test starts, give Leo the estimate from issue 17's runs so he can change the number if he wants.

---

## The setup record

`research/setup-record.md`. Non-secret values only, written as each step is verified.
