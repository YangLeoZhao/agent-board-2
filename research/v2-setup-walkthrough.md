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
8. **Record as you go.** Fill the table at the end of this file with the non-secret results and open a pull request for it when a stage is complete.

The setup is in four stages. Each stage is needed only when the build reaches the issues it unblocks, so do not start a stage early.

| Stage | Unblocks | When |
|---|---|---|
| 1. GitHub sandbox | issue 10, the probes | now |
| 2. The Mac | issues 13, 14 and 15: the runner, its sandbox and its model login | when issue 13 starts |
| 3. Cloudflare | issue 17, the first end-to-end run | when issue 09 is green |
| 4. Alerts | issue 18 | when issue 17 is green |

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

**Why.** The server needs the two App keys and the webhook secret. They exist nowhere else: no runner and no sandbox ever holds them. The server holds no model credential: sessions use the token from step 2.4, which stays on the Mac.

**Leo does.** Sets each secret on the Worker himself with `wrangler secret put <NAME>`, pasting the value into wrangler's prompt, not into chat.

| Secret | From |
|---|---|
| `BUILDER_APP_KEY` | step 1.3 |
| `REVIEWER_APP_KEY` | step 1.3 |
| `GITHUB_WEBHOOK_SECRET` | a new random value Leo generates. He enters the same value in step 3.3 |
| `OWNER_TOKEN` | a new random value. It is the bearer token for Leo's command-line client |

**Check.** `wrangler secret list` shows every name. It never shows values.
**Record** the names that are set.

### 3.3 Turn on the reviewer App's webhook

**Why.** A webhook tells the server "look at this pull request now". Without it the server still works, by its 60-second sweep, only slower.

**Leo does.** In the reviewer App's settings: turns the webhook on, sets the URL to the deployed Worker's `/github/webhook`, sets the secret from 3.2, and subscribes to `pull_request`, `pull_request_review`, `check_run`, `check_suite`, `status` and `push`.

**Check.** GitHub's "recent deliveries" for the App shows a delivery answered with a 2xx. A delivery with a wrong signature is refused: change one character of the secret in a test request and see a 401.
**Record** the webhook URL.

### 3.4 Register the runner

**Why.** The Mac's runner needs its own credential to ask the server for work.

**Leo does.** Runs the owner client's `runners add leo-mac` and stores the credential it prints, once, in a file readable only by the `factory-runner` user.

**Check.** The runner, started by hand, asks for work and gets "none". `GET /factory` shows the runner as seen.
**Record** the runner's name.

**Stage 3 is done** when issue 17's straight-path scenario merges a pull request on `factory-sandbox`.

---

## Stage 4: alerts

### 4.1 Choose the alert channel (decision D7)

**Why.** Both of V1's overnight stalls were recorded within minutes and seen ten hours later. A fault has to reach Leo's phone through something that is not the factory.

**Ask Leo to choose** one push channel he already reads on his phone. The requirements: it accepts an HTTPS request with a secret, it delivers within a minute, and it is not hosted on Cloudflare. **Record** the channel's name.

### 4.2 Connect it

**Leo does.** Creates the channel's incoming URL or token and sets it as the Worker secret `ALERT_URL`.

**Check.** Park a test ticket. Leo's phone shows the alert within a minute, again at 15 minutes, and it stops when he acknowledges it. Stop the server's timer in staging. The separate health check alerts within 10 minutes.
**Record** that both alerts arrived, with the times.

### 4.3 The cost ceiling

**Why.** The switch from V1 is a measurement, and it has to be fixed before it starts (issue 20).

**Ask Leo** for the ceiling on cost per merged pull request during the cutover test. On a subscription that cost is an estimate: the tokens a ticket used, at list prices. Give him the estimate from issue 17's runs first. **Record** the number.

---

## The setup record

Non-secret values only. Fill it in as each step is verified.

| Step | Value | Verified by | Date |
|---|---|---|---|
| 1.1 Owner and plan | | | |
| 1.2 Sandbox repository, check name | | | |
| 1.3 Builder App: id, slug, installation id | | | |
| 1.3 Reviewer App: id, slug, installation id | | | |
| 1.4 Dismiss approvals on new commits | | | |
| 1.5 Settings applied, settings not offered | | | |
| 2.1 Mac, macOS, Lima version, VM start time | | | |
| 2.2 Keep-awake choice | | | |
| 2.3 Runner user | | | |
| 2.4 Model account label, token made, token expires, where to revoke | | | |
| 3.1 Cloudflare account and plan | | | |
| 3.2 Secrets set (names only) | | | |
| 3.3 Webhook URL | | | |
| 3.4 Runner name | | | |
| 4.1 Alert channel | | | |
| 4.2 Alert test times | | | |
| 4.3 Cost ceiling per merge | | | |
