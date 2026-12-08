#!/usr/bin/env bash
# setup-fly.sh — first-deploy runbook for apvoice on Fly.io, from Fleet Commander (or any
# machine with flyctl already authed to Kelvin's account).
#
# What it does, in the order that matters:
#   1. app exists            (deploy would otherwise abort "app not found")
#   2. volume exists in sin  (SQLite lives on it; the image mounts /data)
#   3. secrets imported      (the boot guard refuses to serve https on dev defaults, so
#                             APVOICE_API_KEY/OWNER/RELAY + Twilio must be in place BEFORE
#                             the first boot, or the machine crash-loops)
#   4. deploy --remote-only --ha=false  (one always-on machine; auto_stop is off in fly.toml)
#
# Idempotent: re-running does not recreate the volume, and keeps any secret you do not
# re-supply (flyctl secrets import merges; it does not delete).
#
# Usage:
#   TWILIO_ACCOUNT_SID=AC... TWILIO_AUTH_TOKEN=... TWILIO_FROM_NUMBER=+65... \
#     bash scripts/setup-fly.sh
# Missing values are prompted for. Nothing sensitive is echoed.

set -Eeuo pipefail

APP="${APVOICE_APP:-apvoice}"
REGION="${APVOICE_REGION:-sin}"
VOLUME="${APVOICE_VOLUME:-apvoice_data}"
SECRETS_FILE="${APVOICE_SECRETS_FILE:-$HOME/.apvoice-secrets}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die()  { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

FLY="$(command -v flyctl || command -v fly || true)"
[ -n "$FLY" ] || die "flyctl not found. Install it, or run this from FC where it already is."
command -v openssl >/dev/null || die "openssl not found (needed to mint the owner/relay/api secrets)."

say "0/4 flyctl auth"
$FLY version
$FLY auth whoami || die "flyctl is not authenticated on this machine."

# ---------------------------------------------------------------- 1. app
say "1/4 app: $APP"
if $FLY status -a "$APP" >/dev/null 2>&1; then
  echo "exists"
else
  echo "creating (pick your org at the prompt if asked)"
  $FLY apps create "$APP" || die "could not create app $APP"
fi

# ---------------------------------------------------------------- 2. volume
say "2/4 volume: $VOLUME ($REGION, 1GB)"
if $FLY volumes list -a "$APP" --json 2>/dev/null | grep -q "\"$VOLUME\""; then
  echo "exists"
else
  $FLY volumes create "$VOLUME" --region "$REGION" --size 1 -a "$APP" --yes
fi

# ---------------------------------------------------------------- 3. secrets
say "3/4 secrets -> $APP"

# Reuse what we minted last run so re-deploys do not invalidate the console key or the
# relay token that a live call may be holding.
read_secret() { [ -f "$SECRETS_FILE" ] && sed -n "s/^$1=//p" "$SECRETS_FILE" | head -1 || true; }

API_KEY="${APVOICE_API_KEY:-$(read_secret APVOICE_API_KEY)}"
OWNER_SECRET="${APVOICE_OWNER_SECRET:-$(read_secret APVOICE_OWNER_SECRET)}"
RELAY_SECRET="${APVOICE_RELAY_SECRET:-$(read_secret APVOICE_RELAY_SECRET)}"

[ -n "$API_KEY" ]      || API_KEY="$(openssl rand -hex 32)"
[ -n "$OWNER_SECRET" ] || OWNER_SECRET="$(openssl rand -hex 32)"
[ -n "$RELAY_SECRET" ] || RELAY_SECRET="$(openssl rand -hex 32)"

SID="${TWILIO_ACCOUNT_SID:-}"
TOKEN="${TWILIO_AUTH_TOKEN:-}"
FROM="${TWILIO_FROM_NUMBER:-}"
[ -n "$SID" ]   || read -r -p "TWILIO_ACCOUNT_SID (AC...): " SID
[ -n "$TOKEN" ] || read -r -s -p "TWILIO_AUTH_TOKEN: " TOKEN; echo
[ -n "$FROM" ]  || read -r -p "TWILIO_FROM_NUMBER (E.164, +65...): " FROM
[ -n "$SID" ] && [ -n "$TOKEN" ] && [ -n "$FROM" ] || die "Twilio credentials are incomplete."

umask 077
TMP="$(mktemp)"
{
  echo "APVOICE_API_KEY=$API_KEY"
  echo "APVOICE_OWNER_SECRET=$OWNER_SECRET"
  echo "APVOICE_RELAY_SECRET=$RELAY_SECRET"
  echo "TWILIO_ACCOUNT_SID=$SID"
  echo "TWILIO_AUTH_TOKEN=$TOKEN"
  echo "TWILIO_FROM_NUMBER=$FROM"
} > "$TMP"

$FLY secrets import -a "$APP" < "$TMP"
shred -u "$TMP" 2>/dev/null || rm -f "$TMP"

# Local copy for re-runs and for verify-live.sh. Outside the repo on purpose.
cat > "$SECRETS_FILE" <<EOF
APVOICE_API_KEY=$API_KEY
APVOICE_OWNER_SECRET=$OWNER_SECRET
APVOICE_RELAY_SECRET=$RELAY_SECRET
EOF
chmod 600 "$SECRETS_FILE"
echo "secrets imported; local re-run copy at $SECRETS_FILE (0600)"

# ---------------------------------------------------------------- 4. deploy
say "4/4 deploy"
cd "$ROOT"
$FLY deploy --remote-only --ha=false -a "$APP"

say "waiting for health"
for i in $(seq 1 30); do
  code="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "https://$APP.fly.dev/healthz" || true)"
  [ "$code" = "200" ] && break
  printf '. '; sleep 4
done
echo

say "result"
$FLY status -a "$APP" || true
echo
curl -s -m 10 "https://$APP.fly.dev/healthz" || echo "(healthz did not answer yet)"
echo
echo
echo "Next, prove the deployment contract (never dials anyone):"
echo "  APVOICE_API_KEY=\$(sed -n 's/^APVOICE_API_KEY=//p' $SECRETS_FILE) \\"
echo "    bash $ROOT/scripts/verify-live.sh https://$APP.fly.dev"
echo
echo "Console (needs the key): https://$APP.fly.dev/ui?key=<APVOICE_API_KEY>"
