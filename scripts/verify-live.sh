#!/usr/bin/env bash
# verify-live.sh — post-deploy contract check against the REAL public host.
#
# The offline suites (selftest/conformance/e2e) prove the code; this proves the deployment:
# TLS termination and Fly's proxy sit between the two, and Twilio's webhook signature is
# verified against APVOICE_PUBLIC_HOST, so the hostname must be exercised for real.
#
# Usage:
#   APVOICE_API_KEY=<key> ./scripts/verify-live.sh [base_url]
#   base_url defaults to https://apvoice.fly.dev
#
# Exit 0 only if every assertion holds. Never dials anyone.

set -uo pipefail
BASE="${1:-https://apvoice.fly.dev}"
KEY="${APVOICE_API_KEY:-}"
fail=0

code() { curl -s -m 15 -o /dev/null -w '%{http_code}' "$@"; }
say()  { printf '%-58s %s\n' "$1" "$2"; }
ok()   { say "$1" "PASS ($2)"; }
bad()  { say "$1" "FAIL ($2)"; fail=1; }

[ -n "$KEY" ] || { echo "APVOICE_API_KEY is required (the owner key you imported as a Fly secret)" >&2; exit 2; }

echo "base: $BASE"
echo

# 1. healthz: up, and no missing Twilio credentials
body="$(curl -s -m 15 "$BASE/healthz")"
if [ -z "$body" ]; then
  bad "healthz reachable" "no response"
else
  say "healthz reachable" "PASS"
  echo "$body" | grep -q '"ok":true' && ok "healthz ok:true" "ok" || bad "healthz ok:true" "$(echo "$body" | head -c 200)"
  miss="$(echo "$body" | sed -n 's/.*"twilio_missing":\[\([^]]*\)\].*/\1/p')"
  if [ -z "$miss" ]; then ok "twilio_missing empty" "[]"; else bad "twilio_missing empty" "$miss"; fi
fi

# 2. console is owner-only
c=$(code "$BASE/ui");                 [ "$c" = 401 ] && ok "/ui without key -> 401" "$c" || bad "/ui without key -> 401" "$c"
c=$(code "$BASE/ui?key=$KEY");        [ "$c" = 200 ] && ok "/ui with key -> 200" "$c"    || bad "/ui with key -> 200" "$c"

# 3. unsigned Twilio webhook is refused (it mints relay tokens; must never be open)
c=$(code -X POST "$BASE/twilio/voice"); [ "$c" = 403 ] && ok "unsigned /twilio/voice -> 403" "$c" || bad "unsigned /twilio/voice -> 403" "$c"

# 4. control plane is authenticated
c=$(code "$BASE/v1/calls");                    [ "$c" = 401 ] && ok "/v1/calls without key -> 401" "$c" || bad "/v1/calls without key -> 401" "$c"
c=$(code -H "x-api-key: $KEY" "$BASE/v1/calls"); [ "$c" = 200 ] && ok "/v1/calls with key -> 200" "$c" || bad "/v1/calls with key -> 200" "$c"

# 5. dry-run placement: returns the exact Twilio payload, dials nobody
mandate="$(curl -s -m 15 -H "x-api-key: $KEY" "$BASE/v1/mandates")"
mid="$(echo "$mandate" | sed -n 's/.*"id":"\(mnd_[^"]*\)".*/\1/p' | head -1)"
if [ -z "$mid" ]; then
  bad "dry-run placement" "no mandate (run: flyctl ssh console -C 'node scripts/seed.js')"
else
  resp="$(curl -s -m 20 -H "x-api-key: $KEY" -H 'content-type: application/json' \
    -d "{\"mandate_id\":\"$mid\",\"to\":\"+18005550199\",\"dry_run\":true}" "$BASE/v1/calls")"
  echo "$resp" | grep -q '"dry_run":true' && ok "dry-run placement ($mid)" "payload returned" \
    || bad "dry-run placement ($mid)" "$(echo "$resp" | head -c 300)"
fi

echo
[ "$fail" = 0 ] && echo "ALL PASS — safe to place the first real call." || echo "SOME CHECKS FAILED — do not dial yet."
exit "$fail"
