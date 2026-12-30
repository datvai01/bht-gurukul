#!/usr/bin/env bash
# Releases the package without downtime: starts it beside the live site, checks it, then switches over.
#   ./05-deploy.sh             release build/gurukul.zip
#   ./05-deploy.sh --rollback  go back to the previous version
. "$(dirname "$0")/common.sh"
STAGING="https://$(host_of --slot staging)"; LIVE="https://$(host_of)"

say "Starting the staging copy"
az webapp start -g "$RG" -n "$APP" --slot staging -o none
if [ "${1:-}" != --rollback ]; then
  [ -f "$PACKAGE" ] || fail "There is no package. Run ./02-package.sh first."
  az webapp deploy -g "$RG" -n "$APP" --slot staging --type zip --src-path "$PACKAGE" -o none
fi

say "Checking it (website and database)"
if ! { wait_for "$STAGING/api/healthz" && wait_for "$STAGING/api/settings" 12 && wait_for "$STAGING/" 6; }; then
  az webapp stop -g "$RG" -n "$APP" --slot staging -o none
  fail "The new version did not start, so the live site was not changed. See the logs: Azure portal > $APP > Deployment slots > staging > Log stream."
fi

say "Switching over"
az webapp deployment slot swap -g "$RG" -n "$APP" --slot staging --target-slot production -o none
wait_for "$LIVE/api/settings" 24 || fail "The live site is not answering. Go back with: ./05-deploy.sh --rollback"
az webapp stop -g "$RG" -n "$APP" --slot staging -o none   # the previous version stays here, ready for a rollback
printf '\nLive: %s\n' "$LIVE"
