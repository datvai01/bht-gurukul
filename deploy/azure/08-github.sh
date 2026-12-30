#!/usr/bin/env bash
# Optional: lets GitHub release the website with one button. GitHub gets no password; Azure trusts only
# the main branch of this one repository.
. "$(dirname "$0")/common.sh"
ID="id-$NAME-github"
az identity create -g "$RG" -n "$ID" -l "$LOCATION" -o none
az identity federated-credential create -g "$RG" --identity-name "$ID" --name github-main \
  --issuer https://token.actions.githubusercontent.com --subject "repo:$GITHUB_REPO:ref:refs/heads/main" --audiences api://AzureADTokenExchange -o none
PRINCIPAL="$(az identity show -g "$RG" -n "$ID" --query principalId -o tsv)"
APP_ID="$(az webapp show -g "$RG" -n "$APP" --query id -o tsv)"
az role assignment create --assignee-object-id "$PRINCIPAL" --assignee-principal-type ServicePrincipal --role "Website Contributor" --scope "$APP_ID" -o none
cat <<TEXT

In GitHub open Settings > Secrets and variables > Actions > Variables and add these repository variables:
  AZURE_CLIENT_ID        $(az identity show -g "$RG" -n "$ID" --query clientId -o tsv)
  AZURE_TENANT_ID        $(az account show --query tenantId -o tsv)
  AZURE_SUBSCRIPTION_ID  $SUBSCRIPTION
  AZURE_RG               $RG
  AZURE_APP              $APP
Then copy deploy/azure/github-workflow.yml to .github/workflows/deploy.yml and push it.
TEXT
