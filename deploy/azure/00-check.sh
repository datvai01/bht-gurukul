#!/usr/bin/env bash
# Checks everything the deployment needs. Changes nothing except registering Azure services.
. "$(dirname "$0")/common.sh"

say "Tools on this computer"
for tool in node pnpm npm zip curl openssl; do command -v "$tool" >/dev/null || fail "$tool is not installed."; done
[ "$(node -p 'process.versions.node.split(".")[0]')" = 24 ] || fail "Node.js 24 is needed. This computer has $(node -v)."
[ -n "$ALERT_EMAIL" ] || fail "ALERT_EMAIL is empty in config.env."

say "Azure services"
for service in Microsoft.Web Microsoft.DBforPostgreSQL Microsoft.KeyVault Microsoft.Network Microsoft.OperationalInsights Microsoft.Insights Microsoft.ManagedIdentity Microsoft.DataProtection; do
  az provider register --namespace "$service" --wait -o none; echo "  $service ready"
done

say "Database sizes offered in $LOCATION"
sku=Standard_D2ds_v5; [ "$SIZE" = starter ] && sku=Standard_B1ms
az postgres flexible-server list-skus -l "$LOCATION" -o json | grep -qi "$sku" \
  || fail "$sku is not offered to this subscription in $LOCATION. Choose another LOCATION or ask Azure support for quota."
echo "  $sku is available"

say "Node.js version offered by App Service"
az webapp list-runtimes --os linux -o tsv | grep -iE '^NODE[:|]24' || fail "App Service does not list Node 24."

printf '\nEverything is ready. Next: ./01-create.sh\n'
