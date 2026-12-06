import { afterAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { hashPassword } from "@/lib/security/passwords";
import { issueSession } from "@/lib/auth/sessions";
import { POST as createContract, GET as listContracts } from "@/app/api/staff/contracts/route";
import { POST as addInvoice } from "@/app/api/staff/contracts/[id]/invoices/route";
import { POST as setInvoice } from "@/app/api/staff/invoices/[id]/route";
import { POST as addPayment } from "@/app/api/staff/invoices/[id]/payments/route";
import { createContract as createContractRow, createInvoice as createInvoiceRow, recordPayment, updateInvoiceStatus } from "@/lib/billing/contracts";
import { decideBillingApproval } from "@/lib/billing/decide";
import { POST as approveBilling } from "@/app/api/staff/billing/approvals/[id]/approve/route";

const stamp = `bill-${Date.now()}`;
const staffEmail = `${stamp}-staff@harbourlight.example`;
const adminEmail = `${stamp}-admin@harbourlight.example`;
const employerEmail = `${stamp}-employer@harbourlight.example`;
const card = "4242424242424242";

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

afterAll(async () => {
  const users = await prisma.user.findMany({
    where: { email: { in: [staffEmail, adminEmail, employerEmail] } },
    select: { id: true },
  });
  const ids = users.map((row) => row.id);
  if (ids.length) {
    await prisma.billingApproval.deleteMany({ where: { OR: [{ makerId: { in: ids } }, { checkerId: { in: ids } }] } });
  }
  await prisma.employer.deleteMany({ where: { email: employerEmail } });
  if (ids.length) await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

describe("billing records", () => {
  it("keeps contracts on the staff desk and rejects card numbers", async () => {
    const passwordHash = await hashPassword("Harbourlight-Dev-1");
    const staff = await prisma.user.create({
      data: { email: staffEmail, name: "Billing Staff", role: "STAFF", passwordHash, totpSetupDueAt: null },
    });
    const admin = await prisma.user.create({
      data: { email: adminEmail, name: "Billing Admin", role: "ADMIN", passwordHash, totpSetupDueAt: null },
    });
    const employerUser = await prisma.user.create({
      data: { email: employerEmail, name: "Billing Employer", role: "EMPLOYER", passwordHash, emailVerifiedAt: new Date() },
    });
    const employer = await prisma.employer.create({
      data: {
        fullName: "Billing Household",
        email: employerEmail,
        phone: "+65 6000 0000",
        householdSize: 3,
        budgetMinSgd: 500,
        budgetMaxSgd: 800,
        startDate: new Date("2026-12-01"),
        housingType: "HDB",
        addressArea: "Tampines",
        userId: employerUser.id,
      },
    });
    const staffCsrf = "e".repeat(32);
    const staffSession = await issueSession({ user: staff, csrf: staffCsrf });
    const adminCsrf = "a".repeat(32);
    const adminSession = await issueSession({ user: admin, csrf: adminCsrf });
    const employerCsrf = "f".repeat(32);
    const employerSession = await issueSession({ user: employerUser, csrf: employerCsrf });

    const denied = await call(listContracts, "/api/staff/contracts", employerSession.token, employerCsrf, null);
    expect(denied.status).toBe(403);

    const blocked = await call(createContract, "/api/staff/contracts", staffSession.token, staffCsrf, {
      employerId: employer.id,
      title: "Placement fee",
      amount: "100.00",
      startsOn: "2026-12-01",
      notes: card,
      cardNumber: card,
    });
    expect(blocked.status).toBe(400);
    expect(await blocked.text()).not.toContain(card);

    const created = await call(createContract, "/api/staff/contracts", staffSession.token, staffCsrf, {
      employerId: employer.id,
      title: "Placement fee",
      amount: "100.00",
      startsOn: "2026-12-01",
      notes: "Bank transfer only",
    });
    expect(created.status).toBe(200);
    const contract = (await created.json()) as { id: string };
    const tooBig = await call(
      addInvoice,
      `/api/staff/contracts/${contract.id}/invoices`,
      staffSession.token,
      staffCsrf,
      { amount: "150.00" },
      contract.id,
    );
    expect(tooBig.status).toBe(400);
    const invoiced = await call(
      addInvoice,
      `/api/staff/contracts/${contract.id}/invoices`,
      staffSession.token,
      staffCsrf,
      { amount: "100.00" },
      contract.id,
    );
    expect(invoiced.status).toBe(200);
    const invoice = (await invoiced.json()) as { id: string };
    const issued = await call(setInvoice, `/api/staff/invoices/${invoice.id}`, staffSession.token, staffCsrf, { status: "ISSUED" }, invoice.id);
    expect(issued.status).toBe(200);
    const issuedBody = (await issued.json()) as { pending: boolean; approvalId: string; payload: unknown };
    expect(issuedBody.pending).toBe(true);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("DRAFT");
    const issuedOk = await call(
      approveBilling,
      `/api/staff/billing/approvals/${issuedBody.approvalId}/approve`,
      adminSession.token,
      adminCsrf,
      { payload: JSON.stringify(issuedBody.payload) },
      issuedBody.approvalId,
    );
    expect(issuedOk.status).toBe(200);
    const paid = await call(
      addPayment,
      `/api/staff/invoices/${invoice.id}/payments`,
      staffSession.token,
      staffCsrf,
      { amount: "100.00", paidOn: "2026-12-02", method: "PAYNOW", reference: "PAYNOW-1" },
      invoice.id,
    );
    expect(paid.status).toBe(200);
    const paidBody = (await paid.json()) as { pending: boolean; approvalId: string; payload: unknown };
    expect(paidBody.pending).toBe(true);
    const paidOk = await call(
      approveBilling,
      `/api/staff/billing/approvals/${paidBody.approvalId}/approve`,
      adminSession.token,
      adminCsrf,
      { payload: JSON.stringify(paidBody.payload) },
      paidBody.approvalId,
    );
    expect(paidOk.status).toBe(200);
    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(stored.status).toBe("PAID");
    expect(stored.amountCents).toBe(10000);
    const audit = await prisma.auditLog.findFirst({ where: { action: "billing.payment_recorded", entityType: "PaymentRecord" }, orderBy: { createdAt: "desc" } });
    expect(JSON.stringify(audit?.metadata)).not.toContain("Bank transfer only");
    expect(JSON.stringify(audit?.metadata)).toContain("10000");
  });

  it("rejects a second concurrent payment or invoice that would overspend", async () => {
    const passwordHash = await hashPassword("Harbourlight-Dev-1");
    const raceStaffEmail = `${stamp}-race-staff@harbourlight.example`;
    const raceEmployerEmail = `${stamp}-race-employer@harbourlight.example`;
    const staff = await prisma.user.create({
      data: { email: raceStaffEmail, name: "Race Staff", role: "STAFF", passwordHash, totpSetupDueAt: null },
    });
    const employer = await prisma.employer.create({
      data: {
        fullName: "Race Household",
        email: raceEmployerEmail,
        phone: "+65 6000 2222",
        householdSize: 2,
        budgetMinSgd: 500,
        budgetMaxSgd: 800,
        startDate: new Date("2026-12-01"),
        housingType: "HDB",
        addressArea: "Bedok",
      },
    });
    const contract = await createContractRow({
      employerId: employer.id,
      title: "Race fee",
      feeCents: 10000,
      startsOn: new Date("2026-12-01"),
      notes: "",
      actorId: staff.id,
      ip: "127.0.0.1",
    });
    expect(contract.ok).toBe(true);
    if (!contract.ok) return;
    const invoice = await createInvoiceRow({
      contractId: contract.contract.id,
      amountCents: 10000,
      notes: "",
      actorId: staff.id,
      ip: "127.0.0.1",
    });
    expect(invoice.ok).toBe(true);
    if (!invoice.ok) return;
    const admin = await prisma.user.create({
      data: { email: `${stamp}-race-admin@harbourlight.example`, name: "Race Admin", role: "ADMIN", passwordHash, totpSetupDueAt: null },
    });
    const issued = await updateInvoiceStatus({ id: invoice.invoice.id, status: "ISSUED", actorId: staff.id, ip: "127.0.0.1" });
    expect(issued.ok).toBe(true);
    if (!issued.ok || !("pending" in issued) || !issued.pending) return;
    const decided = await decideBillingApproval({
      id: issued.approvalId,
      checkerId: admin.id,
      checkerRole: "ADMIN",
      decision: "approve",
      payload: issued.payload,
    });
    expect(decided.ok).toBe(true);

    const pay = () =>
      recordPayment({
        invoiceId: invoice.invoice.id,
        amountCents: 10000,
        paidOn: new Date("2026-12-02"),
        method: "PAYNOW",
        reference: "RACE",
        notes: "",
        actorId: staff.id,
        ip: "127.0.0.1",
      });
    const [first, second] = await Promise.all([pay(), pay()]);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok || !("pending" in first) || !first.pending || !("pending" in second) || !second.pending) return;
    expect(first.approvalId).not.toBe(second.approvalId);
    const approve = (row: { approvalId: string; payload: unknown }) =>
      decideBillingApproval({
        id: row.approvalId,
        checkerId: admin.id,
        checkerRole: "ADMIN",
        decision: "approve",
        payload: row.payload,
      });
    await Promise.all([approve(first), approve(second)]);
    expect(await prisma.paymentRecord.count({ where: { invoiceId: invoice.invoice.id } })).toBe(1);
    expect(await prisma.billingApproval.count({ where: { entityId: invoice.invoice.id, action: "PAYMENT_RECORD", status: "APPROVED" } })).toBe(1);
    expect(await prisma.billingApproval.count({ where: { entityId: invoice.invoice.id, action: "PAYMENT_RECORD", status: "PENDING" } })).toBe(1);

    const raised = await prisma.serviceContract.update({
      where: { id: contract.contract.id },
      data: { feeCents: 20000 },
    });
    expect(raised.feeCents).toBe(20000);
    const bill = () =>
      createInvoiceRow({
        contractId: contract.contract.id,
        amountCents: 10000,
        notes: "",
        actorId: staff.id,
        ip: "127.0.0.1",
      });
    const [left, right] = await Promise.all([bill(), bill()]);
    expect([left, right].filter((result) => result.ok)).toHaveLength(1);
    const open = await prisma.invoice.aggregate({
      where: { contractId: contract.contract.id, status: { not: "VOID" } },
      _sum: { amountCents: true },
    });
    expect(open._sum.amountCents).toBe(20000);

    await prisma.billingApproval.deleteMany({ where: { OR: [{ makerId: { in: [staff.id, admin.id] } }, { checkerId: admin.id }] } });
    await prisma.employer.delete({ where: { id: employer.id } });
    await prisma.user.deleteMany({ where: { id: { in: [staff.id, admin.id] } } });
  });
});
