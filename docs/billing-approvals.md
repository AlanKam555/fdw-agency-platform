# Billing approvals

Issuing an invoice, voiding it, returning it to draft, recording a payment, and changing the fee on a contract that already has an issued or paid invoice do not take effect until a second person approves. Draft invoices and fee changes on a contract that only has draft or void invoices are saved immediately.

The hold is a `BillingApproval` row written in the same serializable transaction that locks the invoice or contract. The financial update runs only after a checker accepts that exact payload. Audit rows are written after the transaction commits.

## Who can approve

The checker must be a different user from the maker. The checker needs `billing:approve`, which administrators and staff have. Employers and helpers do not.

When `STAFF_ASSIGNMENT_REQUIRED` is on (the default), a staff checker must be assigned to a helper who is shortlisted, interviewing, or matched with that household. An administrator is not limited by assignment. If the household has no linked helper, only an administrator can approve. The maker does not need that assignment to submit.

A person cannot approve their own request. Rejection needs a reason of 3 to 500 characters. Approving or rejecting a request that is already in that state does nothing the second time. Two approvals cannot apply the same request twice: the row is locked, and the status is checked inside the transaction.

The checker sends back the payload that was stored. The server hashes it and compares it with the stored hash, then hashes the stored payload again. A changed amount, date, or reference is refused and the request stays pending.

## Defaults

| Variable | Default | Effect |
| --- | --- | --- |
| `BILLING_APPROVAL_THRESHOLD_CENTS` | unset | Approval is required for every gated amount. Set a positive integer to skip approval when the amount is strictly below it. `0`, a blank value, and anything that is not a positive integer keep the default. For a fee change the compared amount is the larger of the old fee and the new fee. |
| `BILLING_APPROVAL_TTL_HOURS` | 72 | A pending row expires this many hours after it is created. Values below 1 or above 336 (14 days), and invalid values, use 72. |
| `BILLING_MAKER_CHECKER_BREAK_GLASS` | off | Only `true`, `1`, or `on` (any case) turn it on. Anything else, including unset, stays off. |

Expiry runs when someone opens the approvals list, when someone tries to decide an expired row, and at the start of `GET /api/cron/reminders`. An expired row is not applied.

A request below the threshold is applied at once and the effect audit records `approval: below_threshold`. No approval row is created.

## Break glass

Leave `BILLING_MAKER_CHECKER_BREAK_GLASS` off whenever two people can sign in. Turn it on only for a deployment that has a single administrator and cannot wait for a second account.

When it is on, a new gated change is applied immediately. The approval row is stored as approved, with `breakGlass` true and no checker. The process writes `billing.approval_break_glass` to the audit log and a warning log with the same event name. The log line has the approval id, the action, and the amount in cents. It does not include notes, names, or payment references.

Break glass does not decide a request that is already pending. Those rows still need a different person, or they expire. Turning the flag off again returns the next change to the normal queue.

## What staff see

`/dashboard/billing/approvals` lists the signed-in person's pending submissions and, for someone with `billing:approve`, other people's pending requests that are in their assignment scope. The queue shows the stored summary: status change, amount, method, and transfer reference. Payment notes are not shown. Approve sends the stored payload back unchanged. Reject asks for a reason. Recent decisions show the status and the rejection reason.

The contract page shows a banner while a change for that contract or its invoices is pending.

## Migration

`npx prisma migrate deploy` creates the table. Run it before the new app serves traffic. The app does not migrate on startup.

There is no backfill. Invoices and payments already issued, paid, or void stay as they are and do not gain an approval row. The next gated action after deploy waits for approval.

Take a database backup first. See [deploy.md](deploy.md).

## Audit

These actions are written without payment notes, transfer references, names, or email addresses:

- `billing.approval_requested`
- `billing.approval_approved`
- `billing.approval_rejected`
- `billing.approval_expired`
- `billing.approval_break_glass`
- `billing.approval_tampered`
- `billing.approval_denied` with `reasonCode` `self`, `scope`, `role`, or `stale`

The existing effect audits (`billing.invoice_updated`, `billing.payment_recorded`, `billing.contract_updated`) are still written when the change is applied. The actor on an approved effect is the checker. `recordedById` on the payment stays the person who entered it.

## What this does not do

- Credit notes are not implemented. Void is the reversal, and only while the invoice has no payments.
- A payment cannot be refunded or edited. Recording another payment still has to fit the open balance.
- An issued invoice amount cannot be edited.
- A paid invoice stays on file.
- Approval rows are not removed by the retention job. They can contain a payment reference and notes. The maker foreign key is `ON DELETE RESTRICT`.
- Worker agency-fee rows are a separate cap check and are not part of this queue.
