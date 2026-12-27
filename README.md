# RIFA Connect: backend

NestJS API and background worker for Referrals and Thanksgiving notes. The web and Android apps are in the separate frontend repository.

PostgreSQL is the system of record. Redis holds one-time codes, rate limits and the job queue. Neo4j holds a copy of who referred and thanked whom. Bills and photos go to S3-compatible storage through short-lived signed links.

## Run it locally

Needs Node 24 and Docker.

```bash
npm install
cp .env.example .env        # skip if .env exists
npm run infra               # databases, file storage, test mailbox
npm run seed                # demo circle and members
npm start                   # terminal 1, http://localhost:4000
npm run worker              # terminal 2: notifications, reminders, graph
```

Demo sign-ins: `admin@rifa.local` (circle and system admin), `aisha@rifa.local`, `bilal@rifa.local`, `chitra@rifa.local`. With `OTP_DEV_ECHO=true` the code is returned to the sign-in screen. Sent email appears at http://localhost:8025.

Ports are offset to avoid clashes: PostgreSQL 5433, Redis 6380, file storage 9002 (console 9003).

For a phone on Wi-Fi, set `HOST=0.0.0.0` (on a trusted network only, since demo mode shows sign-in codes) and put your computer's address in `S3_PUBLIC_ENDPOINT`.

For Android push, set `FCM_SERVICE_ACCOUNT` to a Firebase service account file for the worker.

## Shared contract

`packages/shared` holds the types, validation rules and API client. This repository owns it; the frontend keeps a copy. After changing it, run `npm run sync:shared` in the frontend and commit both.

## Checks

```bash
npm run typecheck
npm run test:e2e            # needs the seeded API running with OTP_DEV_ECHO=true
```

The test covers the specification's core flow and the access rules. It adds records to the database, so run it only on a development database.

`npm run rebuild-graph` rebuilds Neo4j from PostgreSQL.

## Before production

- Set `NODE_ENV=production`, a long random `JWT_SECRET`, new database and storage passwords, and leave `OTP_DEV_ECHO` unset.
- Put the API behind an HTTPS proxy. Use encrypted disks or managed encrypted services for PostgreSQL and file storage.
- Set `SMTP_URL` and `SMS_WEBHOOK_URL`. Without a gateway, mobile sign-in codes are not delivered.
- Schedule backups (`docker compose --profile backup up -d` is a starting point) and test a restore.
- Load test against the target: 95% of calls within 500 ms with 500 users.

## Decisions assumed

The specification left these open. Change them if they are wrong.

| Question | Assumed |
| --- | --- |
| Reward for referrer or spender | Recognition only |
| One circle or several | Several, each with its own admins |
| Who sees amounts | Sender, recipients and circle admins (TG-08) |
| Hosting | Docker; cloud or own servers |

## Not done yet

- Files uploaded but never attached to a note are not cleaned up.
