import Link from "next/link";
import { JsonForm } from "@/components/json-form";
import { requireUser } from "@/lib/auth/current";
import { canonicalPayload } from "@/lib/billing/approval-policy";
import { listBillingApprovals, type ApprovalView } from "@/lib/billing/approvals";
import { formatSgd } from "@/lib/billing/money";

export const dynamic = "force-dynamic";

function lines(item: ApprovalView) {
  return (
    <ul className="mt-2 grid gap-1 text-sm">
      {item.summary.map((line, index) => (
        <li key={`${item.id}-${index}`}>{line}</li>
      ))}
    </ul>
  );
}

export default async function BillingApprovalsPage() {
  const { user } = await requireUser(["ADMIN", "STAFF"]);
  const { submissions, queue, recent } = await listBillingApprovals({ userId: user.id, role: user.role });

  return (
    <div className="grid gap-6">
      <div>
        <h1 className="text-4xl">Approvals</h1>
        <p className="mt-2 max-w-2xl text-sm leading-6">
          Issuing, voiding, or reopening an invoice, recording a payment, and changing a fee on a contract that already has an issued invoice wait for a second person. You cannot approve your own request.
        </p>
      </div>

      <section className="card p-5">
        <h2 className="text-2xl">Your submissions</h2>
        {submissions.length === 0 ? <p className="mt-2 text-sm">Nothing is waiting on you.</p> : null}
        <div className="mt-3 grid gap-4">
          {submissions.map((item) => (
            <article key={item.id} className="border-t pt-3">
              <p className="text-sm">
                {item.action} · waiting until {item.expiresAt.slice(0, 16)} UTC
              </p>
              {lines(item)}
            </article>
          ))}
        </div>
      </section>

      <section className="card p-5">
        <h2 className="text-2xl">Queue</h2>
        {queue.length === 0 ? <p className="mt-2 text-sm">Nothing to approve.</p> : null}
        <div className="mt-3 grid gap-4">
          {queue.map((item) => (
            <article key={item.id} className="border-t pt-3">
              <p className="text-sm">
                From {item.makerName} · {item.action}
              </p>
              {lines(item)}
              {item.payload ? (
                <JsonForm action={`/api/staff/billing/approvals/${item.id}/approve`} submitLabel="Approve" success="Approved.">
                  <input type="hidden" name="payload" value={canonicalPayload(item.payload)} />
                </JsonForm>
              ) : (
                <p className="mt-2 text-sm">This request cannot be approved because its stored details are unreadable.</p>
              )}
              <JsonForm action={`/api/staff/billing/approvals/${item.id}/reject`} submitLabel="Reject" success="Rejected.">
                <label className="label">
                  Reason
                  <textarea className="area" name="reason" required minLength={3} maxLength={500} />
                </label>
              </JsonForm>
            </article>
          ))}
        </div>
      </section>

      <section className="card p-5">
        <h2 className="text-2xl">Recent decisions</h2>
        {recent.length === 0 ? <p className="mt-2 text-sm">No recent decisions.</p> : null}
        <ul className="mt-3 grid gap-2 text-sm">
          {recent.map((item) => (
            <li key={item.id}>
              {item.status} · {item.action} · {formatSgd(item.amountCents)}
              {item.reason ? ` · ${item.reason}` : ""}
            </li>
          ))}
        </ul>
        <p className="mt-4 text-sm">
          <Link className="underline" href="/dashboard/contracts">
            Contracts
          </Link>
        </p>
      </section>
    </div>
  );
}
