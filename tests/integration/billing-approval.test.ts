import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { hashPassword } from "@/lib/security/passwords";
import { issueSession } from "@/lib/auth/sessions";
import { POST as createContract } from "@/app/api/staff/contracts/route";
import { POST as updateContract } from "@/app/api/staff/contracts/[id]/route";
import { POST as addInvoice } from "@/app/api/staff/contracts/[id]/invoices/route";
import { POST as setInvoice } from "@/app/api/staff/invoices/[id]/route";
import { POST as addPayment } from "@/app/api/staff/invoices/[id]/payments/route";
import { GET as listApprovals } from "@/app/api/staff/billing/approvals/route";
import { POST as approve } from "@/app/api/staff/billing/approvals/[id]/approve/route";
import { POST as reject } from "@/app/api/staff/billing/approvals/[id]/reject/route";
import { GET as reminders } from "@/app/api/cron/reminders/route";
import { decideBillingApproval } from "@/lib/billing/decide";
import { expireBillingApprovals } from "@/lib/billing/approvals";
import type { Role } from "@/lib/security/rbac";

const stamp = `appr-${Date.now()}`;
const password = "Harbourlight-Dev-1";

function call(
  handler: (req: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>,
  path: string,
  token: string,
  csrf: string,
  body: unknown,
  id = "unused",
) {
  const request = new NextRequest(`http://localhost:3000${path}`, {
    method: body == null ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie: `hl_session=${token}; hl_csrf=${csrf}`,
      "x-csrf-token": csrf,
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  return handler(request, { params: Promise.resolve({ id }) });
}

async function user(email: string, role: "ADMIN" | "STAFF" | "EMPLOYER") {
  const passwordHash = await hashPassword(password);
  return prisma.user.create({
    data: { email, name: email, role, passwordHash, totpSetupDueAt: null, emailVerifiedAt: new Date() },
  });
}

async function sessionFor(row: { id: string; role: Role; name: string }, csrf: string) {
  return issueSession({ user: row, csrf });
}

afterAll(async () => {
  const users = await prisma.user.findMany({
    where: { email: { contains: stamp } },
    select: { id: true },
  });
  const ids = users.map((row) => row.id);
  if (ids.length) {
    await prisma.billingApproval.deleteMany({ where: { OR: [{ makerId: { in: ids } }, { checkerId: { in: ids } }] } });
  }
  await prisma.employer.deleteMany({ where: { email: { contains: stamp } } });
  if (ids.length) await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("billing maker-checker", () => {
  it("blocks self-approval, the wrong role, an out-of-scope checker, a tampered payload, a second approval, expiry, and a rejection", async () => {
    const staff = await user(`${stamp}-staff@harbourlight.example`, "STAFF");
    const other = await user(`${stamp}-other@harbourlight.example`, "STAFF");
    const admin = await user(`${stamp}-admin@harbourlight.example`, "ADMIN");
    const employerUser = await user(`${stamp}-employer@harbourlight.example`, "EMPLOYER");
    const employer = await prisma.employer.create({
      data: {
        fullName: "Approval Household",
        email: `${stamp}-household@harbourlight.example`,
        phone: "+65 6000 1111",
        householdSize: 2,
        budgetMinSgd: 500,
        budgetMaxSgd: 800,
        startDate: new Date("2026-12-01"),
        housingType: "HDB",
        addressArea: "Queenstown",
        userId: employerUser.id,
      },
    });
    const staffCsrf = "a".repeat(32);
    const staffSession = await sessionFor(staff, staffCsrf);
    const adminCsrf = "b".repeat(32);
    const adminSession = await sessionFor(admin, adminCsrf);
    const otherCsrf = "c".repeat(32);
    const otherSession = await sessionFor(other, otherCsrf);
    const employerCsrf = "d".repeat(32);
    const employerSession = await sessionFor(employerUser, employerCsrf);

    const created = await call(createContract, "/api/staff/contracts", staffSession.token, staffCsrf, {
      employerId: employer.id,
      title: "Approval fee",
      amount: "100.00",
      startsOn: "2026-12-01",
    });
    expect(created.status).toBe(200);
    const contract = (await created.json()) as { id: string };
    const invoiced = await call(addInvoice, `/api/staff/contracts/${contract.id}/invoices`, staffSession.token, staffCsrf, { amount: "100.00" }, contract.id);
    expect(invoiced.status).toBe(200);
    const invoice = (await invoiced.json()) as { id: string; number: string };

    const issued = await call(setInvoice, `/api/staff/invoices/${invoice.id}`, staffSession.token, staffCsrf, { status: "ISSUED" }, invoice.id);
    expect(issued.status).toBe(200);
    const pending = (await issued.json()) as { pending: boolean; approvalId: string; payload: { amountCents: number } };
    expect(pending.pending).toBe(true);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("DRAFT");

    const again = await call(setInvoice, `/api/staff/invoices/${invoice.id}`, staffSession.token, staffCsrf, { status: "ISSUED" }, invoice.id);
    const againBody = (await again.json()) as { approvalId: string };
    expect(againBody.approvalId).toBe(pending.approvalId);

    const different = await call(setInvoice, `/api/staff/invoices/${invoice.id}`, staffSession.token, staffCsrf, { status: "VOID" }, invoice.id);
    expect(different.status).toBe(200);
    const voided = (await different.json()) as { pending: boolean; approvalId: string };
    expect(voided.pending).toBe(true);
    expect(voided.approvalId).not.toBe(pending.approvalId);

    const self = await call(
      approve,
      `/api/staff/billing/approvals/${pending.approvalId}/approve`,
      staffSession.token,
      staffCsrf,
      { payload: JSON.stringify(pending.payload) },
      pending.approvalId,
    );
    expect(self.status).toBe(403);
    expect(await self.text()).toContain("You cannot approve your own request.");
    expect((await prisma.billingApproval.findUniqueOrThrow({ where: { id: pending.approvalId } })).status).toBe("PENDING");
    const selfAudit = await prisma.auditLog.findFirst({
      where: { action: "billing.approval_denied", entityId: pending.approvalId },
      orderBy: { createdAt: "desc" },
    });
    expect(JSON.stringify(selfAudit?.metadata)).toContain("self");

    const employerDenied = await call(
      approve,
      `/api/staff/billing/approvals/${pending.approvalId}/approve`,
      employerSession.token,
      employerCsrf,
      { payload: JSON.stringify(pending.payload) },
      pending.approvalId,
    );
    expect(employerDenied.status).toBe(403);

    const roleDenied = await decideBillingApproval({
      id: pending.approvalId,
      checkerId: employerUser.id,
      checkerRole: "EMPLOYER",
      decision: "approve",
      payload: pending.payload,
    });
    expect(roleDenied.ok).toBe(false);
    if (!roleDenied.ok) expect(roleDenied.status).toBe(403);

    const outOfScope = await call(
      approve,
      `/api/staff/billing/approvals/${pending.approvalId}/approve`,
      otherSession.token,
      otherCsrf,
      { payload: JSON.stringify(pending.payload) },
      pending.approvalId,
    );
    expect(outOfScope.status).toBe(403);
    expect(await outOfScope.text()).toContain("not assigned to you");
    expect((await prisma.billingApproval.findUniqueOrThrow({ where: { id: pending.approvalId } })).status).toBe("PENDING");

    const tampered = await call(
      approve,
      `/api/staff/billing/approvals/${pending.approvalId}/approve`,
      adminSession.token,
      adminCsrf,
      { payload: JSON.stringify({ ...pending.payload, amountCents: pending.payload.amountCents + 1 }) },
      pending.approvalId,
    );
    expect(tampered.status).toBe(409);
    expect((await prisma.billingApproval.findUniqueOrThrow({ where: { id: pending.approvalId } })).status).toBe("PENDING");
    const tamperAudit = await prisma.auditLog.findFirst({ where: { action: "billing.approval_tampered", entityId: pending.approvalId } });
    expect(tamperAudit).toBeTruthy();

    const shortReason = await call(reject, `/api/staff/billing/approvals/${pending.approvalId}/reject`, adminSession.token, adminCsrf, { reason: "no" }, pending.approvalId);
    expect(shortReason.status).toBe(400);
    const rejected = await call(
      reject,
      `/api/staff/billing/approvals/${pending.approvalId}/reject`,
      adminSession.token,
      adminCsrf,
      { reason: "Not this household." },
      pending.approvalId,
    );
    expect(rejected.status).toBe(200);
    const rejectedRow = await prisma.billingApproval.findUniqueOrThrow({ where: { id: pending.approvalId } });
    expect(rejectedRow.status).toBe("REJECTED");
    expect(rejectedRow.reason).toBe("Not this household.");
    const rejectAudit = await prisma.auditLog.findFirst({ where: { action: "billing.approval_rejected", entityId: pending.approvalId } });
    expect(JSON.stringify(rejectAudit?.metadata)).not.toContain("Not this household");
    const repeat = await decideBillingApproval({
      id: pending.approvalId,
      checkerId: admin.id,
      checkerRole: "ADMIN",
      decision: "reject",
    });
    expect(repeat.ok).toBe(true);
    if (repeat.ok) expect(repeat.already).toBe(true);

    const reissued = await call(setInvoice, `/api/staff/invoices/${invoice.id}`, staffSession.token, staffCsrf, { status: "ISSUED" }, invoice.id);
    const second = (await reissued.json()) as { approvalId: string; payload: unknown };
    expect(second.approvalId).not.toBe(pending.approvalId);
    const firstApprove = await call(
      approve,
      `/api/staff/billing/approvals/${second.approvalId}/approve`,
      adminSession.token,
      adminCsrf,
      { payload: JSON.stringify(second.payload) },
      second.approvalId,
    );
    expect(firstApprove.status).toBe(200);
    const secondApprove = await call(
      approve,
      `/api/staff/billing/approvals/${second.approvalId}/approve`,
      adminSession.token,
      adminCsrf,
      { payload: JSON.stringify(second.payload) },
      second.approvalId,
    );
    expect(secondApprove.status).toBe(200);
    const secondBody = (await secondApprove.json()) as { already: boolean };
    expect(secondBody.already).toBe(true);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("ISSUED");
    expect(await prisma.auditLog.count({ where: { action: "billing.invoice_updated", entityId: invoice.id } })).toBe(1);

    const raised = await call(updateContract, `/api/staff/contracts/${contract.id}`, staffSession.token, staffCsrf, { amount: "150.00" }, contract.id);
    expect(raised.status).toBe(200);
    const raisedBody = (await raised.json()) as { pending: boolean };
    expect(raisedBody.pending).toBe(true);
    expect((await prisma.serviceContract.findUniqueOrThrow({ where: { id: contract.id } })).feeCents).toBe(10000);
    const conflict = await call(updateContract, `/api/staff/contracts/${contract.id}`, staffSession.token, staffCsrf, { amount: "180.00" }, contract.id);
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain("already waiting");

    const paid = await call(
      addPayment,
      `/api/staff/invoices/${invoice.id}/payments`,
      staffSession.token,
      staffCsrf,
      { amount: "100.00", paidOn: "2026-12-02", method: "PAYNOW", reference: "REF-1", notes: "private note" },
      invoice.id,
    );
    const paymentPending = (await paid.json()) as { pending: boolean; approvalId: string; payload: unknown };
    expect(paymentPending.pending).toBe(true);
    await prisma.billingApproval.update({
      where: { id: paymentPending.approvalId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expired = await call(
      approve,
      `/api/staff/billing/approvals/${paymentPending.approvalId}/approve`,
      adminSession.token,
      adminCsrf,
      { payload: JSON.stringify(paymentPending.payload) },
      paymentPending.approvalId,
    );
    expect(expired.status).toBe(409);
    expect(await expired.text()).toContain("expired");
    expect((await prisma.billingApproval.findUniqueOrThrow({ where: { id: paymentPending.approvalId } })).status).toBe("EXPIRED");
    expect(await prisma.paymentRecord.count({ where: { invoiceId: invoice.id } })).toBe(0);
    const expireAudit = await prisma.auditLog.findFirst({ where: { action: "billing.approval_expired", entityId: paymentPending.approvalId } });
    expect(JSON.stringify(expireAudit?.metadata)).not.toContain("private note");
    expect(JSON.stringify(expireAudit?.metadata)).not.toContain("REF-1");

    const listed = await call(listApprovals, "/api/staff/billing/approvals", staffSession.token, staffCsrf, null);
    expect(listed.status).toBe(200);
    const queues = (await listed.json()) as { recent: Array<{ id: string; status: string }> };
    expect(queues.recent.some((row) => row.id === paymentPending.approvalId && row.status === "EXPIRED")).toBe(true);
  });

  it("expires a pending row from the reminder cron and from the expiry sweep", async () => {
    const staff = await user(`${stamp}-cron-staff@harbourlight.example`, "STAFF");
    const admin = await user(`${stamp}-cron-admin@harbourlight.example`, "ADMIN");
    const employer = await prisma.employer.create({
      data: {
        fullName: "Cron Household",
        email: `${stamp}-cron-household@harbourlight.example`,
        phone: "+65 6000 3333",
        householdSize: 2,
        budgetMinSgd: 500,
        budgetMaxSgd: 800,
        startDate: new Date("2026-12-01"),
        housingType: "HDB",
        addressArea: "Bishan",
      },
    });
    const csrf = "e".repeat(32);
    const staffSession = await sessionFor(staff, csrf);
    const created = await call(createContract, "/api/staff/contracts", staffSession.token, csrf, {
      employerId: employer.id,
      title: "Cron fee",
      amount: "40.00",
      startsOn: "2026-12-01",
    });
    const contract = (await created.json()) as { id: string };
    const invoiced = await call(addInvoice, `/api/staff/contracts/${contract.id}/invoices`, staffSession.token, csrf, { amount: "40.00" }, contract.id);
    const invoice = (await invoiced.json()) as { id: string };
    const issued = await call(setInvoice, `/api/staff/invoices/${invoice.id}`, staffSession.token, csrf, { status: "ISSUED" }, invoice.id);
    const pending = (await issued.json()) as { approvalId: string };
    await prisma.billingApproval.update({ where: { id: pending.approvalId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const previous = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "test-cron-secret-not-for-production-32";
    const response = await reminders(
      new NextRequest("http://localhost:3000/api/cron/reminders", {
        headers: { authorization: "Bearer test-cron-secret-not-for-production-32" },
      }),
    );
    if (previous === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previous;
    expect(response.status).toBe(200);
    expect((await prisma.billingApproval.findUniqueOrThrow({ where: { id: pending.approvalId } })).status).toBe("EXPIRED");
    expect(await expireBillingApprovals()).toBe(0);
    void admin;
  });

  it("applies a new change immediately when break glass is on and logs a warning", async () => {
    const staff = await user(`${stamp}-glass-staff@harbourlight.example`, "STAFF");
    const employer = await prisma.employer.create({
      data: {
        fullName: "Glass Household",
        email: `${stamp}-glass-household@harbourlight.example`,
        phone: "+65 6000 4444",
        householdSize: 2,
        budgetMinSgd: 500,
        budgetMaxSgd: 800,
        startDate: new Date("2026-12-01"),
        housingType: "HDB",
        addressArea: "Clementi",
      },
    });
    const csrf = "f".repeat(32);
    const staffSession = await sessionFor(staff, csrf);
    const created = await call(createContract, "/api/staff/contracts", staffSession.token, csrf, {
      employerId: employer.id,
      title: "Glass fee",
      amount: "25.00",
      startsOn: "2026-12-01",
    });
    const contract = (await created.json()) as { id: string };
    const invoiced = await call(addInvoice, `/api/staff/contracts/${contract.id}/invoices`, staffSession.token, csrf, { amount: "25.00" }, contract.id);
    const invoice = (await invoiced.json()) as { id: string };
    const previous = process.env.BILLING_MAKER_CHECKER_BREAK_GLASS;
    process.env.BILLING_MAKER_CHECKER_BREAK_GLASS = "true";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const issued = await call(setInvoice, `/api/staff/invoices/${invoice.id}`, staffSession.token, csrf, { status: "ISSUED" }, invoice.id);
      expect(issued.status).toBe(200);
      const body = (await issued.json()) as { pending?: boolean };
      expect(body.pending).toBeUndefined();
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("ISSUED");
      const row = await prisma.billingApproval.findFirstOrThrow({ where: { entityId: invoice.id, action: "INVOICE_ISSUE" } });
      expect(row.breakGlass).toBe(true);
      expect(row.checkerId).toBeNull();
      expect(row.status).toBe("APPROVED");
      expect(warn.mock.calls.some((args) => String(args[0]).includes("billing.approval_break_glass"))).toBe(true);
      const audit = await prisma.auditLog.findFirst({ where: { action: "billing.approval_break_glass", entityId: row.id } });
      expect(audit?.actorId).toBe(staff.id);
    } finally {
      warn.mockRestore();
      if (previous === undefined) delete process.env.BILLING_MAKER_CHECKER_BREAK_GLASS;
      else process.env.BILLING_MAKER_CHECKER_BREAK_GLASS = previous;
    }
  });
});
