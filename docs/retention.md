# Retention job

The windows live in `lib/privacy/policy.ts` and are repeated in the public privacy notice. They are product defaults, not a statement of what the PDPA requires for a particular agency.

| Records | Window | Clock |
| --- | --- | --- |
| Enquiries | 365 days | `createdAt` |
| Applications still at "applied" | 90 days | `updatedAt` |
| Rejected or withdrawn applications | 180 days | `updatedAt` |
| Other applications that are not deployed | 2 years | `updatedAt` |
| Deployed placements | 5 years | `updatedAt` |
| Households with no placement outcome | 2 years | `updatedAt` |
| Households with a placement outcome | 5 years | `updatedAt` |
| Marketing drafts | 365 days | `createdAt` |
| Testimonial requests still unanswered | 90 days | `createdAt` |
| Expired or revoked sessions | 30 days | `expiresAt` or `revokedAt` |
| Embedding cache | 7 days | `createdAt` |
| Match explanation text | deployed window | `createdAt` on the match. The score row stays |
| Outcome and interview notes | deployed window | `createdAt` |
| Audit log | 2 years | `createdAt` |
| Unconfirmed employer or helper accounts | 14 days | `createdAt` |
| Service contracts, invoices, and payment records | 6 years (configurable) | `createdAt`, and the row is not yet anonymised |

The financial window defaults to 6 years. Set `RETENTION_FINANCIAL_YEARS` to an integer from 1 to 40 to change it. An invalid value keeps the default. The rationale for the default is the IRAS record-keeping practice and Companies Act section 199 (a minimum of 5 years for accounting records) and Limitation Act section 6 (six years for contract claims). See [Companies Act](https://sso.agc.gov.sg/Act/CoA1967) and [Limitation Act](https://sso.agc.gov.sg/Act/LA1959). This is not legal advice. An agency should confirm the window with its own adviser before turning enforcement on.

After that window, an enforced run anonymises the personal data on those rows. Contract titles become "Anonymised". Notes on contracts, invoices, and payments are cleared, and payment references are cleared. Amounts in cents stay. The employer link on a contract stays, because the accounting row still belongs to that household record. A helper-fee row drops its helper link. A dry run counts the due rows and does not change them. The JSON report does not include names.

A redacted profile is skipped. "Due" means the clock is older than the window and the row is not held. There is no legal-hold column. A row is held when it is tied to an open placement (`endedOn` is empty), a contract whose status is `ACTIVE`, or an invoice whose status is `ISSUED`. A payment on an issued invoice is held. A helper fee on an active contract is held. A completed or draft contract, and a paid, void, or draft invoice, are not held. Keep the contract active or the invoice issued for as long as a dispute needs the personal text.

## How to run it

```bash
curl -sS -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/retention
```

The response is counts and a note. It does not include names, emails, or document numbers. Every run also writes an audit row. An enforced run records the ids that changed. Those ids are record ids, not names or emails.

Do a dry run before the first enforced run:

1. Outside production, call the route with `RETENTION_ENFORCE` unset. The response is a dry run.
2. In production, set `RETENTION_ENFORCE=false`, restart, and call the route. Startup and that run log a warning that personal data will not be deleted. Read `counts` and `kept`.
3. If `counts` (other than sessions) add up to more than `RETENTION_MAX_DELETE_PER_RUN`, an enforced run will abort and change nothing. Raise the threshold only when that total is expected. The default is 500. `0` aborts whenever any personal-data row is due.
4. Remove `RETENTION_ENFORCE=false` (production) or set `RETENTION_ENFORCE=true` (anywhere else), then call the route again. Call it again while `limited` is true. Each category changes at most 50 rows per call. The threshold is the whole due set, not the batch, so a total above the cap aborts every run until the cap is raised.

- Production with `RETENTION_ENFORCE` unset: enforcement is on.
- `RETENTION_ENFORCE=false` in production: dry run, with a warning at startup and on each run.
- Outside production, unset or `false`: dry run. `true` enforces.
- A dry run does not redact profiles, delete enquiries, or anonymise financial text. It still retries queued object deletes and still drops embedding-cache rows older than seven days.
- Expired session rows are deleted on every run, including a dry run and an aborted run. Revoked session rows are deleted once they are older than `SESSION_REVOKED_RETENTION_HOURS` (default 24). The response field `sessions` reports those counts. They are not part of `processed` and they do not count toward the delete threshold.
- An enforced run redacts each due helper or household profile with the same routine as the staff button, unless that profile is held. Due enquiries and unanswered testimonial requests are deleted. Old match explanations, outcome notes, and interview notes are cleared unless the helper or household is held. An open placement keeps its notes. The score and the category code stay. Service contracts, invoices, payment records, and helper-fee rows past the financial window are anonymised unless they are held. Amounts stay. Deletions and anonymisation run in transactions of at most 50 rows. Running the job again is safe: redacted and anonymised rows are skipped. Employer and helper accounts with no confirmed email, older than 14 days, are deleted when the helper file is still `APPLIED` and is not held, or when an employer account has no household row. A row that cannot be deleted is skipped and counted in the log as `privacy.retention_unverified_skipped`, without the address.
- If the due total is above `RETENTION_MAX_DELETE_PER_RUN`, the run writes `privacy.retention_aborted`, logs the counts, and does not delete or anonymise personal data. `aborted` is true and `enforced` is false.
- `RETENTION_PURGE_AUDIT=true` together with enforce: a contiguous prefix of audit rows older than the audit window is deleted after a checkpoint row is written. Those rows count toward the threshold. Leave this off until you have exported the log. The job writes its own audit row after the purge selection, so that new row stays. Rows that are not a prefix are left in place so the hash chain still verifies. Deleting an account clears the `actorId` foreign key. The chain keeps a separate `actorRef` copy, so that delete does not change the row hash.

`vercel.json` schedules this daily at 01:30 UTC, next to the reminder list at 01:00 UTC. Both routes reject a missing or wrong `CRON_SECRET`.

Vercel does not run the route by itself in local Docker. Call it from cron, a GitHub Action, or `curl`.

## Images already stored

New JPEG, PNG, and WebP uploads are re-encoded without metadata. Files stored before that change are not. Rewrite them with:

```bash
npm run images:strip-metadata
npm run images:strip-metadata -- --apply
```

The first command is a dry run. It prints how many image documents would change and their ids. It does not print file names or storage keys. `--apply` rewrites the object and updates the document hash and size. A second `--apply` skips files that are already clean. A file that cannot be decoded is counted as failed and left in place. Do not run `--apply` until the dry-run counts look right, and take a backup of the bucket first.

## What it does not do

It does not decide that a record may legally be deleted. A MOM file the agency has already submitted, or a record needed for a dispute, can sit inside these windows. There is no legal-hold flag. The only holds are an open placement, an active contract, and an issued invoice. Service contracts and invoices are not deleted. After the financial window the job clears the personal text and keeps the amounts, unless one of those holds applies. Run a dry run and read the counts before the first enforced run. The job does not send email, and it does not touch AI provider accounts. The six-year financial default is not legal advice.
