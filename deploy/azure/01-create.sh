#!/usr/bin/env bash
# Creates all Azure resources. Safe to run again: existing databases, passwords and web apps are kept.
. "$(dirname "$0")/common.sh"
exists() { "$@" -o none 2>/dev/null; }

say "1/9 Resource group, logs"
az group create -n "$RG" -l "$LOCATION" --tags app=bht-gurukul env=production -o none
az monitor log-analytics workspace create -g "$RG" -n "$LOGS" -l "$LOCATION" --retention-time 90 --quota 1 -o none
LOGS_ID="$(az monitor log-analytics workspace show -g "$RG" -n "$LOGS" --query id -o tsv)"

say "2/9 Private network"
exists az network vnet show -g "$RG" -n "$VNET" || az network vnet create -g "$RG" -n "$VNET" -l "$LOCATION" --address-prefixes 10.20.0.0/16 -o none
exists az network vnet subnet show -g "$RG" --vnet-name "$VNET" -n snet-app || \
  az network vnet subnet create -g "$RG" --vnet-name "$VNET" -n snet-app --address-prefixes 10.20.1.0/26 --delegations Microsoft.Web/serverFarms -o none
exists az network vnet subnet show -g "$RG" --vnet-name "$VNET" -n snet-data || \
  az network vnet subnet create -g "$RG" --vnet-name "$VNET" -n snet-data --address-prefixes 10.20.2.0/27 -o none

say "3/9 Key Vault"
exists az keyvault show -g "$RG" -n "$KV" || az keyvault create -g "$RG" -n "$KV" -l "$LOCATION" \
  --enable-rbac-authorization true --enable-purge-protection true --retention-days 90 -o none
KV_ID="$(az keyvault show -g "$RG" -n "$KV" --query id -o tsv)"
az role assignment create --assignee-object-id "$(az ad signed-in-user show --query id -o tsv)" --assignee-principal-type User \
  --role "Key Vault Secrets Officer" --scope "$KV_ID" -o none
for i in $(seq 1 30); do az keyvault secret list --vault-name "$KV" -o none 2>/dev/null && break; sleep 10; done   # permission takes a few minutes

say "4/9 Passwords (created once, never shown)"
new_secret() { exists az keyvault secret show --vault-name "$KV" --name "$1" || save_secret "$1" "$2"; }
new_secret session-secret    "$(openssl rand -hex 32)"
new_secret db-admin-password "Gk$(openssl rand -hex 20)"
new_secret db-app-password   "Gk$(openssl rand -hex 20)"
new_secret database-url      "$(database_url "$DB_USER" "$(secret db-app-password)" "$PG")"
new_secret smtp-password     "not-set-yet"

say "5/9 Database server (10-20 minutes)"
if ! exists az postgres flexible-server show -g "$RG" -n "$PG"; then
  if [ "$SIZE" = full ]; then size=(--tier GeneralPurpose --sku-name Standard_D2ds_v5 --zonal-resiliency Enabled)
  else size=(--tier Burstable --sku-name Standard_B1ms --zonal-resiliency Disabled); fi
  az postgres flexible-server create -g "$RG" -n "$PG" -l "$LOCATION" --version 16 "${size[@]}" \
    --storage-size 32 --storage-auto-grow Enabled --backup-retention 35 --geo-redundant-backup Enabled \
    --admin-user "$DB_ADMIN" --admin-password "$(secret db-admin-password)" --public-access Disabled --yes -o none
fi
exists az postgres flexible-server db show -g "$RG" --server-name "$PG" --name "$DB" || \
  az postgres flexible-server db create -g "$RG" --server-name "$PG" --name "$DB" -o none

say "6/9 Private connection between website and database"
az network private-dns zone create -g "$RG" -n "$DNS_ZONE" -o none
exists az network private-dns link vnet show -g "$RG" --zone-name "$DNS_ZONE" -n link || \
  az network private-dns link vnet create -g "$RG" --zone-name "$DNS_ZONE" -n link --virtual-network "$VNET" --registration-enabled false -o none
connect_database "$PG"

say "7/9 Web servers and website"
if ! exists az appservice plan show -g "$RG" -n "$PLAN"; then
  if [ "$SIZE" = full ]; then az appservice plan create -g "$RG" -n "$PLAN" -l "$LOCATION" --is-linux --sku P0V3 --number-of-workers 2 --zone-redundant -o none
  else az appservice plan create -g "$RG" -n "$PLAN" -l "$LOCATION" --is-linux --sku P0V3 --number-of-workers 1 -o none; fi
fi
RUNTIME="$(az webapp list-runtimes --os linux -o tsv | grep -iE '^NODE[:|]24' | head -1)"
exists az webapp show -g "$RG" -n "$APP" || az webapp create -g "$RG" -p "$PLAN" -n "$APP" --runtime "$RUNTIME" \
  --https-only true --min-tls-version 1.2 --basic-auth Disabled -o none
exists az webapp show -g "$RG" -n "$APP" --slot staging || az webapp deployment slot create -g "$RG" -n "$APP" --slot staging -o none

ref() { echo "@Microsoft.KeyVault(VaultName=$KV;SecretName=$1)"; }
configure() {   # the live site and the staging slot get the same settings
  local id
  id="$(az webapp identity assign -g "$RG" -n "$APP" "$@" --query principalId -o tsv)"
  az role assignment create --assignee-object-id "$id" --assignee-principal-type ServicePrincipal --role "Key Vault Secrets User" --scope "$KV_ID" -o none
  az webapp vnet-integration add -g "$RG" -n "$APP" "$@" --vnet "$VNET" --subnet snet-app -o none
  az webapp update -g "$RG" -n "$APP" "$@" --https-only true -o none
  az webapp config set -g "$RG" -n "$APP" "$@" --always-on true --http20-enabled true --ftps-state Disabled --min-tls-version 1.2 \
    --startup-file "node --enable-source-maps artifacts/api-server/dist/index.mjs" \
    --generic-configurations '{"healthCheckPath": "/api/healthz"}' -o none
  az webapp config appsettings set -g "$RG" -n "$APP" "$@" -o none --settings \
    NODE_ENV=production TRUST_PROXY_HOPS=1 MEMBER_EMAIL_PROVIDER=smtp \
    "DATABASE_URL=$(ref database-url)" "SESSION_SECRET=$(ref session-secret)" "SMTP_PASS=$(ref smtp-password)" \
    SCM_DO_BUILD_DURING_DEPLOYMENT=false WEBSITE_HEALTHCHECK_MAXPINGFAILURES=3 WEBSITES_CONTAINER_STOP_TIME_LIMIT=60 \
    WEBSITE_SWAP_WARMUP_PING_PATH=/api/healthz WEBSITE_SWAP_WARMUP_PING_STATUSES=200
}
configure
configure --slot staging
az webapp stop -g "$RG" -n "$APP" --slot staging -o none   # runs only during a release

say "8/9 Logs and alerts"
APP_ID="$(az webapp show -g "$RG" -n "$APP" --query id -o tsv)"
# Web request logs are left out on purpose: they would record families' private survey links.
az monitor diagnostic-settings create -n to-logs --resource "$APP_ID" --workspace "$LOGS_ID" -o none \
  --logs '[{"category":"AppServiceConsoleLogs","enabled":true},{"category":"AppServicePlatformLogs","enabled":true}]'
az monitor diagnostic-settings create -n to-logs --resource "$KV_ID" --workspace "$LOGS_ID" -o none --logs '[{"category":"AuditEvent","enabled":true}]'
az monitor action-group create -g "$RG" -n alert-admins --short-name gurukul --action email admin "$ALERT_EMAIL" -o none
alert website-errors    "$APP_ID" "total Http5xx > 10"          "The website returned more than 10 errors in 5 minutes."
alert website-unhealthy "$APP_ID" "avg HealthCheckStatus < 100" "A web server is not answering its health check."

say "9/9 Database alerts, protection against accidental deletion"
protect_database "$(current_server)"
az lock create --name do-not-delete --lock-type CanNotDelete --resource "$KV_ID" --notes "Holds the website passwords" -o none

printf '\nDone. Website address: https://%s\nNext: ./02-package.sh\n' "$(host_of)"
