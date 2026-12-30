#!/usr/bin/env bash
# Connects your own web address and creates its free security certificate. Run it twice: first to see
# the DNS records to add, then again after they are in place.
. "$(dirname "$0")/common.sh"
[ -n "$DOMAIN" ] || fail "DOMAIN is empty in config.env."
TARGET="$(host_of)"
TOKEN="$(az webapp show -g "$RG" -n "$APP" --query customDomainVerificationId -o tsv)"
cat <<TEXT

Add these two DNS records where $DOMAIN is managed:
  CNAME  $DOMAIN         $TARGET
  TXT    asuid.$DOMAIN   $TOKEN
TEXT
printf '\nAre both records in place? Type yes to continue: '; read -r answer; [ "$answer" = yes ] || exit 0

az webapp config hostname add -g "$RG" --webapp-name "$APP" --hostname "$DOMAIN" -o none
az webapp config ssl create -g "$RG" -n "$APP" --hostname "$DOMAIN" -o none
say "Waiting for the certificate"
thumbprint=""
for i in $(seq 1 60); do
  thumbprint="$(az webapp config ssl list -g "$RG" --query "[?subjectName=='$DOMAIN'].thumbprint | [0]" -o tsv)"
  [ -n "$thumbprint" ] && break; sleep 10
done
[ -n "$thumbprint" ] || fail "The certificate is not ready yet. Run this script again in 15 minutes."
az webapp config ssl bind -g "$RG" -n "$APP" --certificate-thumbprint "$thumbprint" --ssl-type SNI -o none
wait_for "https://$DOMAIN/api/healthz" 24 && printf '\nLive: https://%s\n' "$DOMAIN"
