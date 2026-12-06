# Changelog

## Unreleased

- Invoice issue, void, and reopen, payment recording, and a fee change on a contract that already has an issued or paid invoice wait for a second person. The maker cannot approve their own request. The checker needs `billing:approve` and, for staff, a helper linked to that household. The approved details must match the stored hash. Pending requests expire after `BILLING_APPROVAL_TTL_HOURS` (default 72). `BILLING_APPROVAL_THRESHOLD_CENTS` is unset, so every gated amount needs approval. `BILLING_MAKER_CHECKER_BREAK_GLASS` is off. See [docs/billing-approvals.md](docs/billing-approvals.md). Existing invoices and payments are not backfilled.
- Self-service password reset at `/forgot-password` and `/reset-password`. The link is 32 random bytes in the URL fragment, stored only as a SHA-256 hash, single-use, and 30 minutes (`PASSWORD_RESET_MINUTES`). A new link invalidates older ones. The request answer does not say whether the account exists. Limits are per IP and per HMAC of the address. Accounts with an authenticator must present a TOTP or recovery code. Reset does not turn MFA off. Success revokes every session and writes `auth.password_reset` with an email digest. Production leaves the feature off, with a startup warning and no crash, until SMTP, Resend, or SES can deliver. An administrator can email a link to another staff account and cannot email one to themselves.
- Portrait and other image uploads are re-encoded with sharp before they are stored. EXIF orientation is applied to the pixels, then EXIF, XMP, IPTC, ICC profiles, and embedded thumbnails are dropped. Only JPEG, PNG, and WebP that sharp can decode are accepted, with a pixel cap. `npm run images:strip-metadata` rewrites images already in storage. It is a dry run unless `--apply` is passed.
- In production the retention job enforces unless `RETENTION_ENFORCE=false`. That opt-out logs a warning at startup and on each run. `RETENTION_MAX_DELETE_PER_RUN` (default 500) aborts a run that would change more rows. Open placements, active contracts, and issued invoices are kept. There is no separate legal-hold column.
- `TRUSTED_PROXY_HOPS` is the number of proxies that append to `X-Forwarded-For`. The client is that many entries from the right. `0` ignores the header and uses the socket address, or `unknown`. A short list or a value that is not an IP is `unknown`. Seeing the header while the hop count is 0 logs one warning.
- Authenticator checks have a per-user limit (`MFA_USER_LIMIT`, default 10 per `MFA_USER_WINDOW_MINUTES`, default 15) in addition to the per-user-and-IP limit. Failed authenticator and recovery codes count toward the sign-in lockout. A successful code clears it. Lockouts are audited. A locked sign-in still returns the generic email-or-password error.
- Removed the `@types/bcryptjs` stub. bcryptjs 3 ships its own types.
- Document download tokens are returned in the JSON body and sent as `Authorization: Bearer`. A token in the query string is rejected and is not copied into the response or the audit row. Download responses send `Referrer-Policy: no-referrer`.
- JSON-LD serialisation escapes `<`, `>`, and `&` so a value cannot close the script tag.
- Failed sign-in audit rows store an HMAC digest of the address (`emailDigest`, purpose `login-attempt`) instead of the address. The same address matches until `AUTH_SECRET` rotates.
- Production defaults `BOT_PROTECTION` to Turnstile when it is unset. `off`, `false`, or `0` opts out and logs a warning. A missing provider secret fails closed and logs `bot.protection_unconfigured` without exiting. `SECURITY_ALERTS` is on unless `off`, `false`, or `0`. Production without `ALERT_WEBHOOK_URL` logs that alerts stay local and does not exit. End-to-end tests set `BOT_PROTECTION=off`.
- The production image and Compose file default `NODE_ENV` to `production`. The app port is published on `127.0.0.1` only. Postgres stays on the Compose network. MinIO stays on `127.0.0.1`. `BCRYPT_COST` in Compose defaults to 12. A local demo sets `NODE_ENV=development` and `BCRYPT_COST=4`. Production still refuses missing or published secrets.
- Contract fee checks, invoice totals, invoice status changes, and payment recording run in a serializable transaction that locks the contract or invoice row. A serialization failure is retried. Audit rows are still written after the billing transaction commits. A helper agency-fee row is a per-submission cap, not a shared balance, and is unchanged.
- AI calls use `AI_ALLOWED_PROVIDERS`. Unset means OpenAI only. `none` or an empty value allows no provider. Unknown provider ids are rejected. Feature lists are intersected with the allowlist instead of falling through to every configured host. `azure` and `custom` base URLs must be listed in `AI_ALLOWED_BASE_URLS` and must be `https`, or `http` only for localhost. Built-in default model names stay allowed. Any other model must be named in `AI_ALLOWED_MODELS`. PII minimisation also redacts E.164 numbers, local phone formats for SG, MY, ID, PH, MM, IN, and LK, Malaysian NRIC, Aadhaar, and Sri Lankan NIC.
- Staff assignment is on unless `STAFF_ASSIGNMENT_REQUIRED` is `false`, `0`, or `off`. The opt-out logs `access.assignment_opt_out` once. Admins still open every file. Unassigned staff are refused helper sensitive fields, helper documents, and household NRIC. Household NRIC also requires an assignment to a helper linked to that household. The demo seed assigns the demo staff account to the seeded helpers.
- MOM catalog entries now carry `verifiedOn` (2026-11-28) and a source URL, and still say verify against current MOM guidance. Added renewal age, medical sub-limits and co-payment, levy (integer cents), rest-day minimum, six-monthly medical examination, the SIP arrival-day refusal, and the helper agency-fee cap. A recorded helper fee above the cap is refused.
- Service contracts, invoices, and payment records are kept for 6 years by default (`RETENTION_FINANCIAL_YEARS`), then the retention job anonymises personal text when enforcement is on. Amounts stay. A dry run only counts. Expired sessions are still deleted on a dry run. In production, enforcement is the default.
- Deployment notes stay host-neutral and add short recipes for Docker Compose, Railway, Render, Fly.io, and AWS. See [docs/deploy.md](docs/deploy.md).

## 0.6.0 — 2026-11-28

### Added

- Idle timeout beside the absolute session lifetime. Staff and admin default to 30 minutes (`SESSION_IDLE_STAFF_MINUTES`, clamped 5–120). Employers and helpers default to 12 hours (`SESSION_IDLE_PORTAL_MINUTES`, clamped 30–1440). `SESSION_ABSOLUTE_HOURS` stays capped at 7 days. An idle session is revoked and audited as `auth.session_idle`.
- The retention job deletes expired sessions on every run, including a personal-data dry run, and deletes revoked sessions after `SESSION_REVOKED_RETENTION_HOURS` (default 24).
- Staff service contracts, invoices, and payment records. Amounts are integer cents in SGD. Card numbers are rejected. There is no payment processor. Routes require `billing:manage`.
- OpenAPI catalogue at `GET /api/staff/openapi` and `/dashboard/api`, refused to anyone who is not staff. A unit test fails when the catalogue drifts from the route files.
- Locale switch for public chrome, the home page, the helper application title, and the helper portal. Locales are English, Chinese, Malay, Indonesian, Tagalog, Burmese, and Tamil. Tamil is a structure-only catalogue. Missing strings fall back to English. Legal and MOM copy stays in English.
- Helper portal shows status, the next step, interviews without employer contact details, document review state without file names, and consent. Upload choices follow the kinds the helper is allowed to send.
- Playwright runs axe on the public pages for WCAG 2.0 and 2.1 A and AA.
- `docs/deploy.md` and `docs/multi-tenancy.md`. The multi-tenancy note is a design only.

### Changed

- Small text that used the brand accent now uses `--brass-ink` (`#6f3b12`) so it clears WCAG AA on the paper background. The accent token `--brass` is unchanged.
- The fictional Harbourlight deployment publishes no EmploymentAgency JSON-LD. A configured agency omits placeholder phone, email, address, and licence values. Open Graph no longer says that demonstration data is fictional on every deployment.
- Focus-visible outlines are 3px.
- Re-seeding clears reminder opt-ins and delivery rows, so the demo starts with every reminder type off.
- Audit rows store `actorRef`, an immutable copy of the actor id inside the hash. Deleting an account still clears the `actorId` foreign key and no longer breaks chain verification.

## 0.5.0 — 2026-11-28

### Security

- Production refuses to boot when `AUTH_SECRET`, `CRON_SECRET`, or a field encryption key is missing, shorter than 32 bytes, or one of the published example values. `TOTP_ENCRYPTION_KEY` is required in production and must differ from the field keys. `npm run secrets:generate` prints a fresh set. Docker Compose no longer interpolates those published defaults. A dev-only init container writes random secrets, and the app loads them only when `NODE_ENV` is not production.
- Client IP comes from one helper. With `TRUSTED_PROXY_HOPS` at 0 it uses the rightmost `X-Forwarded-For` address. Set `CLIENT_IP_HEADER` when the platform puts the client address in its own header.
- The public helper application no longer accepts staff fields (`internalNotes`, `medicalFitStatus`). New employer and helper accounts stay unsigned-in until they open a single-use email link. The acknowledgement is the same for a new address and an existing one. Unconfirmed accounts older than 14 days are removed by the retention job. Public forms include a honeypot. Turnstile or hCaptcha runs only when `BOT_PROTECTION` names that provider.
- Public portraits are served only after a staff member approves them. Uploads are rejected from `Content-Length` before the body is buffered, and each helper has a cap per file and per kind.
- Session cookies, document links, unsubscribe links, reminder recipient hashes, and email confirmation tokens use HKDF purpose keys. Field ciphertext records a key id so a keyring can decrypt older rows. `npm run secrets:reencrypt` rewrites stored values to the active key. Recovery codes issued after this release stay valid when `AUTH_SECRET` rotates. They are tied to the field key id in the hash.
- GitHub Actions are pinned to commit SHAs. The gitleaks download is checked against a checksum. CI runs `npm audit --omit=dev --audit-level=high`, a Trivy image scan, and a CycloneDX SBOM. The app image is multi-stage, runs as `node`, upgrades Debian security packages at build, omits the npm CLI and the Prisma CLI, and does not migrate on start. `Strict-Transport-Security` is set when `APP_URL` is `https`. MinIO is published on `127.0.0.1` only.
- An administrator can reset another staff member's authenticator after entering their own password and current code. That revokes the target's sessions and requires enrolment again. Sign-in no longer sleeps inside the request: after five failures the next attempt is `429` with `Retry-After`. Authenticator guesses are counted per user and IP.
- Complete redaction for a helper profile and a household. Personal fields, draft text, match explanations, and outcome notes are cleared. Match scores and placement category codes stay for the fairness audit. A failed object-store delete is queued and retried.
- Subject-access download after a password check, and consent withdrawal for photo, marketing, and AI processing. Staff reveals and downloads require a reason and stay inside hourly and daily quotas. The audit log is a hash chain.

### Added

- AI cost in micro-dollars, a placeholder price table, and an atomic daily reservation for the global cap, a per-user cap, and a per-feature cap. Candidate embeddings are cached by content hash and model. Employer text is embedded once per ranking.
- Prompts wrap every untrusted field and use a candidate code instead of a full name. PII minimisation is on unless `AI_PII_MINIMISATION=false`. Marketing compliance flags contact details and unapproved claims.
- A PDPA incident-response runbook. The legal timings in that note must be checked against current PDPC guidance.

### Changed

- Zod is `^4.6.6`.
- Existing session cookies stop working, because the session MAC key changed. Outstanding document links expire within five minutes. Pre-release recovery codes still match until `AUTH_SECRET` itself changes. New confirmation links are required before a newly registered employer or helper can sign in. Photos already in storage stay off the public gallery until staff approve them.
- AI processing consent defaults to off for new applications. Seeded demo profiles opt in so a configured provider can still be exercised. Retention stays a dry run unless `RETENTION_ENFORCE=true`.

## 0.4.0 — 2026-11-26

### Added

- Reminder email with a pluggable driver: `console` (default), SMTP, Resend, or Amazon SES. The cron stays a dry run unless `REMINDERS_SEND=true`. A reminder type must be opted in, or that one reminder approved, before a row is eligible. Each send is stored once per reminder, recipient, and due date. Recipients can unsubscribe with a signed link. The job is rate-limited and audit-logged. Addresses and message text are not logged.
- Singapore public holidays for 2025, 2026, and 2027, transcribed from the MOM public holidays page on 2026-11-26, including the Mondays MOM lists when a holiday falls on Sunday. Staff can add or suppress a date. 2027 lunar dates must be re-checked when they are gazetted.
- An admin and staff MOM rules page. It lists every catalog value, the MOM source, and the last verified date. Values older than `MOM_RULE_STALE_DAYS` (default 90) are marked stale on that page and on the staff desk. An admin can mark a rule re-verified or save an override with a source URL and a note. The catalog numbers were not changed.
- Placement outcomes at 1, 3, and 6 months, or when a placement ends. Staff record duration, completion, a reason category, employer and helper satisfaction, and a staff-only note. Outcomes feed weight suggestions. The suggestion shows its evidence count and is not applied until staff save it. The fairness audit groups outcomes by nationality and warns when a group has fewer than five rows.
- Playwright coverage for the public site, helper application, employer registration, staff TOTP setup, matching, interview request, MOM pack PDF, reminder dry run, rules review, and outcome capture. CI runs it against Postgres, a production build, and MinIO.

### Security

- Existing session revocation, `style-src-attr 'none'`, private storage, sign-in lockout, and staff TOTP are unchanged.
- Reminder delivery rows store a hash of the address. Unsubscribe confirmation is a POST, so opening the link does not opt anyone out. Helper addresses are excluded unless `REMINDER_INCLUDE_HELPER=true`.
- Docker Compose and CI use a Chainguard MinIO build. The old `minio/minio` image on Docker Hub is no longer anonymously pullable. The bucket stays private.

## 0.3.0 — 2026-11-26

### Security

- A disabled account is rejected on the next API call and the next page load. Sessions are rows that can be revoked. Password changes, disablement, and "sign out everywhere" revoke every session for that account.
- Content-Security-Policy no longer allows inline style attributes. Brand colours are set in a nonce'd style element.
- Document storage can use a private S3-compatible bucket with SSE-S3 or SSE-KMS, random object keys, and five-minute download URLs. Production refuses the local disk driver unless `ALLOW_LOCAL_STORAGE=true`. Downloads are audited. Docker Compose includes MinIO.
- Sign-in uses a growing delay and then a temporary lock, with one generic error. Staff and admin must enrol TOTP after a grace period. Recovery codes are single-use. Demo accounts are not pre-enrolled. The first local sign-in opens the setup prompt.

## 0.2.0 — 2026-11-26

First public release of `fdw-agency-platform`. The application tree is published under the MIT licence with a fresh git history.

### Added

- Quick start for Docker and a local Node install, a demo walkthrough, an architecture overview, a roadmap, and this changelog
- Pluggable rate limiter: in-memory by default, Upstash REST, and Redis (`RATE_LIMIT_DRIVER`)
- Scheduled retention route at `GET /api/cron/retention`, dry-run unless `RETENTION_ENFORCE=true`
- Vercel cron entries for reminders and retention

### Changed

- Package name is `fdw-agency-platform`
- Security reports point at this repository's private vulnerability reporting form
- Public registration and the public helper application return the same acknowledgement whether or not the email already exists. Registration does not sign the browser in
- Content-Security-Policy is generated per request with a script nonce and `strict-dynamic`. The home page JSON-LD script carries the same nonce
- Session and CSRF cookies are `Secure` when `APP_URL` is https, so the documented `http://localhost` demo can still sign in
- Public copy uses the configured agency name. Harbourlight remains the fictional default

### Security

- `.env.example` contains only empty values or documented local placeholders
- Seed data remains the fictional Harbourlight agency, licence `00C0000`
