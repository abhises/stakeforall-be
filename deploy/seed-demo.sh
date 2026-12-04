#!/usr/bin/env bash
# Runs ON THE SERVER. Wipes the database and loads the demo data (members, startups, ...).
# Never runs automatically; only from the manual "Seed demo data" workflow or by hand.
# It is a short one-off job, so it gets its own (higher) memory cap instead of the API's 256 MB.
set -euo pipefail
cd "$HOME/stakeforall"
set -a; . ./.env; set +a
API_TAG=$(grep '^API_TAG=' .env.tag | cut -d= -f2)
docker run --rm \
  --network stakeforall_default \
  --memory 512m --memory-swap 512m \
  --env-file .env.api \
  -e NODE_OPTIONS=--max-old-space-size=384 \
  -e DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@db:5432/${DB_NAME}?schema=public" \
  "stakeforall-be:${API_TAG}" npx prisma db seed
