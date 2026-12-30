# Shared by all scripts: loads config.env, sets the resource names and checks the Azure sign-in.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"

say()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

[ -f "$HERE/config.env" ] || fail "config.env is missing. Copy config.env.example to config.env and fill it in."
. "$HERE/config.env"

[[ "$NAME" =~ ^[a-z][a-z0-9]{2,9}$ ]] || fail "NAME must be 3-10 lowercase letters or digits, starting with a letter."
[ "$SIZE" = full ] || [ "$SIZE" = starter ] || fail "SIZE must be full or starter."
[ -n "$SUBSCRIPTION" ] || fail "SUBSCRIPTION is empty in config.env."

RG="rg-$NAME-prod"          # resource group that holds everything
APP="$NAME-portal"          # website
PLAN="plan-$NAME-prod"      # web servers
PG="psql-$NAME-prod"        # database server
DB="gurukul"                # database
DB_ADMIN="gurukuladmin"     # owns the tables; used only by 03-database.sh and 07-restore.sh
DB_USER="gurukul_app"       # used by the website; can read and write rows, not change tables
KV="kv-$NAME-prod"          # passwords
VNET="vnet-$NAME-prod"      # private network
LOGS="log-$NAME-prod"       # logs
DNS_ZONE="privatelink.postgres.database.azure.com"
PACKAGE="$HERE/build/gurukul.zip"

command -v az >/dev/null || fail "The Azure CLI is not installed. See step 2 of the deployment guide."
az account set --subscription "$SUBSCRIPTION" 2>/dev/null || fail "Not signed in to this subscription. Run: az login"

secret() { az keyvault secret show --vault-name "$KV" --name "$1" --query value -o tsv; }

# Saves a password in Key Vault without showing it or leaving it on disk.
save_secret() {
  local file; file="$(mktemp)"; chmod 600 "$file"; printf '%s' "$2" > "$file"
  az keyvault secret set --vault-name "$KV" --name "$1" --file "$file" --encoding utf-8 -o none || { rm -f "$file"; return 1; }
  rm -f "$file"
}

# The database has no public address. These two open it to this computer only, for as long as a
# script needs it. Every script that opens it also closes it when it ends, even after an error.
open_database() {
  local server="$1" ip; ip="$(curl -fsS https://api.ipify.org)"
  say "Opening $server to this computer only"
  az postgres flexible-server update -g "$RG" -n "$server" --public-access Enabled -o none
  az postgres flexible-server firewall-rule create -g "$RG" --server-name "$server" --name temporary-admin \
    --start-ip-address "$ip" --end-ip-address "$ip" -o none
}
close_database() {
  az postgres flexible-server update -g "$RG" -n "$1" --public-access Disabled -o none \
    && say "$1 is private again" \
    || printf '\nWARNING: %s could not be closed. In the Azure portal open it > Networking and turn off public access.\n' "$1" >&2
}

# Waits until a web address answers 200.
wait_for() {
  local i; for i in $(seq 1 "${2:-60}"); do
    curl -fsS -o /dev/null --max-time 10 "$1" 2>/dev/null && return 0; sleep 5
  done; return 1
}
host_of() { az webapp show -g "$RG" -n "$APP" "$@" --query defaultHostName -o tsv; }

# The database server the website uses now. After a recovery this is the restored server.
current_server() { secret database-url | sed -E 's|.*@([^.]+)\..*|\1|'; }

alert() {   # name, resource, condition, description
  az monitor metrics alert create -g "$RG" -n "$1" --scopes "$2" --condition "$3" --description "$4" \
    --window-size 5m --evaluation-frequency 1m --severity 1 --action alert-admins -o none
}

# Logs, alerts and the delete lock for a database server.
protect_database() {
  local id logs
  id="$(az postgres flexible-server show -g "$RG" -n "$1" --query id -o tsv)"
  logs="$(az monitor log-analytics workspace show -g "$RG" -n "$LOGS" --query id -o tsv)"
  az monitor diagnostic-settings create -n to-logs --resource "$id" --workspace "$logs" -o none --logs '[{"category":"PostgreSQLLogs","enabled":true}]'
  alert database-down     "$id" "max is_db_alive < 1"      "The database is not answering."
  alert database-storage  "$id" "avg storage_percent > 80" "The database disk is more than 80% full."
  alert database-busy     "$id" "avg cpu_percent > 85"     "The database is very busy."
  az lock create --name do-not-delete --lock-type CanNotDelete --resource "$id" --notes "Holds all family records" -o none
}

# Gives the website a private connection to a database server.
connect_database() {
  local id; id="$(az postgres flexible-server show -g "$RG" -n "$1" --query id -o tsv)"
  az network private-endpoint show -g "$RG" -n "pe-$1" -o none 2>/dev/null || \
    az network private-endpoint create -g "$RG" -n "pe-$1" -l "$LOCATION" --vnet-name "$VNET" --subnet snet-data \
      --private-connection-resource-id "$id" --group-id postgresqlServer --connection-name "$1" -o none
  az network private-endpoint dns-zone-group create -g "$RG" --endpoint-name "pe-$1" -n default --private-dns-zone "$DNS_ZONE" --zone-name postgres -o none
}
database_url() { echo "postgres://$1:$2@$3.postgres.database.azure.com:5432/$DB?sslmode=verify-full"; }   # user, password, server
