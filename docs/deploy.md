# Deployment

Each adopting agency chooses its own host. Nothing in the runtime imports a hosted-vendor SDK. `vercel.json` is an optional cron example for a host that reads that file. A Singapore region is a data-residency preference, not a conclusion that hosting there satisfies the PDPA. This page is not legal advice.

This is the operator checklist for a production deployment. The fictional Harbourlight values in `.env.example` are placeholders. Generate secrets, migrate, and then start the app. The app image does not migrate on startup.

## Secrets

Production refuses to boot when any of these is missing, shorter than 32 bytes, or one of the published example values:

- `AUTH_SECRET`
- `CRON_SECRET`
- `FIELD_ENCRYPTION_KEY`
- `TOTP_ENCRYPTION_KEY` (required, and it must differ from the field encryption key)

```bash
npm run secrets:generate
```

Put the output in the host's secret store. Do not commit it. `FIELD_ENCRYPTION_KEY` encrypts passport, FIN, NRIC, and medical values. Losing it makes those rows unreadable. `npm run secrets:reencrypt` rewrites stored values after a key rotation. See [secrets.md](secrets.md).

## Database

Run migrations as their own step, before the new app version serves traffic:

```bash
npx prisma migrate deploy
```

Docker Compose already does this in the `migrate` service. The app container waits for that service. It does not run `prisma migrate` itself. A failed migration should leave the previous app version running.

Take a database backup before `migrate deploy`. In production the retention job deletes personal data unless `RETENTION_ENFORCE=false`. It deletes expired sessions even on a dry run. Backups are the way back. This repository does not ship a backup schedule. Use the database host's backups and test a restore.

## Object storage

Documents and portraits go to S3-compatible storage (`S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`).

- Turn on Block Public Access for the bucket.
- Do not add a public-read policy.
- Set default encryption. `S3_SSE` defaults to `AES256`. Use `aws:kms` with `S3_KMS_KEY_ID` when the host requires a customer key.
- The app serves files through authenticated routes. A download token is sent in the Authorization header, and responses set `Referrer-Policy: no-referrer`. A public bucket bypasses that.
- JPEG, PNG, and WebP uploads are re-encoded before they are stored. EXIF orientation is applied, then metadata is dropped. Images already in the bucket keep their original metadata until `npm run images:strip-metadata` is run. It prints a dry-run report. Pass `--apply` only after that report looks right. Do not point it at a database you have not backed up.

Local Compose uses MinIO on `127.0.0.1` only. That is not the production bucket.

## Sessions and client IP

See [auth.md](auth.md). Defaults:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SESSION_ABSOLUTE_HOURS` | 168 | Absolute lifetime. Clamped to 1–168 hours. |
| `SESSION_IDLE_STAFF_MINUTES` | 30 | Admin and staff idle timeout. Clamped to 5–120. |
| `SESSION_IDLE_PORTAL_MINUTES` | 720 | Employer and helper idle timeout. Clamped to 30–1440. |
| `SESSION_REVOKED_RETENTION_HOURS` | 24 | How long a revoked session row is kept. |

`TRUSTED_PROXY_HOPS` defaults to `0`. That means no proxy is trusted: `X-Forwarded-For` is ignored, and the client address is the socket address, or `unknown` when the process cannot see one. The first time a request still sends `X-Forwarded-For` while the hop count is 0, the process logs one warning. Set the hop count to the number of proxies you operate that append to `X-Forwarded-For`. The client is that many entries from the right. A list shorter than the hop count, or a value that is not an IPv4 or IPv6 address, is `unknown` so a caller cannot choose the address used for lockout and audit. Set `CLIENT_IP_HEADER` when the platform puts the client address in its own header. A wrong hop count still lets a caller pick that address.

## Lockout counters

`RATE_LIMIT_DRIVER` defaults to `memory`, which is per process. More than one app instance needs `upstash` (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`) or `redis` (`REDIS_URL`). Otherwise each instance keeps its own sign-in failure count.

## AI providers

`AI_ALLOWED_PROVIDERS` defaults to OpenAI when unset. Set `none` or leave it empty to allow no provider. Unknown ids are rejected at call time. `AI_MARKETING_PROVIDERS` and the other feature lists only run providers that are also on that allowlist. A configured key for a provider that is not allowlisted is not used.

Built-in default model names are allowed. Set `AI_ALLOWED_MODELS` before using any other model id. `AZURE_OPENAI_BASE_URL` and `AI_CUSTOM_BASE_URL` are refused unless the same URL is in `AI_ALLOWED_BASE_URLS`. Only `https` URLs are accepted, plus `http` on `localhost` or `127.0.0.1`. The fixed OpenAI-compatible hosts (xAI, Mistral, Groq, DeepSeek, OpenRouter) are not overridden from the environment.

`AI_PII_MINIMISATION` stays on unless it is `false`. It redacts emails, E.164 numbers, local phone numbers for Singapore, Malaysia, Indonesia, the Philippines, Myanmar, India, and Sri Lanka, and passport or national-ID patterns before a prompt is sent.

## Staff assignment

`STAFF_ASSIGNMENT_REQUIRED` is on when it is unset. `false`, `0`, or `off` turns the gate off and logs `access.assignment_opt_out` once. While the gate is on, a staff account can reveal a helper's passport, FIN, or medical notes, and can download that helper's documents, only after an administrator assigns the helper. Household NRIC is allowed only when that staff member is assigned to a helper who is shortlisted, interviewing, or matched with the household. Administrators are not limited by assignment. Desk lists are not filtered by assignment.

## Billing approvals

Invoice issue, void, and reopen, payment recording, and a fee change on a contract that already has an issued or paid invoice need a second person. Defaults:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BILLING_APPROVAL_THRESHOLD_CENTS` | unset | Every gated amount needs approval. A positive integer skips approval only when the amount is strictly below it. |
| `BILLING_APPROVAL_TTL_HOURS` | 72 | Pending rows expire. Values outside 1–336 fall back to 72. |
| `BILLING_MAKER_CHECKER_BREAK_GLASS` | false | `true`, `1`, or `on` lets one person apply a new gated change. Each use writes an audit row and a warning log. Leave it off when two people can sign in. |

`npx prisma migrate deploy` adds `BillingApproval`. It does not rewrite invoices or payments already on file. The next issue, void, reopen, payment, or gated fee change after deploy waits for approval. A deployment with one admin has to set the break-glass flag on purpose. Staff checkers still need an assignment to a helper linked to that household. See [billing-approvals.md](billing-approvals.md).

## Bot protection and jobs

`BOT_PROTECTION` defaults to `turnstile` in production when it is unset. `off`, `false`, or `0` opts out and logs `bot.protection_off`. Development stays off when it is unset. A selected provider fails closed when its secret or the form token is missing. A missing secret logs `bot.protection_unconfigured` at startup and does not exit. Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, or `HCAPTCHA_SITE_KEY` and `HCAPTCHA_SECRET_KEY`, before public forms should succeed.

Password reset by email stays off in production until a delivering mailer is configured. Set `EMAIL_DRIVER=smtp` with `SMTP_HOST`, `SMTP_PORT`, and `EMAIL_FROM`, or use the existing Resend or SES settings. The process logs a warning and keeps running when none of those is set. Do not set `PASSWORD_RESET_ALLOW_CONSOLE` on a real deployment: the console driver does not deliver mail. Apply `npx prisma migrate deploy` before serving traffic so the `PasswordResetToken` table exists. Set `TRUSTED_PROXY_HOPS` so the per-IP reset limit is not one shared `unknown` bucket, and set `RATE_LIMIT_DRIVER` to `redis` or `upstash` when more than one process serves the app. `PASSWORD_RESET_MINUTES` defaults to 30.

`SECURITY_ALERTS` is on unless it is `off`, `false`, or `0`. The opt-out logs `security.alerts_off`. Without `ALERT_WEBHOOK_URL`, production logs `security.alerts_local_only` and keeps the local anomaly log. It does not exit.

In production the retention job enforces when `RETENTION_ENFORCE` is unset. Set `RETENTION_ENFORCE=false` for a dry run. That logs a warning at startup and on every run, and skips deletion and anonymisation. Outside production the job stays a dry run unless `RETENTION_ENFORCE=true`. Run a dry run and read the counts before the first enforced run. `RETENTION_MAX_DELETE_PER_RUN` (default 500) aborts an enforced run that would change more rows than that. Raise it only after the dry-run total is expected. `RETENTION_PURGE_AUDIT` defaults to false. Expired and revoked sessions are deleted on every run, including a dry run. See [retention.md](retention.md).

`REMINDERS_SEND` defaults to false. The reminder cron lists work and does not send mail until this is `true`.

Both jobs are `GET` routes that require `Authorization: Bearer $CRON_SECRET`. `vercel.json` schedules reminders at 01:00 UTC and retention at 01:30 UTC. Another host must call those routes itself.

## Figures an operator must verify

The MOM catalog in `config/mom-rules.ts` is flagged `verify against current MOM guidance`. Each rule carries `verifiedOn` and a source URL. `MOM_RULE_STALE_DAYS` defaults to 90. Public holidays for 2027 include lunar dates that must be re-checked when they are gazetted. See [mom-rules.md](mom-rules.md).

PDPA windows in `lib/privacy/policy.ts` (`HL-PDPA-2026-11`) are product defaults, not legal advice:

| Records | Window |
| --- | --- |
| Enquiries | 365 days |
| Rejected or withdrawn applications | 180 days |
| Active applications | 2 years |
| Deployed placements | 5 years |
| Audit log | 2 years |
| Unconfirmed accounts | 14 days |
| Service contracts, invoices, and payments | 6 years (`RETENTION_FINANCIAL_YEARS`) |

Confirm them against the agency's own retention schedule and current PDPC guidance before the first enforced run. In production, leave `RETENTION_ENFORCE` unset only after that review. `RETENTION_ENFORCE=false` opts out.

## Choosing a host

The process inside the container binds to `0.0.0.0` and `PORT` (default 3000). The Compose file publishes that port on `127.0.0.1` only. Postgres is not published. MinIO is published on `127.0.0.1`. There is no Redis service in this file. Put a reverse proxy on the host if the app should be reachable beyond the machine. The runtime image defaults to `NODE_ENV=production`. The slim runtime image does not include the Prisma CLI. Run `npm run migrate` where the CLI is installed, or use the image target `migrate`. Prefer a Singapore region (`ap-southeast-1`, or the host's Singapore / `sin` region) for Postgres, the bucket, Redis, and the app.

## Docker Compose on a VPS

`docker-compose.yml` starts Postgres, MinIO, a one-shot migrate, and the app. For a VPS:

1. Put the generated secrets in a file the compose project reads, or in the host secret store and inject them as environment variables. Do not commit that file.
2. `docker compose build` and `docker compose run --rm migrate` (the compose `migrate` service uses the image's migrate target). Start the app only after migrate exits 0.
3. Postgres is the `db` service. Point the app's `DATABASE_URL` at it over the compose network.
4. For a single container, the in-memory rate limiter is enough. For several app containers, set `RATE_LIMIT_DRIVER=redis` and add a Redis service, or point at Upstash.
5. MinIO in the compose file is a private bucket on `127.0.0.1`. On a VPS, keep it off the public internet. Block public access in the bucket policy. Set `S3_ENDPOINT` to the internal MinIO URL and `S3_FORCE_PATH_STYLE=true`.
6. Cron on the VPS, for example:

```cron
0 1 * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://agency.example/api/cron/reminders
30 1 * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://agency.example/api/cron/retention
```

7. Behind nginx or Caddy, set `TRUSTED_PROXY_HOPS=1`. If the proxy sets `X-Real-IP`, you can set `CLIENT_IP_HEADER=x-real-ip` instead.
8. Place the VPS in Singapore when the agency wants the data to stay there.

## Railway

1. Store the output of `npm run secrets:generate` in Railway variables (the project secret store). Do not print them in build logs.
2. Add a Postgres plugin. Set `DATABASE_URL` from it. Run `npm run migrate` as a one-off command, or a release command, separate from the web process.
3. Add Redis, or use Upstash and `RATE_LIMIT_DRIVER=upstash`.
4. Create a private bucket (Railway bucket, or any S3-compatible bucket) with public access blocked. Set the `S3_*` variables. Use `S3_SSE=AES256`.
5. Railway cron, or an external cron, calls the two routes with `Authorization: Bearer $CRON_SECRET`.
6. Railway's edge is one proxy hop. Set `TRUSTED_PROXY_HOPS=1`.
7. Choose the Southeast Asia region.

## Render

1. Store the generated secrets in the Render service's environment as secret variables.
2. Create a Render Postgres instance. Set `DATABASE_URL`. Add a pre-deploy command of `npm run migrate` so migrate finishes before the new instance receives traffic. The web process itself does not migrate.
3. Use Render Key Value (Redis) with `RATE_LIMIT_DRIVER=redis`, or Upstash.
4. Create a private bucket (Render or any S3-compatible store) and block public access. Set `STORAGE_DRIVER=s3` and the `S3_*` variables.
5. Render cron jobs call `GET /api/cron/reminders` and `GET /api/cron/retention` with the bearer secret. Bind the web service to `0.0.0.0:$PORT` (the image already does).
6. Render's proxy is one hop. Set `TRUSTED_PROXY_HOPS=1`.
7. Choose the Singapore region.

## Fly.io

1. Set the generated secrets with `fly secrets set` (Fly's secret store). Do not put them in `fly.toml`.
2. Create a Postgres cluster (`fly mpg` or another Postgres you operate). Set `DATABASE_URL`. Run the image's `migrate` target as a one-off machine before shifting traffic. The slim app image does not include the Prisma CLI, and the request process does not migrate.
3. Attach Upstash (`RATE_LIMIT_DRIVER=upstash`) or a Redis you operate.
4. Create a private Tigris or other S3-compatible bucket. Block public access. Set `S3_ENDPOINT` if the store is not AWS, and `S3_SSE=AES256`.
5. Schedule two Fly machines, or an external cron, for the reminder and retention routes. Send `Authorization: Bearer $CRON_SECRET`.
6. Fly puts the client address in `Fly-Client-IP`. Set `CLIENT_IP_HEADER=fly-client-ip`.
7. Choose the `sin` region.

## AWS (ECS or App Runner, RDS, S3)

1. Store the generated secrets in AWS Secrets Manager or SSM Parameter Store. Inject them into the task or the App Runner service. Do not put them in the task definition as plain text in git.
2. RDS for PostgreSQL in `ap-southeast-1`. Set `DATABASE_URL`. Run `npm run migrate` as a one-off ECS task or a pipeline step. The app container does not migrate on start. The image's `migrate` target is that step.
3. ElastiCache for Redis (`RATE_LIMIT_DRIVER=redis` and `REDIS_URL`) or Upstash.
4. One S3 bucket in `ap-southeast-1`. Block all public access. Default encryption SSE-S3 or SSE-KMS. `STORAGE_DRIVER=s3`, `S3_REGION=ap-southeast-1`, `S3_SSE=AES256` or `aws:kms`. Leave `S3_ENDPOINT` empty.
5. EventBridge Scheduler or a small cron task calls the two HTTPS routes with `Authorization: Bearer $CRON_SECRET`.
6. Behind an Application Load Balancer, set `TRUSTED_PROXY_HOPS=1`. Behind CloudFront and then an ALB, set `TRUSTED_PROXY_HOPS=2`. App Runner on its own is one hop (`TRUSTED_PROXY_HOPS=1`).
7. Run the task, the database, and the bucket in `ap-southeast-1`.
