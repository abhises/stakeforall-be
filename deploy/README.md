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

## Email

Without `SMTP_HOST` the API prints emails to its log instead of sending them. To send them (Namecheap Private Email):
add to `~/stakeforall/.env.api`

```
SMTP_HOST=mail.privateemail.com
SMTP_PORT=465
SMTP_USER=hello@stakeforall.com
SMTP_PASS=<mailbox password>
MAIL_FROM="Stakeforall <hello@stakeforall.com>"
APP_URL=https://stakeforall.com
ADMIN_NOTIFY_TO=hello@stakeforall.com   # optional; default is every admin's email
```

then restart the API (see "By hand"). Emails sent: "we got your application" (applicant), "new application"
(admins), "welcome, set your password" (on approval), "reset your password" (login page or admin). If an email
fails, the admin screen shows the one-time link so it can be passed on by hand.

## Languages (fi.stakeforall.com)

The public website is served per language by host: `stakeforall.com` in English, `fi.stakeforall.com` in Finnish
(stakeforall-fe/src/i18n/config.ts lists the languages). The member area and admin stay English on either host.

One-time setup for a new language host, e.g. Finnish:

1. Namecheap → Advanced DNS: an **A record** `fi` → `13.49.71.156`.
2. On the server, add the host to the stakeforall.com nginx server blocks (port 80 and 443):
   `server_name stakeforall.com fi.stakeforall.com;`, then `sudo nginx -t && sudo systemctl reload nginx`.
3. Add it to the certificate: `sudo certbot --nginx --expand -d stakeforall.com -d www.stakeforall.com -d fi.stakeforall.com`.

The browser calls `/api` on its own host, so CORS needs no change. The web container reads edited texts
(Admin → Site texts) from `http://api:4000` over the API's Docker network (`stakeforall_default`), so the API
stack must exist before the web container starts.
