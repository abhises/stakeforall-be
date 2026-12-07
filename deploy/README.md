# Deploying Stakeforall

Server: `ubuntu@13.49.71.156` (shared with adplaylist, ~2 GB RAM). Nothing is built on the server.

| What | Where on the server | Port (loopback only) |
| --- | --- | --- |
| API + Postgres (compose project `stakeforall`) | `~/stakeforall` | API 4020, DB 5438 |
| Web (compose project `stakeforall-web`) | `~/stakeforall-web` | 3020 |
| nginx site | `/etc/nginx/sites-available/stakeforall` | 80/443 → `/api` to 4020, rest to 3020 |

Secrets live only on the server: `~/stakeforall/.env` (database) and `~/stakeforall/.env.api`
(`CORS_ORIGIN`, `SEED_PASSWORD`, `SEED_INVESTOR_CODE`).

## Pipeline

Each repo has `.github/workflows/deploy.yml`: checks on every push/PR; on `main` it builds the image in
GitHub Actions, copies it over SSH and runs `deploy-api.sh` / `deploy-web.sh`, which migrate (API), switch
containers and roll back to the previous image if the new one isn't healthy within 2 minutes.

Repository secrets (both repos): `SSH_HOST` = `13.49.71.156`, `SSH_USER` = `ubuntu`,
`SSH_KEY` = the private key `~/.ssh/stakeforall_deploy`, `SSH_KNOWN_HOSTS` = output of `ssh-keyscan 13.49.71.156`.

`seed-demo.yml` (API repo, manual) wipes the database and loads the demo data. Type "wipe the database" to run it.

## By hand

```bash
ssh ubuntu@13.49.71.156
cd ~/stakeforall && docker compose ps && docker compose logs -f api
grep SEED_PASSWORD ~/stakeforall/.env.api          # demo account password
docker exec -t stakeforall-db pg_dump -U stakeforall stakeforall | gzip > backup-$(date +%F).sql.gz
```

## Profile pictures in S3

Pictures are stored in the database until `S3_BUCKET` is set. Then the API stores them in that private bucket
(`avatars/<memberId>`) and streams them out itself, so the bucket stays private.

1. Add to `~/stakeforall/.env.api`: `S3_BUCKET=<bucket>` and `S3_REGION=<region>` (plus `AWS_ACCESS_KEY_ID` /
   `AWS_SECRET_ACCESS_KEY` if the server has no instance role).
2. `cd ~/stakeforall && export $(grep ^API_TAG= .env.tag) && docker compose up -d --force-recreate api`
   (compose needs `API_TAG`, the live image tag; without it it looks for `stakeforall-be:latest` and fails)
3. Move existing pictures once: `docker compose exec api node dist/scripts/avatars-to-s3.js`
