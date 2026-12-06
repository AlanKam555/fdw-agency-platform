import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { runRetention } from "@/lib/privacy/retention";
import { RETENTION_OPT_OUT_WARNING } from "@/lib/privacy/retention-mode";

const stamp = `hold-${Date.now()}`;
const email = `${stamp}@harbourlight.example`;
const phone = "+65 6123 0099";
const notes = `Hold notes ${stamp}`;

describe("retention safeguards", () => {
  afterAll(async () => {
    await prisma.paymentRecord.deleteMany({ where: { invoice: { number: { contains: stamp } } } });
    await prisma.workerFee.deleteMany({ where: { contract: { reference: { contains: stamp } } } });
    await prisma.invoice.deleteMany({ where: { number: { contains: stamp } } });
    await prisma.serviceContract.deleteMany({ where: { reference: { contains: stamp } } });
    await prisma.placementOutcome.deleteMany({ where: { notes: { contains: stamp } } });
    await prisma.enquiry.deleteMany({ where: { email: { contains: stamp } } });
    await prisma.candidate.deleteMany({ where: { email: { contains: stamp } } });
    await prisma.employer.deleteMany({ where: { email: { contains: stamp } } });
    await prisma.user.deleteMany({ where: { email: { contains: stamp } } });
    await prisma.$disconnect();
  });

  it("keeps held records, writes an audit row without personal data, and still anonymises a finished contract", async () => {
    const now = new Date("2026-11-26T04:04:04.000Z");
    const clerk = await prisma.user.create({
      data: {
        email: `clerk-${stamp}@harbourlight.example`,
        name: "Hold Clerk",
        role: "STAFF",
        passwordHash: "not-used",
      },
    });
    const household = await prisma.employer.create({
      data: {
        fullName: `Hold Household ${stamp}`,
        email: `house-${stamp}@harbourlight.example`,
        phone,
        householdSize: 2,
        budgetMinSgd: 500,
        budgetMaxSgd: 800,
        startDate: new Date("2018-01-01"),
        housingType: "HDB",
        addressArea: "Tampines",
        notes,
        updatedAt: new Date("2018-01-01"),
      },
    });
    const helper = await prisma.user.create({
      data: {
        email,
        name: `Hold Helper ${stamp}`,
        role: "CANDIDATE",
        passwordHash: "not-used",
      },
    });
    const candidate = await prisma.candidate.create({
      data: {
        userId: helper.id,
        fullName: `Hold Helper ${stamp}`,
        email,
        phone,
        nationality: "Philippines",
        dateOfBirth: new Date("1992-01-01"),
        sex: "FEMALE",
        educationYears: 10,
        experienceYears: 2,
        salaryExpectationSgd: 600,
        availableFrom: new Date("2018-01-01"),
        status: "REJECTED",
        updatedAt: new Date("2018-01-01"),
        fictional: true,
      },
    });
    await prisma.placementOutcome.create({
      data: {
        candidateId: candidate.id,
        employerId: household.id,
        startedOn: new Date("2018-02-01"),
        durationDays: 30,
        completion: "ONGOING",
        employerSatisfaction: 3,
        helperSatisfaction: 3,
        notes,
        recordedById: clerk.id,
      },
    });
    const active = await prisma.serviceContract.create({
      data: {
        employerId: household.id,
        reference: `active-${stamp}`,
        title: notes,
        notes,
        status: "ACTIVE",
        feeCents: 10000,
        startsOn: new Date("2018-01-01"),
        createdById: clerk.id,
        createdAt: new Date("2018-01-01"),
      },
    });
    const finished = await prisma.serviceContract.create({
      data: {
        employerId: household.id,
        reference: `done-${stamp}`,
        title: notes,
        notes,
        status: "COMPLETED",
        feeCents: 8000,
        startsOn: new Date("2018-01-01"),
        createdById: clerk.id,
        createdAt: new Date("2018-01-01"),
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        contractId: active.id,
        number: `ISS-${stamp}`,
        status: "ISSUED",
        notes,
        amountCents: 10000,
        createdById: clerk.id,
        createdAt: new Date("2018-01-01"),
      },
    });
    const payment = await prisma.paymentRecord.create({
      data: {
        invoiceId: invoice.id,
        amountCents: 10000,
        method: "PAYNOW",
        reference: notes,
        notes,
        recordedById: clerk.id,
        paidOn: new Date("2018-02-01"),
        createdAt: new Date("2018-01-01"),
      },
    });
    const fee = await prisma.workerFee.create({
      data: {
        candidateId: candidate.id,
        contractId: active.id,
        monthlySalaryCents: 60000,
        contractMonths: 24,
        workPassMonths: 24,
        feeCents: 1000,
        createdAt: new Date("2018-01-01"),
      },
    });

    const report = await runRetention({ now, enforce: true, maxDelete: 100_000, ip: "test" });
    expect(report.enforced).toBe(true);
    expect(report.aborted).toBe(false);
    expect(report.kept.candidates).toBeGreaterThanOrEqual(1);
    expect(report.kept.serviceContracts).toBeGreaterThanOrEqual(1);
    expect(report.kept.invoices).toBeGreaterThanOrEqual(1);

    const storedHelper = await prisma.candidate.findUnique({ where: { id: candidate.id } });
    expect(storedHelper?.fullName).toBe(`Hold Helper ${stamp}`);
    expect(storedHelper?.redactedAt).toBeNull();
    expect((await prisma.serviceContract.findUnique({ where: { id: active.id } }))?.title).toBe(notes);
    expect((await prisma.serviceContract.findUnique({ where: { id: finished.id } }))?.title).toBe("Anonymised");
    expect((await prisma.invoice.findUnique({ where: { id: invoice.id } }))?.notes).toBe(notes);
    expect((await prisma.paymentRecord.findUnique({ where: { id: payment.id } }))?.reference).toBe(notes);
    expect((await prisma.workerFee.findUnique({ where: { id: fee.id } }))?.candidateId).toBe(candidate.id);
    expect((await prisma.placementOutcome.findFirst({ where: { candidateId: candidate.id } }))?.notes).toBe(notes);

    const audit = await prisma.auditLog.findFirst({
      where: { action: "privacy.retention_enforce", entityId: now.toISOString() },
      orderBy: { seq: "desc" },
    });
    const metadata = JSON.stringify(audit?.metadata);
    expect(metadata).toContain(finished.id);
    expect(metadata).not.toContain(email);
    expect(metadata).not.toContain(phone);
    expect(metadata).not.toContain(notes);
    expect(metadata).not.toContain("Hold Helper");
    expect(metadata).not.toContain("Hold Household");
  });

  it("aborts when the due set is larger than the threshold and writes no personal data", async () => {
    const now = new Date("2026-11-26T05:05:05.000Z");
    await prisma.enquiry.create({
      data: {
        kind: "contact",
        name: `Hold Enquiry ${stamp}`,
        email: `ask-${stamp}@harbourlight.example`,
        message: notes,
        createdAt: new Date("2018-01-01"),
      },
    });
    const report = await runRetention({ now, enforce: true, maxDelete: 0, ip: "test" });
    expect(report.aborted).toBe(true);
    expect(report.enforced).toBe(false);
    expect(report.processed.enquiries).toBe(0);
    expect(await prisma.enquiry.count({ where: { email: `ask-${stamp}@harbourlight.example` } })).toBe(1);
    const audit = await prisma.auditLog.findFirst({
      where: { action: "privacy.retention_aborted", entityId: now.toISOString() },
      orderBy: { seq: "desc" },
    });
    const metadata = JSON.stringify(audit?.metadata);
    expect(metadata).toContain("maxDelete");
    expect(metadata).not.toContain(email);
    expect(metadata).not.toContain(notes);
    expect(metadata).not.toContain("Hold Enquiry");
  });

  it("logs the production opt-out and does not delete", async () => {
    const now = new Date("2026-11-26T06:06:06.000Z");
    const env = process.env as Record<string, string | undefined>;
    const previousNode = env.NODE_ENV;
    const previousFlag = env.RETENTION_ENFORCE;
    env.NODE_ENV = "production";
    env.RETENTION_ENFORCE = "false";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const report = await runRetention({ now, ip: "test" });
      expect(report.enforced).toBe(false);
      expect(report.aborted).toBe(false);
      expect(report.processed.enquiries).toBe(0);
      expect(await prisma.enquiry.count({ where: { email: `ask-${stamp}@harbourlight.example` } })).toBe(1);
      expect(warn.mock.calls.some((call) => String(call[0]).includes(RETENTION_OPT_OUT_WARNING))).toBe(true);
      const audit = await prisma.auditLog.findFirst({
        where: { action: "privacy.retention_dry_run", entityId: now.toISOString() },
        orderBy: { seq: "desc" },
      });
      expect(JSON.stringify(audit?.metadata)).not.toContain(email);
    } finally {
      env.NODE_ENV = previousNode;
      if (previousFlag === undefined) delete env.RETENTION_ENFORCE;
      else env.RETENTION_ENFORCE = previousFlag;
      warn.mockRestore();
    }
  });
});
