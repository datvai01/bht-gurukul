#!/usr/bin/env bash
# Restores the database, always into a NEW server. The live one is never changed.
#   ./07-restore.sh drill                        practice: restore, count the records, delete the copy
#   ./07-restore.sh switch 2027-03-14T13:30:00Z  undo: restore to that time (UTC) and use it
#   ./07-restore.sh region <server resource id>  the Azure region is lost: restore the copy kept in the
#                                                paired region (see "If the whole region is lost")
. "$(dirname "$0")/common.sh"
MODE="${1:-}"; ARG="${2:-}"
case "$MODE" in
  drill) ARG="$(date -u +%Y-%m-%dT%H:%M:%SZ)" ;;
  switch) [[ "$ARG" =~ ^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || fail "Give the time in UTC, like 2027-03-14T13:30:00Z." ;;
  region) [[ "$ARG" == /subscriptions/*/flexibleServers/* ]] || fail "Give the full resource ID of the lost server." ;;
  *) fail "Use drill, switch or region. See the top of this file." ;;
esac

NEW="$PG-$MODE-$(date +%m%d%H%M)"; OLD="$(current_server)"
say "Restoring into $NEW (can take from minutes to a few hours)"
if [ "$MODE" = region ]; then
  az postgres flexible-server geo-restore -g "$RG" -n "$NEW" -l "$LOCATION" --source-server "$ARG" --geo-redundant-backup Disabled --yes -o none
  # The new Key Vault has its own passwords, so give them to the restored server.
  az postgres flexible-server update -g "$RG" -n "$NEW" --admin-password "$(secret db-admin-password)" --yes -o none
else
  az postgres flexible-server restore -g "$RG" -n "$NEW" --source-server "$OLD" --restore-time "$ARG" --yes -o none
fi

trap 'close_database "$NEW"' EXIT
open_database "$NEW"
export DATABASE_URL="$(database_url "$DB_ADMIN" "$(secret db-admin-password)" "$NEW")"
[ "$MODE" != region ] || DB_USER="$DB_USER" DB_PASSWORD="$(secret db-app-password)" node "$HERE/db-user.mjs"
say "Records in the restored copy"
node "$HERE/count-records.mjs"
close_database "$NEW"; trap - EXIT

if [ "$MODE" = drill ]; then
  printf '\nDelete the practice copy %s? The live database is not affected. Type delete to confirm: ' "$NEW"; read -r answer
  [ "$answer" = delete ] || { echo "Kept. It costs money until you delete it."; exit 0; }
  az postgres flexible-server delete -g "$RG" -n "$NEW" --yes -o none
  echo "Drill finished. Write the date and the time it took in your operations log."; exit 0
fi

printf '\nPoint the website at %s? Changes made after the restored time will not be there. Type switch to confirm: ' "$NEW"; read -r answer
[ "$answer" = switch ] || { echo "Not switched. The restored copy is $NEW."; exit 0; }
connect_database "$NEW"
save_secret database-url "$(database_url "$DB_USER" "$(secret db-app-password)" "$NEW")"
# Changing a setting makes App Service read the new connection from Key Vault straight away.
for slot in "" staging; do
  az webapp config appsettings set -g "$RG" -n "$APP" ${slot:+--slot "$slot"} --settings "DATABASE_SWITCHED_AT=$(date -u +%FT%TZ)" -o none
done
[ "$SIZE" != full ] || az postgres flexible-server update -g "$RG" -n "$NEW" --zonal-resiliency Enabled --yes -o none
protect_database "$NEW"
[ "$MODE" = region ] || wait_for "https://$(host_of)/api/settings" 60 || fail "The website is not answering yet. Check its Log stream in the Azure portal."
printf '\nThe website now uses %s. The previous server, %s, was kept.\nFinish with "After a recovery" in the deployment guide.\n' "$NEW" "$OLD"
