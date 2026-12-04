#!/usr/bin/env bash
# Runs ON THE SERVER (called by the deploy workflow): load the new API image, migrate, switch, health-check.
# Rolls back to the previous image if the new one doesn't become healthy.
# Usage: deploy-api.sh <tag>      (the image tarball is incoming/stakeforall-be-<tag>.tar.gz)
set -euo pipefail
TAG="$1"
cd "$HOME/stakeforall"

docker load -i "incoming/stakeforall-be-$TAG.tar.gz"
rm -f "incoming/stakeforall-be-$TAG.tar.gz"

PREV=$(grep -s '^API_TAG=' .env.tag | cut -d= -f2 || true)
export API_TAG="$TAG"

docker compose up -d --wait db
# Migrations are additive; run them with the new image before switching traffic.
docker compose run --rm --no-deps api npx prisma migrate deploy

if docker compose up -d --wait --wait-timeout 120 api; then
  echo "API_TAG=$TAG" > .env.tag
  echo "Deployed stakeforall-be:$TAG"
  # Keep the current and the previous image, drop older ones.
  docker images stakeforall-be --format '{{.Tag}}' | grep -vxE "$TAG|${PREV:-none}" | xargs -r -I{} docker rmi "stakeforall-be:{}" || true
else
  echo "New API is unhealthy; logs:" >&2
  docker compose logs --tail 50 api >&2 || true
  if [ -n "$PREV" ]; then
    echo "Rolling back to stakeforall-be:$PREV" >&2
    API_TAG="$PREV" docker compose up -d api
  fi
  exit 1
fi
