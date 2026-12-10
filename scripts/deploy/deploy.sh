#!/usr/bin/env bash
# The deploy, one step at a time (build issue 17, runbook steps 2 to 6 and 9). Run each
# from a clean checkout of agent-board-2 on your own machine, signed in with
# `npx wrangler@4.116.0 login`. No step prints a secret: wrangler prompts for each value
# and does not echo it, and a value made here goes to a file of mode 600 under
# ~/.factory and to the clipboard, never to the terminal.
#
#   scripts/deploy/deploy.sh check           the Secrets Store's names against both tomls (free)
#   scripts/deploy/deploy.sh bucket          creates the R2 bucket for the export (R2: within the free tier)
#   scripts/deploy/deploy.sh webhook-secret  makes the webhook secret and stores it (free)
#   scripts/deploy/deploy.sh deploy          deploys the factory Worker
#   scripts/deploy/deploy.sh worker-secrets  sets the factory Worker's four secrets
#   scripts/deploy/deploy.sh deploy-health   deploys the health Worker, once the factory answers
#   scripts/deploy/deploy.sh smoke <url>     the first smoke test, against the deployed Worker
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
    # You should see your stores, then "found <name>" for each of the four names, and no "MISSING".
    wrangler whoami
    wrangler secrets-store store list --remote
    id=$(store_id)
    [[ $id != STORE_ID ]] || die "wrangler.toml still has store_id = \"STORE_ID\": paste back the ID of the store listed above (an ID, not a secret), or replace STORE_ID with it in wrangler.toml and wrangler.health.toml and commit"
    listing=$(wrangler secrets-store secret list "$id" --remote --per-page 100)
    echo "$listing"
    status=0
    while read -r sid name; do
      if grep -qF -- "$name" <<<"$listing"; then echo "deploy.sh: found $name"; else echo "deploy.sh: MISSING $name in store $sid"; status=1; fi
    done < <(store_names)
    [[ $status -eq 0 ]] || die "a name above is missing: paste back the listing (names only) so the toml can match the store, or create the secret (factory-webhook-secret: the webhook-secret step)"
    ;;
  bucket)
    # You should see the bucket agent-board-2-exports listed at the end.
    bucket=$(awk -F' = ' '/^bucket_name/ {gsub(/"/, "", $2); print $2}' wrangler.toml)
    wrangler r2 bucket list | grep -qF "$bucket" || wrangler r2 bucket create "$bucket"
    wrangler r2 bucket list | grep -F "$bucket"
    ;;
  webhook-secret)
    # Makes a random secret in ~/.factory/webhook-secret and puts it on the clipboard. At
    # wrangler's prompt, paste it (Cmd-V) and press return. Keep the file: the same value
    # goes into the reviewer App's webhook settings (runbook step 6).
    mkdir -p "$FACTORY_DIR" && chmod 700 "$FACTORY_DIR"
    [[ -f $FACTORY_DIR/webhook-secret ]] || (umask 077 && openssl rand -hex 32 >"$FACTORY_DIR/webhook-secret")
    pbcopy <"$FACTORY_DIR/webhook-secret"
    wrangler secrets-store secret create "$(store_id)" --name factory-webhook-secret --scopes workers --remote
    ;;
  deploy)
    # You should see "Deployed agent-board-2" with its https://agent-board-2.<subdomain>.workers.dev
    # address: the runbook calls it the Worker's URL. Until worker-secrets has run, every
    # request answers 500 with {"error":"binding ACCESS_ISSUER: missing"}: that is expected.
    [[ $(store_id) != STORE_ID ]] || die "run check first: the store's ID is not in wrangler.toml"
    [[ -z $(git status --porcelain) ]] || die "the checkout has changes: deploy a commit"
    wrangler deploy
    echo "deploy.sh: deployed commit $(git rev-parse HEAD)"
    ;;
  deploy-health)
    # You should see "Deployed agent-board-2-health" and its schedule "*/5 * * * *". It needs the
    # factory deployed (its service binding) and answering, or its first run opens "ALERT: factory down".
    [[ -z $(git status --porcelain) ]] || die "the checkout has changes: deploy a commit"
    wrangler deploy -c wrangler.health.toml
    ;;
  worker-secrets)
    # Four prompts. ACCESS_ISSUER is https://<team>.cloudflareaccess.com and ACCESS_AUD the
    # Access application's "Application Audience (AUD) Tag" (runbook step 1); OWNER_EMAIL the
    # email Access lets in. OWNER_TOKEN_HASH is set from ~/.factory/owner-token, made here if
    # it is not there: it is the command-line client's token, and only its SHA-256 leaves this machine.
    for name in ACCESS_ISSUER ACCESS_AUD OWNER_EMAIL; do wrangler secret put "$name"; done
    mkdir -p "$FACTORY_DIR" && chmod 700 "$FACTORY_DIR"
    [[ -f $FACTORY_DIR/owner-token ]] || (umask 077 && openssl rand -hex 32 >"$FACTORY_DIR/owner-token")
    tr -d '\n' <"$FACTORY_DIR/owner-token" | shasum -a 256 | awk '{printf "%s", $1}' | wrangler secret put OWNER_TOKEN_HASH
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
  *) sed -n '2,18p' "$0"; exit 2 ;;
esac
