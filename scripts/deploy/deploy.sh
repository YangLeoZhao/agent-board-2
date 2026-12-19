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
#   scripts/deploy/deploy.sh worker-secrets  sets the owner's token hash (the command line's sign-in)
#   scripts/deploy/deploy.sh access-secrets  sets the three Access settings, once step 1 is done
#   scripts/deploy/deploy.sh deploy-health   deploys the health Worker, once the factory answers
#   scripts/deploy/deploy.sh smoke <url>     the first smoke test, against the deployed Worker
#
# Paired rollout (when runner/server wire shape or RUNNER_PROTOCOL changes — protocol checks
# gate new leases only, not an in-flight lease already held across the switchover):
#   1. scripts/factory halt 'paired rollout'
#   2. wait until an authenticated POST /factory/sql read with
#      {"sql":"SELECT id, state FROM jobs WHERE state = 'leased'"} returns rows: []
#   3. scripts/deploy/deploy.sh deploy                  (waits until /factory reports the new commit)
#   4. sudo scripts/runner-service/install.sh           (same commit, on each runner host; set RUNNER_USER=<user> if non-default)
#   5. scripts/factory get factory && scripts/factory get faults
#      (check server commit == each runner version, recent last_seen_at, no open config-mismatch)
#   6. scripts/factory resume
#
# Cost: Workers, Durable Objects and the cron on the account's plan; the health Worker
# runs 288 times a day. Nothing here uses Actions minutes. If a step fails, paste back
# its last lines: they hold names and statuses only.
set -euo pipefail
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
    wait_s=${DEPLOY_WAIT_S:-180}
    poll_s=${DEPLOY_POLL_S:-5}
    [[ $wait_s =~ ^([0-9]+([.][0-9]+)?|[.][0-9]+)$ ]] || die "DEPLOY_WAIT_S must be a non-negative number (got '$wait_s')"
    [[ $poll_s =~ ^([0-9]+([.][0-9]+)?|[.][0-9]+)$ ]] || die "DEPLOY_POLL_S must be a non-negative number (got '$poll_s')"
    changes=$(git status --porcelain) || die "git could not read this checkout"
    [[ -z $changes ]] || die "the checkout has changes: deploy a commit"
    commit=$(git rev-parse HEAD) || die "git could not read HEAD"
    out=$(mktemp)
    trap 'rm -f "$out"' EXIT
    wrangler deploy --var "BUILD_COMMIT:$commit" | tee "$out"
    echo "deploy.sh: deployed commit $commit"
    url=${2:-${FACTORY_URL:-$(grep -Eo 'https?://[^[:space:]]+' "$out" | tail -1 || true)}}
    rm -f "$out"
    token_file=${FACTORY_TOKEN_FILE:-$FACTORY_DIR/owner-token}
    if [[ -z $url || ! -f $token_file ]]; then
      echo "deploy.sh: skipping commit wait (no URL or no owner token at $token_file yet)"
      exit 0
    fi
    FACTORY_URL=$url FACTORY_TOKEN_FILE=$token_file DEPLOY_COMMIT=$commit DEPLOY_WAIT_S=$wait_s DEPLOY_POLL_S=$poll_s node -e '
      const { readFileSync } = require("node:fs");
      const url = process.env.FACTORY_URL.replace(/\/$/, "");
      const token = readFileSync(process.env.FACTORY_TOKEN_FILE, "utf8").trim();
      const want = process.env.DEPLOY_COMMIT;
      const waitMs = Math.max(0, Number(process.env.DEPLOY_WAIT_S) * 1000);
      const pollMs = Math.max(10, Number(process.env.DEPLOY_POLL_S) * 1000);
      const deadline = Date.now() + waitMs;
      let last = "unknown";
      (async () => {
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) {
            console.error(`deploy.sh: the object still runs ${last}; wait and read again, do not deploy twice`);
            process.exit(1);
          }
          try {
            const res = await fetch(`${url}/factory`, {
              headers: { authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(left),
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
            process.exit(1);
          }
          await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
        }
      })();
    '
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
      -H 'content-type: application/json' -d '{"sql": "SELECT id, name, enabled, last_seen_at FROM runners"}'
    echo
    echo "deploy.sh: now $(date +%s)000 ms; open the Access hostname in a private window: Access asks you to sign in, then the status page loads"
    ;;
  *) sed -n '2,19p' "$0"; exit 2 ;;
esac
