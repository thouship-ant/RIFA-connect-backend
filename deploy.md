# Deploying the backend

Two processes run from one Docker image: the **API** (HTTP and WebSocket, port 4000) and the **worker** (notifications, reminders, graph copy). Deploy this before the [frontend](https://github.com/thouship-ant/RIFA-connect-frontend).

## 1. What you need

| Service | Version | Notes |
| --- | --- | --- |
| PostgreSQL | 17 (13 or later works) | The system of record. Live updates use `LISTEN/NOTIFY`, so connect directly or through a **session**-mode pooler, not a transaction-mode one. |
| Redis | 7 | One-time codes, rate limits, job queue. Set `maxmemory-policy noeviction`. |
| Neo4j | 5 | Copy of who referred and thanked whom. Can be rebuilt from PostgreSQL. |
| S3-compatible storage | | Bills and photos. A private bucket. |
| SMTP server and SMS gateway | | Sign-in codes and notification email. |
| HTTPS | | Two host names are assumed below: `api.example.com` and `files.example.com`. |

## 2. Settings

Keep these in a `.env.production` file on the server, or in your host's secret store. Never commit it.

```bash
NODE_ENV=production
PORT=4000

DATABASE_URL=postgres://rifa:STRONG_PASSWORD@postgres:5432/rifa
REDIS_URL=redis://redis:6379
NEO4J_URL=bolt://neo4j:7687
NEO4J_USER=neo4j
NEO4J_PASSWORD=STRONG_PASSWORD

S3_ENDPOINT=http://minio:9000                  # how the server reaches storage
S3_PUBLIC_ENDPOINT=https://files.example.com   # how browsers and phones reach it
S3_REGION=us-east-1
S3_BUCKET=rifa
S3_ACCESS_KEY=...
S3_SECRET_KEY=...

JWT_SECRET=                                    # openssl rand -base64 48
WEB_ORIGIN=https://app.example.com             # the web app; comma-separate several

SMTP_URL=smtps://user:password@smtp.example.com:465
MAIL_FROM=RIFA Connect <no-reply@example.com>
SMS_WEBHOOK_URL=https://...                    # receives POST {"to": "+91...", "message": "..."}

# Optional
FCM_SERVICE_ACCOUNT=firebase-service-account.json   # Android push; path relative to /app
FX_URL=https://open.er-api.com/v6/latest            # exchange rates
```

- **Leave `OTP_DEV_ECHO` and `TEST_OTP_ACCOUNTS` out.** They are for development; production ignores them.
- The API refuses to start with a `JWT_SECRET` shorter than 32 characters or the example value.
- Without `SMS_WEBHOOK_URL`, people signing in with a mobile number **get no code**. Without `SMTP_URL`, email codes are not sent.
- Changing `JWT_SECRET` signs everyone out.

**Using AWS S3 instead of MinIO:** leave `S3_ENDPOINT` and `S3_PUBLIC_ENDPOINT` empty, set `S3_REGION`, keep the bucket private, and give it a CORS rule so the web app can upload:

```json
[{ "AllowedOrigins": ["https://app.example.com"], "AllowedMethods": ["GET", "PUT"], "AllowedHeaders": ["content-type"] }]
```

## 3. Option A: one server with Docker Compose

Point `api.example.com` and `files.example.com` at the server and open ports 80 and 443. Create these two files beside `.env.production`. Do **not** use `docker-compose.yml` here: it is for development and has well-known passwords.

`docker-compose.prod.yml`

```yaml
name: rifa-prod
services:
  api:
    build: .
    env_file: .env.production
    restart: unless-stopped
    depends_on: [postgres, redis, neo4j, minio]
  worker:
    build: .
    command: node dist/worker.js
    env_file: .env.production
    restart: unless-stopped
    depends_on: [api]
  postgres:
    image: postgres:17
    environment: { POSTGRES_USER: rifa, POSTGRES_PASSWORD: "${POSTGRES_PASSWORD}", POSTGRES_DB: rifa }
    volumes: [pgdata:/var/lib/postgresql/data]
    restart: unless-stopped
  redis:
    image: redis:7-alpine
    command: redis-server --appendonly yes --maxmemory-policy noeviction
    volumes: [redisdata:/data]
    restart: unless-stopped
  neo4j:
    image: neo4j:5-community
    environment: { NEO4J_AUTH: "neo4j/${NEO4J_PASSWORD}" }
    volumes: [neo4jdata:/data]
    restart: unless-stopped
  minio:
    image: pgsty/minio:RELEASE.2026-08-04T00-00-00Z
    command: server /data
    environment: { MINIO_ROOT_USER: "${S3_ACCESS_KEY}", MINIO_ROOT_PASSWORD: "${S3_SECRET_KEY}" }
    volumes: [miniodata:/data]
    restart: unless-stopped
  minio-init:
    image: pgsty/mc:latest
    depends_on: [minio]
    environment: { USER: "${S3_ACCESS_KEY}", PASS: "${S3_SECRET_KEY}" }
    entrypoint: >
      /bin/sh -c "until mc alias set local http://minio:9000 $$USER $$PASS; do sleep 1; done; mc mb --ignore-existing local/rifa"
  proxy:
    image: caddy:2
    ports: ["80:80", "443:443"]
    volumes: [./Caddyfile:/etc/caddy/Caddyfile:ro, caddydata:/data]
    restart: unless-stopped
volumes: { pgdata: {}, redisdata: {}, neo4jdata: {}, miniodata: {}, caddydata: {} }
```

`Caddyfile` (Caddy gets certificates and passes WebSockets through by itself)

```
api.example.com {
    reverse_proxy api:4000
}
files.example.com {
    reverse_proxy minio:9000
}
```

Add `POSTGRES_PASSWORD` to `.env.production` (the same value as in `DATABASE_URL`), then start:

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
```

## 3. Option B: a container platform and managed services

```bash
docker build -t rifa-backend .
docker run --env-file .env.production -p 4000:4000 rifa-backend                      # API
docker run --env-file .env.production rifa-backend node dist/worker.js               # worker
```

- Terminate HTTPS in front of the API and **allow WebSocket upgrades on `/ws`**. Allow idle connections of at least 60 seconds; the server pings every 25.
- The API trusts one proxy hop for the caller's address, which the rate limits use. With more than one proxy in front, change `trust proxy` in `src/main.ts`.
- Health check: `GET /health` returns `{"ok":true}` when the database answers.
- Several API instances are fine. Run **one** worker.
- Database migrations run automatically when the API starts.
- For push, mount the Firebase file into both containers at `/app/firebase-service-account.json`.

## 4. Create the first administrator

`npm run seed` is demo data and refuses to run in production. Save this as `first-admin.sql`:

```sql
WITH admin AS (
  INSERT INTO members (name, mobile, email, is_system_admin)
  VALUES (:'name', :'mobile', :'email', true) RETURNING id
), circle AS (
  INSERT INTO circles (name) VALUES (:'circle') RETURNING id
), joined AS (
  INSERT INTO circle_members (circle_id, member_id, role, status, joined_at)
  SELECT circle.id, admin.id, 'admin', 'active', now() FROM admin, circle RETURNING circle_id, member_id
)
INSERT INTO graph_events (kind, circle_id, entity_id) SELECT 'membership', circle_id, member_id FROM joined;
```

Run it **once**, after the API has started for the first time:

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T postgres \
  psql -U rifa -d rifa -v ON_ERROR_STOP=1 \
  -v name='Your Name' -v mobile='+91XXXXXXXXXX' -v email='you@example.com' -v circle='Your Circle' < first-admin.sql
```

With a managed database, use `psql "$DATABASE_URL" -v ... -f first-admin.sql`. The mobile number must be in international format.

That account can sign in, create circles, and invite members and further admins from the web app.

## 5. Check it works

1. `curl https://api.example.com/health` returns `{"ok":true}`.
2. Sign in from the web app and receive the code by SMS or email.
3. Open the app in two browsers and send a referral; it should appear in the other without a reload.
4. Attach a bill to a Thanksgiving note and open it again. This checks `S3_PUBLIC_ENDPOINT`.
5. `docker compose ... logs worker` shows no errors.

Do not run `npm run test:e2e` against production: it adds records.

## 6. Backups

Back up PostgreSQL and the file storage daily, and test a restore.

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T postgres pg_dump -U rifa -Fc rifa > rifa-$(date +%F).dump
docker run --rm -v rifa-prod_miniodata:/files:ro -v "$PWD":/backup alpine tar czf /backup/files-$(date +%F).tar.gz -C /files .
```

Neo4j needs no backup. To rebuild it: `docker compose ... exec worker node dist/rebuild-graph.js`.

## 7. Updating

Take a database backup, then:

```bash
git pull
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
```

Migrations only go forward. To go back past one, restore the backup and run the earlier version.

If `packages/shared` changed, redeploy the frontend too.

## Before going live

- The specification's performance target (95% of calls within 500 ms with 500 users) has **not been load tested**.
- Exchange rates come from a free service that requires the credit link already shown in the apps. Check its terms suit your use.
