#!/usr/bin/env bash
# Connects the Gmail account that sends the website's emails. Run it again to change the password.
# The password goes to Key Vault (secret "smtp-password") and is never shown or saved in a file.
#
# Gmail needs an app password, not the normal one: turn on 2-Step Verification for the account, then
# create one at https://myaccount.google.com/apppasswords
#
# To use another mail service later:  SMTP_HOST=smtp.example.com SMTP_USER=name ./04-email.sh
. "$(dirname "$0")/common.sh"
host="${SMTP_HOST:-smtp.gmail.com}"
printf 'Email address that sends the messages: '; read -r from
[[ "$from" == *@*.* ]] || fail "Enter the full email address."
user="${SMTP_USER:-$from}"
if [ "$host" = smtp.gmail.com ]; then
  printf '16-letter Google app password (nothing appears while you type): '; read -rs pass; echo
  pass="${pass//[[:space:]]/}"   # Google shows it in groups of four
  [ "${#pass}" -eq 16 ] || fail "A Google app password has 16 letters. The normal Gmail password does not work here."
else
  printf 'Password or API key (nothing appears while you type): '; read -rs pass; echo
  [ -n "$pass" ] || fail "The password is needed."
fi

save_secret smtp-password "$pass"
for slot in "" staging; do
  az webapp config appsettings set -g "$RG" -n "$APP" ${slot:+--slot "$slot"} -o none --settings \
    "SMTP_HOST=$host" SMTP_PORT=465 SMTP_SECURE=true "SMTP_USER=$user" "SMTP_FROM=$from"
done
az webapp restart -g "$RG" -n "$APP" -o none
echo "Saved. The website is restarting. Test it in the admin portal: Settings > Email > Send Test Email."
