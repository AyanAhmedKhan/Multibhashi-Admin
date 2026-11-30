# MultiBhashi Admin Console

The staff console for the whole platform: AI tutor, learners, insights and cost today;
CRM, bookings, finance, trainers, classes, content, B2B and marketing next. The full plan
(architecture, panels, roles, permissions, security practices, roadmap) is in
[`docs/PLAN.md`](docs/PLAN.md).

```
api/   AdonisJS 6 (TypeScript) JSON API under /api   port 3500
web/   React 19 + Vite + Tailwind + shadcn/ui app     port 5175 (proxies /api)
docs/  PLAN.md
.env   shared by api/ (see .env.example)
```

## Run locally

Needs the Docker dev stack (`D:\MultiBhashi\dev-env`: MySQL on 3307, LiveKit on 7880) and
Node 22.

```bash
cd api
npm install
node --env-file=../.env ace migration:run      # console_* tables (tracked in console_api_schema)
node --env-file=../.env ace console:sync-roles # the 13 built-in roles

# Local-only demo data so every page has something to show (ids 5001+, removable):
node --env-file=../.env ace console:dev-schema
node --env-file=../.env ace console:seed-demo  # add --remove to delete it again

npm run dev                                    # API on http://localhost:3500

cd ../web && npm install && npm run dev        # console on http://localhost:5175
```

First Super Admin (prints a one-time setup link where they choose a password; with the
authenticator policy they also scan a QR code):

```bash
cd api && node --env-file=../.env ace console:bootstrap --email=you@company.com --name="Your Name"
```

Everyone else, including a second Super Admin, is invited from **Staff** in the console
(the invite can be emailed, or shared by link, WhatsApp or QR code).

Sign-in codes: without SMTP settings, local dev writes each email (code or invite) as JSON
to `api/tmp/mail/`; the subject starts with the code.

## Tests

```bash
cd api
node --env-file=../.env ace test unit                    # TOTP vectors, masking, password policy, cost model, role invariants
PORT=3510 node --env-file=../.env ace test functional    # end-to-end HTTP flows on the local DB
cd ../web && npx tsc --noEmit -p tsconfig.json && npx vite build
```

The functional tests create and remove their own learner (2001) and `@test.local` staff.
They never touch the shared test learners 1001–1003.

## Deploy (Docker, behind Traefik)

`deploy/docker-compose.yml` runs two containers: `admin-web` (nginx: the built app plus a
same-origin `/api` proxy, routed by Traefik with TLS) and `admin-api` (internal network only).
Fill `deploy/.env.production` from `deploy/.env.production.example`, then:

```bash
docker compose -f deploy/docker-compose.yml build
docker compose -f deploy/docker-compose.yml run --rm admin-api node ace migration:run --force
docker compose -f deploy/docker-compose.yml run --rm admin-api node ace console:sync-roles
docker compose -f deploy/docker-compose.yml run --rm admin-api node ace console:bootstrap --email=… --name="…"
docker compose -f deploy/docker-compose.yml up -d
```

Against a production database every write in the console is real (minutes, AI Pro, memory
erase). The demo/dev commands and the test suite refuse to run against a non-local database.

## Production notes

- Serve `web/dist` and proxy `/api` from the same origin (nginx); `CONSOLE_ORIGINS` must be
  that `https://` origin.
- Give the API its own MySQL user (writes only on the tables listed in PLAN.md §2;
  INSERT/SELECT only on `console_audit_logs`) and point `DB_ANALYTICS_*` at a read replica.
- `APP_KEY` signs sessions, hashes email codes and encrypts authenticator secrets: keep it in
  the secret store; rotating it signs everyone out (and forces authenticator re-enrolment).
- Email (sign-in codes and invites) with Gmail: turn on 2-Step Verification on the Google
  account, create an App Password (Google Account → Security → App passwords), then set
  `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER=<the Gmail
  address>`, `SMTP_PASSWORD=<the 16-character app password>`,
  `MAIL_FROM="MultiBhashi Console <the Gmail address>"`. System health shows whether it
  connects. Until SMTP is set, production uses the authenticator app instead of email codes.
- Run `console:sync-roles` after every deploy that changes `app/rbac/roles.ts`.
- Provider billing (Cost → Quizzes and Full bill, docs/QUIZ_OBSERVABILITY.md): set
  `OPENAI_ADMIN_KEY` and `GCP_BILLING_CREDENTIALS_JSON` + `GCP_BILLING_EXPORT_TABLE` (and the
  attribution ids) in `deploy/.env.production`, then sync daily from the host's crontab:
  `45 21 * * * cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace quiz:sync-provider-usage --days 7 >> /var/log/mb-admin-quiz-sync.log 2>&1`
  (the Hostinger server runs on UTC: 21:45 UTC is 03:15 IST).
  Without them the pages say "not connected" and the quiz figures are estimates.
- Quiz before/after tracking (docs/QUIZ_OBSERVABILITY.md §7): after the deploy that adds it, run
  `node ace quiz:seed-releases` once (the changes made before the release log existed) and
  `node ace quiz:daily-metrics --backfill` once, off-peak: it reads the live answer tables from
  2026-09-01. Then, half an hour after the provider sync, from the host's crontab:
  `15 22 * * * cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace quiz:daily-metrics >> /var/log/mb-admin-quiz-metrics.log 2>&1`
  (03:45 IST).
  Settled days are frozen and never rewritten; `--force` exists only for a definition bug fix.
- Quiz spend alert: hourly, estimates today's quiz AI spend from today's answers × the last week's
  settled ₹ per answer and posts to ntfy once when it passes `QUIZ_SPEND_ALERT_INR` (default 3500),
  or is on course to after 10:00 IST. Set `QUIZ_ALERT_NTFY_TOPIC` (the topic the other alerts use),
  then from the host's crontab:
  `5 * * * * cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace quiz:spend-alert >> /var/log/mb-admin-quiz-spend.log 2>&1`
  `node ace quiz:spend-alert --dry-run` prints the estimate without sending.
- Quiz marking-outage alert: every 10 minutes, reads the Speaking and Writing answers saved in the
  last 30 minutes and posts to ntfy (same topic) once when marking failed on 15% or more of at
  least 50 of them, and once more when it falls back under 7.5% (an outage still open after 6 hours
  lapses, so the next one alerts again). Alerts are published as JSON, so ₹ and other text are safe.
  From the host's crontab:
  `*/10 * * * * cd /opt/multibhashi-admin && docker compose -p multibhashi-admin -f deploy/docker-compose.yml exec -T admin-api node ace quiz:outage-alert >> /var/log/mb-admin-quiz-outage.log 2>&1`
  `node ace quiz:outage-alert --dry-run` prints the last 30 minutes' counts without sending.
- Both alerts hold a MySQL named lock while they run (an overlapping run sends nothing) and record an
  alert in the audit log only once ntfy has it: with `QUIZ_ALERT_NTFY_TOPIC` unset nothing is sent or
  recorded, and the command says what was due.
- `console:dev-schema` and `console:seed-demo` refuse to run unless `NODE_ENV=development`
  and the database is on localhost.
