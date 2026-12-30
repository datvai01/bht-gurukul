#!/usr/bin/env bash
# Builds the website and the API into one zip file, ready for App Service. Does not touch Azure.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/build"; STAGE="$OUT/package"
cd "$REPO"

if [ -n "$(git status --porcelain -- artifacts lib scripts package.json pnpm-lock.yaml)" ]; then
  echo "Note: this package will include code changes that are not committed to Git."
fi
pnpm install --frozen-lockfile
pnpm --filter @workspace/api-server run build
NODE_ENV=production PORT=3000 BASE_PATH=/ pnpm --filter @workspace/gurukul run build

rm -rf "$OUT"
mkdir -p "$STAGE/artifacts/api-server" "$STAGE/artifacts/gurukul/dist" "$STAGE/node_modules"
cp -R artifacts/api-server/dist "$STAGE/artifacts/api-server/dist"
cp -R artifacts/gurukul/dist/public "$STAGE/artifacts/gurukul/dist/public"
# nodemailer is the one library the API build leaves outside its bundle; without it the API cannot start.
cp -RL artifacts/api-server/node_modules/nodemailer "$STAGE/node_modules/nodemailer"
printf '{"name":"bht-gurukul","private":true,"version":"%s"}\n' "$(git rev-parse --short HEAD)" > "$STAGE/package.json"
(cd "$STAGE" && zip -qr ../gurukul.zip .)
echo "Package ready: $OUT/gurukul.zip ($(du -h "$OUT/gurukul.zip" | cut -f1), version $(git rev-parse --short HEAD))"
