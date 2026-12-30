#!/usr/bin/env bash
# Creates or updates the tables, loads the reference data and sets up the website's database user.
# Run it before the first release, and before any release that changes the tables.
. "$(dirname "$0")/common.sh"

printf 'First deployment: choose the super admin password (12+ characters).\nLater runs: press Enter to skip.\nPassword: '
read -rs SUPER_ADMIN_INITIAL_PASSWORD; echo
[ -z "$SUPER_ADMIN_INITIAL_PASSWORD" ] || [ "${#SUPER_ADMIN_INITIAL_PASSWORD}" -ge 12 ] || fail "The password needs at least 12 characters."

# Azure keeps every moment of the last 35 days, so the time is all that is needed to undo this.
printf '\nIf this has to be undone:  ./07-restore.sh switch %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

SERVER="$(current_server)"
trap 'close_database "$SERVER"' EXIT
open_database "$SERVER"

cd "$REPO"
export DATABASE_URL="$(database_url "$DB_ADMIN" "$(secret db-admin-password)" "$SERVER")"
say "Tables (if it ever offers to delete or truncate data, answer No)"
pnpm --filter @workspace/db run push
say "Website database user"
DB_USER="$DB_USER" DB_PASSWORD="$(secret db-app-password)" node "$HERE/db-user.mjs"
if [ -n "$SUPER_ADMIN_INITIAL_PASSWORD" ]; then
  say "Reference data"
  SUPER_ADMIN_INITIAL_PASSWORD="$SUPER_ADMIN_INITIAL_PASSWORD" pnpm --filter @workspace/scripts run bootstrap
fi
