#!/usr/bin/env bash
# The deploy, one step at a time (build issue 17, runbook steps 2 to 6 and 9). Run each
# from a clean checkout of agent-board-2 on your own machine, signed in with
# `npx wrangler@4.116.0 login`. Deploy, and install the runner (scripts/runner-service/),
# from the same commit. No step prints a secret: wrangler prompts for a value you type and
# does not echo it, and a value made here goes to a file of mode 600 under ~/.factory and
# from there to wrangler's standard input, never to the terminal.
#
#   scripts/deploy/deploy.sh check           the Secrets Store's names and App key signing against both tomls (free)
#   scripts/deploy/deploy.sh bucket          creates the R2 bucket for the export (R2: within the free tier)
#   scripts/deploy/deploy.sh webhook-secret  makes the webhook secret and stores it (free)
#   scripts/deploy/deploy.sh deploy          deploys the factory Worker
#   scripts/deploy/deploy.sh rollout         full paired rollout (preflight, halt, drain, deploy, runner, verify, resume unless main is red)
#   scripts/deploy/deploy.sh rollback [--point <file>] [--install-by-hand] [--database] [--without-undo] | rollback --undo [--install-by-hand]
#   scripts/deploy/deploy.sh drill [--delete]  proves the way back on agent-board-2-drill, a Worker of its own, then deletes it
#   scripts/deploy/deploy.sh worker-secrets  sets the owner's token hash (the command line's sign-in)
#   scripts/deploy/deploy.sh access-secrets  sets the three Access settings, once step 1 is done
#   scripts/deploy/deploy.sh deploy-health   deploys the health Worker, once the factory answers
#   scripts/deploy/deploy.sh smoke <url>     the first smoke test, against the deployed Worker
#
# Paired rollout: run `scripts/deploy/deploy.sh rollout [--commit <sha>] [--by <name>] [--install-by-hand] [--without-recovery-point]`.
# It checks preconditions before changing anything, halts, waits for leased jobs, saves a recovery point
# (scripts/deploy/point.ts: or stops, unless --without-recovery-point), deploys the Worker,
# installs or waits for every enabled runner, verifies commit/runners/faults/migrations, and resumes unless main is red
# (scripts/factory resume unless-red): on a red main the factory stays halted, and resumes by itself once main is green.
# A key that may neither review nor build (runner-add --can propose or check) runs no commit: it is not waited for.
# Step 7 also reinstalls the Devin adapter (install.sh --devin) and every runner installed by name
# (install.sh --name N) where its service is installed.
#
# Cost: Workers, Durable Objects and the cron on the account's plan; the health Worker
# runs 288 times a day. Nothing here uses Actions minutes. If a step fails, paste back
# its last lines: they hold names and statuses only.
set -euo pipefail
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
cd "$(dirname "$0")/../.."
export WRANGLER_SEND_METRICS=false
wrangler() { npx --yes wrangler@4.116.0 "$@"; }
die() { echo "deploy.sh: $*" >&2; exit 1; }
FACTORY_DIR=$HOME/.factory
# The tomls' Secrets Store bindings, as "store_id secret_name" lines.
store_names() { awk -F' = ' '/^store_id/ {gsub(/"/, "", $2); id=$2} /^secret_name/ {gsub(/"/, "", $2); print id " " $2}' wrangler.toml wrangler.health.toml | sort -u; }
store_id() { store_names | awk 'NR == 1 {print $1}'; }

case ${1:-} in
  check)
    # You should see your stores, then "found <name>" for builder-app-key and reviewer-app-key,
    # "usable <name>" once a preview Worker has signed with each key (without printing it),
    # and for factory-webhook-secret either "found" or "not yet: made at the webhook-secret step".
    wrangler whoami
    wrangler secrets-store store list --remote
    id=$(store_id)
    [[ $id != STORE_ID ]] || die "wrangler.toml still has store_id = \"STORE_ID\": paste back the ID of the store listed above (an ID, not a secret), or replace STORE_ID with it in wrangler.toml and wrangler.health.toml and commit"
    listing=$(wrangler secrets-store secret list "$id" --remote --per-page 100)
    echo "$listing"
    status=0
    while read -r sid name; do
      # The whole name, not a part of a longer one: reviewer-app-key is not reviewer-app-key-old.
      if grep -qE -- "(^|[^A-Za-z0-9_-])${name}([^A-Za-z0-9_-]|\$)" <<<"$listing"; then echo "deploy.sh: found $name"
      elif [[ $name == factory-webhook-secret ]]; then echo "deploy.sh: not yet $name: made at the webhook-secret step"
      else echo "deploy.sh: MISSING $name in store $sid"; status=1; fi
    done < <(store_names)
    [[ $status -eq 0 ]] || die "a name above is missing: paste back the listing (names only) so the tomls can match the store"
    # Verify each App key in the Secrets Store can actually sign an RS256 JWT without printing it.
    tmp_dir=$(mktemp -d)
    dev_pid=""
    stop_dev() {
      [[ -n $dev_pid ]] || return 0
      pkill -P "$dev_pid" 2>/dev/null || true
      kill "$dev_pid" 2>/dev/null || true
      wait "$dev_pid" 2>/dev/null || true
      dev_pid=""
    }
    trap 'stop_dev; rm -rf "$tmp_dir"' EXIT
    compat_date=$(awk -F' = ' '/^compatibility_date/ {print $2; exit}' wrangler.toml)
    compat_flags=$(awk -F' = ' '/^compatibility_flags/ {sub(/ *#.*/, "", $2); print $2; exit}' wrangler.toml)
    cfg="$tmp_dir/wrangler.key-check.toml"
    cat >"$cfg" <<EOF
name = "agent-board-2-key-check"
main = "$(pwd)/scripts/deploy/key-check.ts"
compatibility_date = $compat_date
compatibility_flags = $compat_flags

[[secrets_store_secrets]]
binding = "BUILDER_APP_KEY"
store_id = "$id"
secret_name = "builder-app-key"

[[secrets_store_secrets]]
binding = "REVIEWER_APP_KEY"
store_id = "$id"
secret_name = "reviewer-app-key"
EOF
    port=$(node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')
    npx --yes wrangler@4.116.0 dev --remote --config "$cfg" --ip 127.0.0.1 --port "$port" >"$tmp_dir/dev.log" 2>&1 &
    dev_pid=$!
    result=""
    for _ in $(seq 1 60); do
      if result=$(curl -fsS --max-time 5 "http://127.0.0.1:$port/" 2>/dev/null); then break; fi
      kill -0 "$dev_pid" 2>/dev/null || break
      sleep 0.5
    done
    stop_dev
    [[ -n $result ]] || die "key-check preview Worker did not answer (last log: $(tail -n 5 "$tmp_dir/dev.log" | tr '\n' ' '))"
    if ! node --input-type=module -e '
      const res = JSON.parse(process.argv[1]);
      let bad = 0;
      for (const name of ["builder-app-key", "reviewer-app-key"]) {
        const entry = res && typeof res === "object" ? res[name] : undefined;
        if (entry && entry.ok === true) console.log(`deploy.sh: usable ${name}`);
        else { console.log(`deploy.sh: UNUSABLE ${name}: ${entry?.problem ?? "missing from key-check response"}`); bad = 1; }
      }
      process.exit(bad);
    ' "$result"; then
      die "one or more App keys in the Secrets Store cannot sign: re-upload the PEM file with wrangler secrets-store secret update"
    fi
    ;;
  bucket)
    # You should see the bucket agent-board-2-exports listed at the end.
    bucket=$(awk -F' = ' '/^bucket_name/ {gsub(/"/, "", $2); print $2}' wrangler.toml)
    wrangler r2 bucket list | grep -qF "$bucket" || wrangler r2 bucket create "$bucket"
    wrangler r2 bucket list | grep -F "$bucket"
    ;;
  webhook-secret)
    # Makes a random secret in ~/.factory/webhook-secret and stores it: wrangler reads it from
    # standard input (not a terminal), so it is never typed, shown or copied. Keep the file:
    # the same value goes into the reviewer App's webhook settings (runbook step 6).
    mkdir -p "$FACTORY_DIR" && chmod 700 "$FACTORY_DIR"
    [[ -f $FACTORY_DIR/webhook-secret ]] || (umask 077 && openssl rand -hex 32 >"$FACTORY_DIR/webhook-secret")
    wrangler secrets-store secret create "$(store_id)" --name factory-webhook-secret --scopes workers --remote <"$FACTORY_DIR/webhook-secret"
    ;;
  deploy)
    # You should see "Deployed agent-board-2" with its https://agent-board-2.<subdomain>.workers.dev
    # address: the runbook calls it the Worker's URL. Until worker-secrets has run, every
    # request answers 500 with {"error":"binding OWNER_TOKEN_HASH: missing"}: that is expected.
    [[ $(store_id) != STORE_ID ]] || die "run check first: the store's ID is not in wrangler.toml"
    wait_s=${DEPLOY_WAIT_S:-600}
    poll_s=${DEPLOY_POLL_S:-5}
    [[ $wait_s =~ ^([0-9]+([.][0-9]+)?|[.][0-9]+)$ ]] || die "DEPLOY_WAIT_S must be a non-negative number (got '$wait_s')"
    [[ $poll_s =~ ^([0-9]+([.][0-9]+)?|[.][0-9]+)$ ]] || die "DEPLOY_POLL_S must be a non-negative number (got '$poll_s')"
    call_s=${DEPLOY_CALL_S:-15} # one read of the commit: a hung one must not use up the wait
    [[ $call_s =~ ^([0-9]+([.][0-9]+)?|[.][0-9]+)$ ]] || die "DEPLOY_CALL_S must be a non-negative number (got '$call_s')"
    changes=$(git status --porcelain) || die "git could not read this checkout"
    [[ -z $changes ]] || die "the checkout has changes: deploy a commit"
    commit=$(git rev-parse HEAD) || die "git could not read HEAD"
    token_file=${FACTORY_TOKEN_FILE:-$FACTORY_DIR/owner-token}
    url=${2:-${FACTORY_URL:-}}
    # A checkout older than the database's schema would not start. Unreadable is no refusal:
    # a first deploy, or a factory down for this very reason, which only a deploy repairs.
    if [[ -n $url && -f $token_file ]]; then
      FACTORY_URL=$url FACTORY_TOKEN_FILE=$token_file node --experimental-strip-types --no-warnings --input-type=module -e '
        import { readFileSync } from "node:fs";
        import { LATEST_MIGRATION } from "./server/migrations.ts";
        const url = process.env.FACTORY_URL.replace(/\/$/, "");
        const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
        const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
        let db = null;
        try {
          const res = await fetch(`${url}/factory/sql`, { method: "POST", headers: { ...headers, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ sql: "SELECT MAX(version) AS v FROM schema_migrations", params: [] }), signal: AbortSignal.timeout(15_000) });
          if (res.status === 200) {
            const v = (await res.json())?.rows?.[0]?.v;
            if (typeof v === "number" && Number.isFinite(v)) db = v;
          }
        } catch {}
        if (db === null) {
          console.log("deploy.sh: could not read the database\x27s schema version; deploying anyway");
        } else if (db > LATEST_MIGRATION) {
          console.error(`deploy.sh: database schema version is ${db}, newer than this checkout\x27s LATEST_MIGRATION (${LATEST_MIGRATION}); nothing was deployed: check out a current commit`);
          process.exit(1);
        }
      ' || exit 1
    else
      if [[ -f $token_file ]]; then
        echo "deploy.sh: schema version not checked: no factory URL" >&2
      elif [[ -n $url ]]; then
        echo "deploy.sh: schema version not checked: no token file" >&2
      else
        echo "deploy.sh: schema version not checked: no factory URL or no token file" >&2
      fi
    fi
    out=$(mktemp)
    trap 'rm -f "$out"' EXIT
    wrangler deploy --var "BUILD_COMMIT:$commit" | tee "$out" || die "wrangler deploy failed"
    echo "deploy.sh: deployed commit $commit"
    url=${2:-${FACTORY_URL:-$(grep -Eo 'https?://[^[:space:]]+' "$out" | tail -1 || true)}}
    rm -f "$out"
    if [[ -z $url || ! -f $token_file ]]; then
      echo "deploy.sh: skipping commit wait (no URL or no owner token at $token_file yet)"
      exit 0
    fi
    echo "deploy.sh: waiting up to ${wait_s}s for the object to run commit $commit"
    FACTORY_URL=$url FACTORY_TOKEN_FILE=$token_file DEPLOY_COMMIT=$commit DEPLOY_WAIT_S=$wait_s DEPLOY_POLL_S=$poll_s DEPLOY_CALL_S=$call_s node -e '
      const { readFileSync } = require("node:fs");
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const want = process.env.DEPLOY_COMMIT;
      const waitMs = Math.max(0, Number(process.env.DEPLOY_WAIT_S) * 1000);
      const pollMs = Math.max(10, Number(process.env.DEPLOY_POLL_S) * 1000);
      const callMs = Math.max(10, Number(process.env.DEPLOY_CALL_S) * 1000);
      const deadline = Date.now() + waitMs;
      let last = "unknown";
      (async () => {
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) {
            console.error(`deploy.sh: the object still runs ${last}; wait and read again, do not deploy twice`);
            process.exit(75);
          }
          try {
            const res = await fetch(`${url}/factory`, {
              headers: { authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(Math.ceil(Math.min(left, callMs))),
            });
            if (res.status === 200) {
              const body = await res.json();
              const got = typeof body?.commit === "string" && body.commit !== "" ? body.commit : "unknown";
              if (got === want) {
                console.log(`deploy.sh: object now runs commit ${got}`);
                process.exit(0);
              }
              last = got;
            } else {
              last = `HTTP ${res.status}`;
            }
          } catch {
            if (last === "unknown") last = "unreachable";
          }
          if (Date.now() >= deadline) {
            console.error(`deploy.sh: the object still runs ${last}; wait and read again, do not deploy twice`);
            process.exit(75);
          }
          await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
        }
      })();
    '
    ;;
  rollout)
    shift
    opt_commit=""
    opt_by=""
    install_by_hand=0
    without_point=0
    while [[ $# -gt 0 ]]; do
      case $1 in
        --commit) [[ $# -ge 2 ]] || die "rollout: --commit requires a commit"; opt_commit=$2; shift 2 ;;
        --by) [[ $# -ge 2 && -n $2 ]] || die "rollout: --by requires a name"; opt_by=$2; shift 2 ;;
        --install-by-hand) install_by_hand=1; shift ;;
        --without-recovery-point) without_point=1; shift ;;
        *) die "usage: deploy.sh rollout [--commit <sha>] [--by <name>] [--install-by-hand] [--without-recovery-point]" ;;
      esac
    done
    [[ -n ${FACTORY_URL:-} ]] || die "rollout: FACTORY_URL is not set; set FACTORY_URL and FACTORY_TOKEN_FILE before running rollout"
    [[ -n ${FACTORY_TOKEN_FILE:-} ]] || die "rollout: FACTORY_TOKEN_FILE is not set; set FACTORY_URL and FACTORY_TOKEN_FILE before running rollout"
    [[ -f $FACTORY_TOKEN_FILE && -r $FACTORY_TOKEN_FILE ]] || die "rollout: FACTORY_TOKEN_FILE ($FACTORY_TOKEN_FILE) is missing or unreadable"
    [[ -n $(tr -d '[:space:]' <"$FACTORY_TOKEN_FILE") ]] || die "rollout: FACTORY_TOKEN_FILE ($FACTORY_TOKEN_FILE) is empty"
    [[ $(store_id) != STORE_ID ]] || die "rollout: run check first: the store's ID is not in wrangler.toml"
    poll_s=${ROLLOUT_POLL_S:-5}
    runner_wait_s=${ROLLOUT_RUNNER_WAIT_S:-600}
    runner_fresh_ms=${ROLLOUT_RUNNER_FRESH_MS:-120000}
    tick_fresh_ms=${ROLLOUT_TICK_FRESH_MS:-120000}
    call_timeout_s=${ROLLOUT_CALL_TIMEOUT_S:-30}
    sudo_every_s=${ROLLOUT_SUDO_EVERY_S:-30}
    devin_plist=${ROLLOUT_DEVIN_PLIST:-/Library/LaunchDaemons/com.agentboard2.devin.plist}
    launchd_dir=${ROLLOUT_LAUNCHD_DIR:-/Library/LaunchDaemons}
    # JavaScript, for the node steps below: an enabled runner that takes jobs (takesJobs in core/step.ts).
    # A server from before capabilities names none: each of its runners takes jobs.
    takes_jobs='(r) => Boolean(r.enabled) && (r.can ?? ["review"]).some((c) => c === "review" || c.startsWith("build:"))'
    # JavaScript, for the node steps below: an answer without its lists is a failed read, not "none".
    answers='
  const listOf = (a, k) => { if (!Array.isArray(a?.[k])) throw new Error(`the answer has no list of ${k}`); return a[k]; };
  const factoryOf = (a) => { if (typeof a?.factory?.halted !== "boolean") throw new Error("the answer does not say whether the factory is halted"); if (listOf(a, "runners").some((r) => typeof r?.enabled !== "boolean")) throw new Error("the answer does not say whether each runner is enabled"); return a; };'
    # JavaScript, for the node steps below: a read that fails is tried again, up to 5 in a row, pausing pollMs
    # but never past the deadline. Only reads go through it, never a verdict on what they read.
    retry='
  const retrying = async (step, what, read, pollMs, deadline = Infinity) => {
    for (let failed = 1; ; failed++) {
      try { return await read(); } catch (e) {
        if (failed >= 5 || Date.now() >= deadline) throw new Error(`failed to ${what} (${e.message})`);
        console.error(`deploy.sh: rollout step ${step}/9: failed to ${what} (${e.message}), ${failed} in a row; retrying`);
        await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
      }
    }
  };'
    for pair in "ROLLOUT_CALL_TIMEOUT_S:$call_timeout_s" "ROLLOUT_POLL_S:$poll_s" "ROLLOUT_RUNNER_WAIT_S:$runner_wait_s" "ROLLOUT_RUNNER_FRESH_MS:$runner_fresh_ms" "ROLLOUT_TICK_FRESH_MS:$tick_fresh_ms"; do
      k=${pair%%:*}; v=${pair#*:}
      [[ $v =~ ^([0-9]+([.][0-9]+)?|[.][0-9]+)$ ]] || die "rollout: $k must be a non-negative number (got '$v')"
    done
    # sudo forgets the password after 5 minutes by default: a refresh must come well before.
    [[ $sudo_every_s =~ ^[1-9][0-9]{0,2}$ && $sudo_every_s -le 240 ]] || die "rollout: ROLLOUT_SUDO_EVERY_S must be whole seconds, 1 to 240 (got '$sudo_every_s')"
    if [[ -n ${ROLLOUT_DRAIN_WAIT_S:-} ]]; then
      [[ $ROLLOUT_DRAIN_WAIT_S =~ ^([0-9]+([.][0-9]+)?|[.][0-9]+)$ ]] || die "rollout: ROLLOUT_DRAIN_WAIT_S must be a non-negative number (got '$ROLLOUT_DRAIN_WAIT_S')"
    fi
    changes=$(git status --porcelain) || die "rollout: git could not read this checkout"
    [[ -z $changes ]] || die "rollout: checkout has uncommitted changes; commit or stash them before deploying"
    git fetch -q origin main || die "rollout: git fetch origin main failed; check network/remote and retry"
    head=$(git rev-parse HEAD) || die "rollout: git could not read HEAD"
    origin_main=$(git rev-parse origin/main) || die "rollout: git could not read origin/main"
    if [[ -n $opt_commit ]]; then
      want=$(git rev-parse --verify -q "${opt_commit}^{commit}") || die "rollout: --commit '$opt_commit' is not a known commit"
      [[ $head == "$want" ]] || die "rollout: HEAD ($head) does not match --commit ($want); checkout $want first"
      git merge-base --is-ancestor "$head" origin/main || die "rollout: commit $head is not an ancestor of origin/main ($origin_main)"
    else
      [[ $head == "$origin_main" ]] || die "rollout: HEAD ($head) does not equal origin/main ($origin_main); pull origin/main or pass --commit <sha>"
    fi
    by=${opt_by:-$(id -un)}
    rollout_note="rollout ${head:0:7} by ${by}"
    # The command to run again: the same options, or continuation would not match this halt note.
    rerun="scripts/deploy/deploy.sh rollout"
    [[ -z $opt_commit ]] || rerun+=" --commit $(printf %q "$opt_commit")"
    rerun+=" --by $(printf %q "$by")"
    [[ $install_by_hand -eq 0 ]] || rerun+=" --install-by-hand"
    [[ $without_point -eq 0 ]] || rerun+=" --without-recovery-point"
    local_meta=$(node --experimental-strip-types --no-warnings --input-type=module -e '
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      import { LATEST_MIGRATION } from "./server/migrations.ts";
      const raw = readFileSync("factory.deploy.json");
      const hash = createHash("sha256").update(raw).digest("hex");
      const cfg = JSON.parse(raw.toString("utf8"));
      const wall = Number(cfg?.limits?.build?.wall_s ?? 2700);
      process.stdout.write(`${hash}\t${wall}\t${LATEST_MIGRATION}`);
    ') || die "rollout: failed to read factory.deploy.json or server/migrations.ts"
    IFS=$'\t' read -r local_config_hash build_wall_s latest_migration <<<"$local_meta"
    drain_wait_s=${ROLLOUT_DRAIN_WAIT_S:-$((build_wall_s + 300))}
    rollout_start=$(date +%s)

    # Steps 2 & 3 (preflight): verify factory answers, halt state, schema compatibility, and drain rule before changing anything.
    preflight=$(FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE \
      LOCAL_CONFIG_HASH=$local_config_hash LATEST_MIGRATION=$latest_migration ROLLOUT_NOTE=$rollout_note \
      WANT_COMMIT=$head RUNNER_FRESH_MS=$runner_fresh_ms node -e '
      const { readFileSync } = require("node:fs");
      '"$answers"'
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const localHash = process.env.LOCAL_CONFIG_HASH;
      const wantMig = Number(process.env.LATEST_MIGRATION);
      const note = process.env.ROLLOUT_NOTE;
      const want = process.env.WANT_COMMIT;
      const freshMs = Number(process.env.RUNNER_FRESH_MS);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const fail = (msg) => { console.error(`deploy.sh: rollout refused (nothing changed): ${msg}`); process.exit(1); };
      async function getJson(path) {
        let res;
        try { res = await fetch(`${url}${path}`, { headers: { authorization: headers.authorization }, signal: AbortSignal.timeout(15_000) }); }
        catch { fail(`factory at ${url} did not answer ${path}`); }
        if (res.status !== 200) fail(`GET ${path} answered HTTP ${res.status}`);
        try { return factoryOf(await res.json()); } catch (e) { fail(`GET ${path}: ${e.message}`); }
      }
      async function sql(query, params = []) {
        let res;
        try { res = await fetch(`${url}/factory/sql`, { method: "POST", headers: { ...headers, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ sql: query, params }), signal: AbortSignal.timeout(15_000) }); }
        catch { fail(`factory at ${url} did not answer POST /factory/sql`); }
        if (res.status !== 200) fail(`POST /factory/sql answered HTTP ${res.status}`);
        try { return listOf(await res.json(), "rows"); } catch (e) { fail(`POST /factory/sql: ${e.message}`); }
      }
      (async () => {
        const body = await getJson("/factory");
        const f = body.factory;
        if (!f || typeof f !== "object") fail("GET /factory missing factory object");
        let haltedByUs = 0;
        if (f.halted) {
          if (f.halt_reason === "baseline") fail("factory is already halted because main is red; run rollout once main is green: the factory then resumes by itself");
          if (f.halt_reason !== "owner" || f.halt_seq == null) {
            fail(`factory is already halted (reason: ${f.halt_reason ?? "unknown"}); resolve it before running rollout`);
          }
          const ev = await sql("SELECT payload FROM events WHERE seq = ?", [f.halt_seq]);
          let haltNote = null;
          try { haltNote = ev[0] ? JSON.parse(ev[0].payload).note ?? null : null; } catch {}
          if (haltNote !== note) {
            if (typeof haltNote === "string" && haltNote.startsWith("rollout ")) {
              fail(`factory is already halted by an earlier rollout (note: ${JSON.stringify(haltNote)}); check its status and run \`scripts/factory resume unless-red\` before starting a new rollout`);
            }
            fail(`factory is already halted by someone else (note: ${JSON.stringify(haltNote)}); will not take over or resume another halt`);
          }
          haltedByUs = 1;
        }
        const mrows = await sql("SELECT MAX(version) AS v FROM schema_migrations");
        const dbMig = mrows[0]?.v;
        if (typeof dbMig !== "number") fail(`database schema version is ${JSON.stringify(dbMig)}, not a number`);
        if (dbMig > wantMig) {
          fail(`database schema version is ${dbMig}, newer than this checkout\x27s LATEST_MIGRATION (${wantMig}); deploying an older Worker would fail on startup`);
        }
        const serverHash = f.config_hash;
        if (serverHash !== localHash) {
          const jobs = await sql("SELECT id, ticket_id, kind, state FROM jobs WHERE state IN (\x27queued\x27, \x27leased\x27) ORDER BY id");
          const tickets = await sql("SELECT id, phase, title FROM tickets WHERE archived = 0 AND phase IN (\x27build\x27, \x27ci\x27, \x27review\x27, \x27queued\x27, \x27merge\x27, \x27merging\x27) ORDER BY id");
          if (jobs.length > 0 || tickets.length > 0) {
            const lines = [`config_hash changed (server ${serverHash}, local ${localHash}): cannot deploy while jobs or active tickets exist.`];
            if (tickets.length > 0) {
              lines.push("Active tickets:");
              for (const t of tickets) lines.push(`  - T${t.id} (${t.phase}): ${t.title ?? ""}`);
            }
            if (jobs.length > 0) {
              lines.push("Queued or leased jobs:");
              for (const j of jobs) lines.push(`  - J${j.id} (T${j.ticket_id}, ${j.kind}, ${j.state})`);
            }
            lines.push("Two ways out: wait for them to finish, or stop them (`scripts/factory stop <id>`).");
            if (haltedByUs === 1) {
              console.error(`deploy.sh: rollout refused (the factory remains halted; undo with \`scripts/factory resume unless-red\`): ${lines.join("\n")}`);
              process.exit(1);
            }
            fail(lines.join("\n"));
          }
        }
        const commit = typeof body.commit === "string" ? body.commit : "";
        // Not halted, Worker and every enabled runner already on this commit: an earlier run got as
        // far as its resume (perhaps one that timed out). Verify only: no halt, no resume.
        const enabled = body.runners.filter('"$takes_jobs"');
        const resumed = !f.halted && commit === want && enabled.every((r) => r.version === want && typeof r.last_seen_at === "number" && Date.now() - r.last_seen_at <= freshMs);
        process.stdout.write(`${haltedByUs}\t${resumed ? 1 : 0}\t${enabled.some((r) => r.version !== want) ? 1 : 0}\t${commit}`);
      })();
    ') || exit 1
    IFS=$'\t' read -r halted_by_us resumed behind server_commit <<<"$preflight"

    # halt and resume, bounded: a request that hangs stops the rollout instead of hanging it. The call, and its failure.
    factory_send() {
      env -u FACTORY_KEY FACTORY_URL="$FACTORY_URL" FACTORY_TOKEN_FILE="$FACTORY_TOKEN_FILE" \
        FACTORY_TIMEOUT_MS="$(awk -v s="$call_timeout_s" 'BEGIN { printf "%d", (s * 1000 < 1 ? 1 : s * 1000) }')" node scripts/factory "$@"
    }
    factory_failed() {
      die "rollout stopped at step ${1}/9: scripts/factory $2 failed or did not answer within ${call_timeout_s}s; the factory's halt state is unknown: read it with \`scripts/factory get factory\` (halted, halt_seq). Running \`${rerun}\` reads it first: halted by this rollout, it continues; already resumed, it verifies and finishes"
    }
    factory_call() {
      local step=$1; shift
      factory_send "$@" || factory_failed "$step" "$1"
    }

    stop_halted() {
      local step=$1; shift
      echo "deploy.sh: rollout stopped at step ${step}/9: $*; the factory remains halted" >&2
      exit 1
    }

    # Step 7 needs sudo at a terminal: the password is asked here, before the halt, and kept fresh until step 7 is done.
    # Every way out stops the loop: the EXIT trap, to which the signals lead; a SIGKILL, its kill -0.
    # stop_sudo kills the loop before its children, so a stop never reads as a lost password.
    self_install=0
    [[ $install_by_hand -eq 1 || ! -t 0 || ! -t 1 ]] || self_install=1
    sudo_pid=""
    stop_sudo() {
      [[ -n $sudo_pid ]] || return 0
      kill "$sudo_pid" $(pgrep -P "$sudo_pid" || true) 2>/dev/null || true
      wait "$sudo_pid" 2>/dev/null || true
      sudo_pid=""
    }
    if [[ $self_install -eq 1 && $behind -eq 1 ]]; then
      echo "deploy.sh: rollout: step 7 restarts the runners with sudo; the password is asked now, before the factory is halted"
      sudo -v || die "rollout refused: sudo was not granted; this run changed nothing"
      if sudo -n -v 2>/dev/null; then
        trap stop_sudo EXIT
        trap 'exit 129' HUP
        trap 'exit 130' INT
        trap 'exit 143' TERM
        while sleep "$sudo_every_s" && kill -0 "$$" 2>/dev/null; do
          sudo -n -v </dev/null >/dev/null 2>&1 || { echo "deploy.sh: rollout: sudo no longer keeps the password: step 7 will ask"; break; }
        done &
        sudo_pid=$!
      else
        echo "deploy.sh: rollout: sudo keeps no password on this machine: it is asked again at step 7, with the factory halted, so stay until then"
      fi
    fi

    # Step 4: Halt with this rollout's note (skip if continuing our own halt).
    if [[ $resumed -eq 1 ]]; then
      echo "deploy.sh: rollout: not halted, and the Worker and every enabled runner already run ${head}: an earlier run resumed; verifying only (steps 4, 5 and 9 skipped)"
    elif [[ $halted_by_us -eq 1 ]]; then
      echo "deploy.sh: rollout step 4/9: already halted with '${rollout_note}', skipping"
    else
      echo "deploy.sh: rollout step 4/9: halting factory ('${rollout_note}')"
      factory_call 4 halt "$rollout_note"
    fi

    # Step 5: Wait until no job is leased.
    if [[ $resumed -eq 0 ]]; then
    echo "deploy.sh: rollout step 5/9: checking for leased jobs (timeout ${drain_wait_s}s)"
    FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE \
      DRAIN_WAIT_S=$drain_wait_s POLL_S=$poll_s node -e '
      const { readFileSync } = require("node:fs");
      '"$answers"'
      '"$retry"'
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const waitMs = Math.max(0, Number(process.env.DRAIN_WAIT_S) * 1000);
      const pollMs = Math.max(10, Number(process.env.POLL_S) * 1000);
      const deadline = Date.now() + waitMs;
      let lastDesc = "unknown";
      // A failed query is retried, up to 5 in a row, within the deadline: a query takes at most 1 s past it.
      (async () => {
        for (;;) {
          const rows = await retrying(5, "query leased jobs", async () => {
            const left = deadline - Date.now();
            const res = await fetch(`${url}/factory/sql`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
              body: JSON.stringify({ sql: "SELECT id, ticket_id, kind, runner_id FROM jobs WHERE state = \x27leased\x27 ORDER BY id", params: [] }),
              signal: AbortSignal.timeout(Math.max(1000, Math.min(15_000, left > 0 ? left : 1000))),
            });
            if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
            return listOf(await res.json(), "rows");
          }, pollMs, deadline);
          if (rows.length === 0) {
            console.log("deploy.sh: rollout step 5/9: no leased jobs");
            process.exit(0);
          }
          const desc = rows.map((j) => `J${j.id} (T${j.ticket_id}, ${j.kind})`).join(", ");
          if (desc !== lastDesc) {
            console.log(`deploy.sh: rollout step 5/9: waiting for leased job(s): ${desc}`);
            lastDesc = desc;
          }
          if (Date.now() >= deadline) {
            console.error(`deploy.sh: rollout stopped at step 5/9: timed out waiting for leased job(s): ${desc}; the factory remains halted`);
            process.exit(1);
          }
          await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
        }
      })().catch((e) => {
        console.error(`deploy.sh: rollout stopped at step 5/9: ${e.message}; the factory remains halted`);
        process.exit(1);
      });
    ' || exit 1

    # Post-halt check before deploying: confirm this rollout owns the halt, re-read the live
    # server commit, and on a config change repeat the drain rule so work that arrived between
    # preflight and halt is never stranded.
    server_commit=$(FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE \
      LOCAL_CONFIG_HASH=$local_config_hash ROLLOUT_NOTE=$rollout_note POLL_S=$poll_s node -e '
      const { readFileSync } = require("node:fs");
      '"$answers"'
      '"$retry"'
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const localHash = process.env.LOCAL_CONFIG_HASH;
      const note = process.env.ROLLOUT_NOTE;
      const pollMs = Math.max(10, Number(process.env.POLL_S) * 1000);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const sql = (query, params = []) => retrying(5, "query POST /factory/sql", async () => {
        const res = await fetch(`${url}/factory/sql`, { method: "POST", headers: { ...headers, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ sql: query, params }), signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        return listOf(await res.json(), "rows");
      }, pollMs);
      let halted = true;
      const readFactory = () => retrying(5, "read GET /factory", async () => {
        const res = await fetch(`${url}/factory`, { headers: { authorization: headers.authorization }, signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        return factoryOf(await res.json());
      }, pollMs);
      const checkHalt = (f) => {
        halted = f.halted;
        if (!f?.halted || f.halt_reason !== "owner" || f.halt_seq == null) {
          throw new Error(`factory is not halted by this rollout (halted=${f?.halted}, reason=${f?.halt_reason ?? "none"})`);
        }
      };
      (async () => {
        const body = await readFactory();
        const f = body.factory;
        checkHalt(f);
        const ev = await sql("SELECT payload FROM events WHERE seq = ?", [f.halt_seq]);
        let haltNote = null;
        try { haltNote = ev[0] ? JSON.parse(ev[0].payload).note ?? null : null; } catch {}
        if (haltNote !== note) {
          throw new Error(`halt is owned by someone else (note: ${JSON.stringify(haltNote)}, expected ${JSON.stringify(note)})`);
        }
        if (f.config_hash !== localHash) {
          const jobs = await sql("SELECT id, ticket_id, kind, state FROM jobs WHERE state IN (\x27queued\x27, \x27leased\x27) ORDER BY id");
          const tickets = await sql("SELECT id, phase, title FROM tickets WHERE archived = 0 AND phase IN (\x27build\x27, \x27ci\x27, \x27review\x27, \x27queued\x27, \x27merge\x27, \x27merging\x27) ORDER BY id");
          if (jobs.length > 0 || tickets.length > 0) {
            const parts = [];
            for (const t of tickets) parts.push(`T${t.id}(${t.phase})`);
            for (const j of jobs) parts.push(`J${j.id}(T${j.ticket_id},${j.kind},${j.state})`);
            throw new Error(`config_hash changed and work appeared after preflight (${parts.join(", ")})`);
          }
        }
        const last = (await readFactory()).factory;
        checkHalt(last);
        if (last.halt_seq !== f.halt_seq) throw new Error("the halt was replaced by another");
        process.stdout.write(typeof body.commit === "string" ? body.commit : "");
      })().catch((e) => {
        console.error(`deploy.sh: rollout stopped at step 5/9: ${e.message}; the factory ${halted ? "remains" : "is not"} halted`);
        process.exit(1);
      });
    ') || exit 1
    fi

    # Step 6: Deploy the Worker (skip if server already reports HEAD). Before it, while the factory is halted, no job
    # runs and the older Worker answers, the moment to go back to is saved; once deployed, that moment has passed.
    if [[ $server_commit == "$head" ]]; then
      echo "deploy.sh: rollout step 6/9: Worker already runs commit ${head}, skipping deploy"
    else
      if [[ $without_point -eq 1 ]]; then
        echo "deploy.sh: rollout step 6/9: no recovery point saved (--without-recovery-point): this rollout cannot be undone with rollback"
      else
        FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE node --experimental-strip-types --no-warnings scripts/deploy/point.ts save "$head" ||
          stop_halted 6 "the recovery point could not be saved, and nothing was deployed. Run \`${rerun}\` again, or, to deploy without a point to go back to, \`${rerun} --without-recovery-point\`"
      fi
      echo "deploy.sh: rollout step 6/9: deploying Worker commit ${head}"
      deploy_status=0
      FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE "$SELF" deploy "$FACTORY_URL" || deploy_status=$?
      if [[ $deploy_status -eq 75 ]]; then
        stop_halted 6 "the Worker is deployed, but the factory does not run commit ${head} yet. Wait until \`scripts/factory get factory\` shows commit ${head}, then run \`${rerun}\` again"
      elif [[ $deploy_status -ne 0 ]]; then
        stop_halted 6 "the Worker deploy failed"
      fi
    fi

    # Step 7: Runners. Install if interactive and not --install-by-hand, else print command and wait.
    runner_state=$(FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE WANT_COMMIT=$head POLL_S=$poll_s node -e '
      const { readFileSync } = require("node:fs");
      '"$answers"'
      '"$retry"'
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const want = process.env.WANT_COMMIT;
      const pollMs = Math.max(10, Number(process.env.POLL_S) * 1000);
      (async () => {
        const body = await retrying(7, "read runner versions from GET /factory", async () => {
          const res = await fetch(`${url}/factory`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
          if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
          return factoryOf(await res.json());
        }, pollMs);
        const enabled = body.runners.filter('"$takes_jobs"');
        const behind = enabled.filter((r) => r.version !== want);
        process.stdout.write(behind.length === 0 ? "ok" : behind.map((r) => `${r.name}(${r.version ?? "none"})`).join(", "));
      })().catch(() => process.exit(2));
    ') || stop_halted 7 "failed to read runner versions from GET /factory"

    if [[ $runner_state == ok ]]; then
      echo "deploy.sh: rollout step 7/9: all enabled runners already report ${head}, skipping install"
    else
      if [[ $self_install -eq 1 ]]; then
        echo "deploy.sh: rollout step 7/9: running sudo scripts/runner-service/install.sh (behind: ${runner_state})"
        sudo scripts/runner-service/install.sh || stop_halted 7 "sudo scripts/runner-service/install.sh failed"
        # Another service on this Mac, reinstalled because its plist exists: <plist> <what> <it> <install.sh's arguments>.
        reinstall() {
          local plist=$1 what=$2 it=$3; shift 3
          echo "deploy.sh: rollout step 7/9: running sudo scripts/runner-service/install.sh $* (${what}'s service is installed)"
          sudo scripts/runner-service/install.sh "$@" || stop_halted 7 "sudo scripts/runner-service/install.sh $* failed (it ran because ${plist} exists).
To recover, first choice: fix ${what}, then run \`${rerun}\` again.
Last resort: uninstall ${it} (sudo scripts/runner-service/uninstall.sh $*), disable its runner (scripts/factory runner-disable <id>; \`scripts/factory get factory\` lists the runners with their ids), then run \`${rerun}\` again.
Disabling cannot be undone: to bring ${it} back, register it under a new name with a new credential (scripts/factory runner-add)"
        }
        [[ ! -e $devin_plist ]] || reinstall "$devin_plist" "the Devin adapter" "the adapter" --devin
        for plist in "$launchd_dir"/com.agentboard2.runner-*.plist; do
          name=${plist#"$launchd_dir"/com.agentboard2.runner-}; name=${name%.plist}
          if [[ -f $plist && $name =~ ^[a-z][a-z0-9-]{0,31}$ ]]; then reinstall "$plist" "the runner $name" "the runner $name" --name "$name"; fi
        done
        stop_sudo
      else
        echo "deploy.sh: rollout step 7/9: runners behind (${runner_state}); run this command on each runner host:"
        echo "  sudo scripts/runner-service/install.sh"
        echo "deploy.sh: rollout step 7/9: and then, only on a host where the Devin adapter is installed (${devin_plist} exists):"
        echo "  sudo scripts/runner-service/install.sh --devin"
        echo "deploy.sh: rollout step 7/9: and, for each runner installed by name N on a host (${launchd_dir}/com.agentboard2.runner-N.plist exists):"
        echo "  sudo scripts/runner-service/install.sh --name N"
        echo "deploy.sh: rollout step 7/9: waiting up to ${runner_wait_s}s for every enabled runner to report ${head}..."
      fi
      FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE \
        WANT_COMMIT=$head RUNNER_WAIT_S=$runner_wait_s POLL_S=$poll_s node -e '
        const { readFileSync } = require("node:fs");
        '"$answers"'
        const url = process.env.FACTORY_URL.replace(/\/$/, "");
        const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
        const want = process.env.WANT_COMMIT;
        const waitMs = Math.max(0, Number(process.env.RUNNER_WAIT_S) * 1000);
        const pollMs = Math.max(10, Number(process.env.POLL_S) * 1000);
        const deadline = Date.now() + waitMs;
        let lastBehind = "unknown";
        (async () => {
          for (;;) {
            const left = deadline - Date.now();
            try {
              const res = await fetch(`${url}/factory`, {
                headers: { authorization: `Bearer ${token}` },
                signal: AbortSignal.timeout(Math.max(1000, Math.min(15_000, left > 0 ? left : 1000))),
              });
              if (res.status === 200) {
                const body = factoryOf(await res.json());
                const enabled = body.runners.filter('"$takes_jobs"');
                const behind = enabled.filter((r) => r.version !== want);
                if (behind.length === 0) {
                  console.log(`deploy.sh: rollout step 7/9: all enabled runners report ${want}`);
                  process.exit(0);
                }
                lastBehind = behind.map((r) => `${r.name}(${r.version ?? "none"})`).join(", ");
              } else {
                lastBehind = `HTTP ${res.status}`;
              }
            } catch (e) {
              lastBehind = e.message;
            }
            if (Date.now() >= deadline) {
              console.error(`deploy.sh: rollout stopped at step 7/9: timed out waiting for runners (${lastBehind}) to report ${want}; the factory remains halted`);
              process.exit(1);
            }
            await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
          }
        })();
      ' || exit 1
    fi

    # Step 8: Verify commit, runners, faults, migrations, and that our halt still stands.
    echo "deploy.sh: rollout step 8/9: verifying server, runners, faults, migrations, and halt"
    verify_out=$(FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE \
      WANT_COMMIT=$head LOCAL_CONFIG_HASH=$local_config_hash LATEST_MIGRATION=$latest_migration ROLLOUT_NOTE=$rollout_note \
      RUNNER_FRESH_MS=$runner_fresh_ms RERUN=$rerun RESUMED=$resumed node -e '
      const { readFileSync } = require("node:fs");
      '"$answers"'
      const resumed = process.env.RESUMED === "1";
      let halted = !resumed;
      const state = () => halted ? "the factory remains halted" : `the factory is not halted${resumed ? " (an earlier run resumed it)" : ""}`;
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const want = process.env.WANT_COMMIT;
      const localHash = process.env.LOCAL_CONFIG_HASH;
      const wantMig = Number(process.env.LATEST_MIGRATION);
      const note = process.env.ROLLOUT_NOTE;
      const freshMs = Number(process.env.RUNNER_FRESH_MS);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      async function getJson(path) {
        const res = await fetch(`${url}${path}`, { headers: { authorization: headers.authorization }, signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) throw new Error(`GET ${path} answered HTTP ${res.status}`);
        return res.json();
      }
      async function sql(query, params = []) {
        const res = await fetch(`${url}/factory/sql`, { method: "POST", headers: { ...headers, "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ sql: query, params }), signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) throw new Error(`POST /factory/sql answered HTTP ${res.status}`);
        return listOf(await res.json(), "rows");
      }
      (async () => {
        const problems = [];
        const fac = factoryOf(await getJson("/factory"));
        const f = fac.factory;
        halted = f.halted;
        if (fac.commit !== want) problems.push(`server commit is ${fac.commit ?? "unknown"}, expected ${want}`);
        const now = Date.now();
        const enabled = fac.runners.filter('"$takes_jobs"');
        for (const r of enabled) {
          if (r.version !== want) problems.push(`runner ${r.name} reports version ${r.version ?? "none"}, expected ${want}`);
          if (typeof r.last_seen_at !== "number" || now - r.last_seen_at > freshMs) {
            problems.push(`runner ${r.name} last_seen_at is stale (${r.last_seen_at ?? "never"})`);
          }
        }
        const faults = listOf(await getJson("/faults?open=1"), "faults");
        const mismatches = faults.filter((x) => {
          if (x.class !== "config-mismatch" || x.resolved_seq != null) return false;
          const image = /^image:(R[0-9]+)$/.exec(x.subject);
          if (!image) return true;
          const runner = fac.runners.find((r) => `R${r.id}` === image[1]);
          const name = runner ? `${runner.name} (${image[1]})` : image[1];
          console.error(`deploy.sh: runner ${name} still takes work on an older Lima image; after the rollout, run runner/lima/build-image on its Mac as the runner user`);
          return false;
        });
        if (mismatches.length > 0) {
          problems.push(`open config-mismatch fault(s): ${mismatches.map((x) => `#${x.id}(${x.subject})`).join(", ")}`);
        }
        const stranded = await sql("SELECT j.id, j.ticket_id, t.spec_hash FROM jobs j LEFT JOIN tickets t ON t.id = j.ticket_id WHERE j.state = \x27queued\x27 AND json_extract(j.inputs, \x27$.config_hash\x27) != ? ORDER BY j.id", [localHash]);
        if (stranded.length > 0) {
          problems.push(`job(s) queued under the old config (no runner on this config will lease them): ${stranded.map((j) => `J${j.id}(T${j.ticket_id})`).join(", ")}`);
        }
        let dbMig = 0;
        try {
          const mrows = await sql("SELECT MAX(version) AS v FROM schema_migrations");
          dbMig = Number(mrows[0]?.v ?? 0);
        } catch (e) {
          problems.push(`could not read schema_migrations (${e.message})`);
        }
        if (dbMig !== wantMig) problems.push(`database migration is ${dbMig}, expected ${wantMig}`);
        if (resumed) {
          if (f?.halted) problems.push(`factory was halted again (reason=${f.halt_reason ?? "none"}); this run did not halt it and will not resume it`);
        } else if (!f?.halted || f.halt_reason !== "owner" || f.halt_seq == null) {
          problems.push(`factory is no longer halted by this rollout (halted=${f?.halted}, reason=${f?.halt_reason ?? "none"})`);
        } else {
          const ev = await sql("SELECT payload FROM events WHERE seq = ?", [f.halt_seq]);
          let haltNote = null;
          try { haltNote = ev[0] ? JSON.parse(ev[0].payload).note ?? null : null; } catch {}
          if (haltNote !== note) problems.push(`halt note changed to ${JSON.stringify(haltNote)}, expected ${JSON.stringify(note)}`);
        }
        if (problems.length > 0) {
          const out = [`deploy.sh: rollout stopped at step 8/9: verification failed:\n  - ${problems.join("\n  - ")}\n${state()}, on commit ${fac.commit ?? "unknown"}`];
          if (stranded.length > 0) {
            out.push("The way out, for each ticket of those jobs: stop it, approve it again (its job is then queued under the new config), then run rollout again:");
            for (const id of [...new Set(stranded.map((j) => j.ticket_id))]) {
              const spec = stranded.find((j) => j.ticket_id === id).spec_hash ?? "<spec_hash: scripts/factory get tickets/" + id + ">";
              out.push(`  scripts/factory stop ${id}`, `  scripts/factory approve ${id} ${spec}`);
            }
            out.push(`  ${process.env.RERUN}`);
          }
          console.error(out.join("\n"));
          process.exit(1);
        }
        const runnerSummary = enabled.length === 0 ? "none" : enabled.map((r) => `${r.name}@${String(r.version).slice(0, 7)}`).join(", ");
        process.stdout.write(`${dbMig}\t${runnerSummary}\t${resumed ? "" : f.halt_seq}`);
      })().catch((e) => {
        console.error(`deploy.sh: rollout stopped at step 8/9: ${e.message}; ${state()}`);
        process.exit(1);
      });
    ') || exit 1
    IFS=$'\t' read -r db_migration runner_summary halt_seq <<<"$verify_out"

    # Step 9: Resume unless main is red, only the halt step 8 found to be this rollout's, in one step on the server; confirm
    # unhalted, or halted because main is red, or by a Halt the owner set meanwhile, + fresh tick, print summary.
    echo "deploy.sh: rollout step 9/9: resuming factory"
    held=0
    if [[ $resumed -eq 1 ]]; then
      echo "deploy.sh: rollout step 9/9: already resumed by an earlier run, skipping"
    else
      # The answer is held back, exactly as printed: refused because a Halt was set since, it is not printed if the
      # check below finds the owner's halt. Any other failure stops here.
      resume_status=0
      answer=$(factory_send resume unless-red "$halt_seq"; s=$?; printf x; exit $s) || resume_status=$?
      answer=${answer%x}
      if [[ $resume_status -ne 0 && $answer == *'"why":"halted-since"'* ]]; then
        held=1
      else
        printf %s "$answer"
        [[ $resume_status -eq 0 ]] || factory_failed 9 resume
      fi
    fi
    after_resume=$(FACTORY_URL=$FACTORY_URL FACTORY_TOKEN_FILE=$FACTORY_TOKEN_FILE TICK_FRESH_MS=$tick_fresh_ms HELD=$held node -e '
      const { readFileSync } = require("node:fs");
      '"$answers"'
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const freshMs = Number(process.env.TICK_FRESH_MS);
      (async () => {
        const res = await fetch(`${url}/factory`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) throw new Error(`GET /factory answered HTTP ${res.status}`);
        const f = factoryOf(await res.json()).factory;
        // Refused because a Halt was set since: halted by the owner, the halt is his, to end on his word. Any other halt,
        // as an invariant breaking, or none, is a failure of the resume.
        const owners = process.env.HELD === "1" && f.halted && f.halt_reason === "owner";
        if (process.env.HELD === "1" && !owners) return process.stdout.write("refused");
        // Halted because main is red, at the resume or just after it: the factory ends that halt by itself. Any other halt fails.
        const red = f.halted && f.halt_reason === "baseline";
        if (f.halted && !red && !owners) throw new Error("factory is still halted after resume");
        if (typeof f?.tick_at !== "number" || Date.now() - f.tick_at > freshMs) {
          throw new Error(`factory tick_at is stale (${f?.tick_at ?? "none"})`);
        }
        process.stdout.write(owners ? "2" : red ? "1" : "0");
      })().catch((e) => {
        console.error(`deploy.sh: rollout step 9/9 post-resume check failed: ${e.message}`);
        process.exit(1);
      });
    ') || exit 1
    if [[ $after_resume == refused ]]; then
      printf %s "$answer"
      factory_failed 9 resume
    fi
    elapsed=$(($(date +%s) - rollout_start))
    echo "deploy.sh: rollout complete — commit ${head} (${head:0:7}), migration ${db_migration}, runners: ${runner_summary}, elapsed ${elapsed}s"
    [[ $after_resume != 1 ]] || echo "deploy.sh: rollout: main is red: the factory stays halted, and resumes by itself once main is green; there is nothing left to run"
    [[ $after_resume != 2 ]] || echo "deploy.sh: rollout: a Halt was set during the rollout: the factory stays halted until you run \`scripts/factory resume unless-red\`"
    ;;
  rollback)
    shift
    exec node --experimental-strip-types --no-warnings scripts/deploy/rollback.ts "$@"
    ;;
  drill)
    shift
    exec node --experimental-strip-types --no-warnings scripts/deploy/drill.ts "$@"
    ;;
  deploy-health)
    # You should see "Deployed agent-board-2-health" and its schedule "*/5 * * * *". It needs the
    # factory deployed (its service binding) and answering, or its first run opens "ALERT: factory down".
    changes=$(git status --porcelain) || die "git could not read this checkout"
    [[ -z $changes ]] || die "the checkout has changes: deploy a commit"
    wrangler deploy -c wrangler.health.toml
    ;;
  worker-secrets)
    # Sets OWNER_TOKEN_HASH from ~/.factory/owner-token, made if it is not there: it is the
    # command-line client's token, and only its SHA-256 leaves this machine. You should see it
    # listed. The runner, the webhook and the command line work from here on, with or without Access.
    mkdir -p "$FACTORY_DIR" && chmod 700 "$FACTORY_DIR"
    [[ -f $FACTORY_DIR/owner-token ]] || (umask 077 && openssl rand -hex 32 >"$FACTORY_DIR/owner-token")
    tr -d '\n' <"$FACTORY_DIR/owner-token" | shasum -a 256 | awk '{printf "%s", $1}' | wrangler secret put OWNER_TOKEN_HASH
    wrangler secret list --format pretty
    ;;
  access-secrets)
    # Three questions, once runbook step 1 has an Access application: the team domain
    # (https://<team>.cloudflareaccess.com), the application's "Application Audience (AUD) Tag",
    # and the email it lets in. Each is checked here as the Worker checks it, and all three go up in
    # one `secret bulk`, one new version: a version with only some of them would answer 500 on
    # every route. Nothing is changed if one is wrong. You should then see OWNER_TOKEN_HASH and
    # the three listed.
    read -r -p "ACCESS_ISSUER: " issuer
    read -r -p "ACCESS_AUD: " aud
    read -r -p "OWNER_EMAIL: " email
    # Checked by the Worker's own check (server/prod/bindings.ts `access`), before wrangler starts.
    # Node 22.13 runs TypeScript only when asked; its errors go to a file, never into the JSON.
    err=$(mktemp)
    json=$(ACCESS_ISSUER=$issuer ACCESS_AUD=$aud OWNER_EMAIL=$email node --experimental-strip-types --no-warnings --input-type=module -e '
      import { access } from "./server/prod/bindings.ts";
      const e = process.env;
      const a = access(e);
      if (a === null) throw new Error("binding ACCESS_ISSUER: missing");
      process.stdout.write(JSON.stringify({ ACCESS_ISSUER: e.ACCESS_ISSUER, ACCESS_AUD: e.ACCESS_AUD, OWNER_EMAIL: e.OWNER_EMAIL }));' 2>"$err") ||
      { why=$(grep -o "binding [A-Z_]*: .*" "$err" | head -1 || true); [[ -n $why ]] || why=$(head -c 300 "$err"); rm -f "$err"; die "$why; nothing was changed"; }
    rm -f "$err"
    wrangler secret bulk <<<"$json"
    wrangler secret list --format pretty
    ;;
  smoke)
    # You should see: /healthz with a recent tick_at (ms); GET /factory; then the runners,
    # with leo-mac's last_seen_at within the last two minutes once runbook step 8 is done.
    # Then, within 5 minutes, `npx wrangler@4.116.0 tail agent-board-2-health` shows its
    # scheduled run end "Ok". The token goes in a header read from a file descriptor, not an argument.
    url=${2:?usage: deploy.sh smoke https://agent-board-2.<subdomain>.workers.dev}
    curl -fsS "$url/healthz"
    echo
    FACTORY_URL=$url FACTORY_TOKEN_FILE=$FACTORY_DIR/owner-token node scripts/factory get factory
    curl -fsS -X POST "$url/factory/sql" -H @<(printf 'authorization: Bearer %s\n' "$(tr -d '\n' <"$FACTORY_DIR/owner-token")") \
      -H 'content-type: application/json' -H "idempotency-key: smoke-$(date +%s)" -d '{"sql": "SELECT id, name, enabled, last_seen_at FROM runners"}'
    echo
    echo "deploy.sh: now $(date +%s)000 ms; open the Access hostname in a private window: Access asks you to sign in, then the status page loads"
    ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
