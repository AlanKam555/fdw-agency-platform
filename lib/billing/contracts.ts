import { randomBytes } from "node:crypto";
import { Prisma, type ContractStatus, type InvoiceStatus, type RecordedPaymentMethod } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";

const reference = (prefix: string) => `${prefix}-${randomBytes(4).toString("hex").toUpperCase()}`;

type Tx = Prisma.TransactionClient;

const SERIALIZABLE = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 5_000,
  timeout: 10_000,
} as const;

function isSerializationFailure(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /40001|serialization failure|could not serialize/i.test(message);
}

async function withBillingTransaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.$transaction(run, SERIALIZABLE);
    } catch (error) {
      if (attempt < 2 && isSerializationFailure(error)) continue;
      throw error;
    }
  }
  throw new Error("Billing transaction failed after retries.");
}

type Actor = { actorId: string; ip?: string | null };

export async function createContract(input: {
  employerId: string;
  title: string;
  feeCents: number;
  startsOn: Date;
  endsOn?: Date;
  notes: string;
} & Actor) {
  const employer = await prisma.employer.findUnique({
    where: { id: input.employerId },
    select: { id: true },
  });
  if (!employer) return { ok: false as const, status: 404, error: "Employer not found." };
  const row = await prisma.serviceContract.create({
    data: {
      employerId: employer.id,
      reference: reference("SC"),
      title: input.title,
      feeCents: input.feeCents,
      currency: "SGD",
      startsOn: input.startsOn,
      endsOn: input.endsOn,
      notes: input.notes,
      createdById: input.actorId,
    },
  });
  await writeAudit({
    actorId: input.actorId,
    action: "billing.contract_created",
    entityType: "ServiceContract",
    entityId: row.id,
    metadata: { employerId: employer.id, feeCents: row.feeCents, reference: row.reference },
    ip: input.ip,
  });
  return { ok: true as const, contract: row };
}

export async function updateContract(input: {
  id: string;
  title?: string;
  feeCents?: number;
  status?: ContractStatus;
  endsOn?: Date;
  notes?: string;
} & Actor) {
  const updated = await withBillingTransaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ServiceContract" WHERE "id" = ${input.id} FOR UPDATE
    `;
    if (!locked[0]) return null;
    if (input.feeCents != null) {
      const invoices = await tx.invoice.findMany({
        where: { contractId: input.id },
        select: { amountCents: true, status: true },
      });
      const billed = invoices.filter((invoice) => invoice.status !== "VOID").reduce((sum, invoice) => sum + invoice.amountCents, 0);
      if (input.feeCents < billed) {
        return { conflict: true as const };
      }
    }
    return tx.serviceContract.update({
      where: { id: input.id },
      data: {
        title: input.title,
        feeCents: input.feeCents,
        status: input.status,
        endsOn: input.endsOn,
        notes: input.notes,
      },
    });
  });
  if (!updated) return { ok: false as const, status: 404, error: "Contract not found." };
  if ("conflict" in updated) {
    return { ok: false as const, status: 400, error: "The fee cannot be lower than invoices already on the contract." };
  }
  await writeAudit({
    actorId: input.actorId,
    action: "billing.contract_updated",
    entityType: "ServiceContract",
    entityId: updated.id,
    metadata: {
      status: updated.status,
      feeCents: updated.feeCents,
    },
    ip: input.ip,
  });
  return { ok: true as const, contract: updated };
}

export async function createInvoice(input: {
  contractId: string;
  amountCents: number;
  issuedOn?: Date;
  dueOn?: Date;
  notes: string;
} & Actor) {
  const created = await withBillingTransaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; feeCents: number }>>`
      SELECT "id", "feeCents" FROM "ServiceContract" WHERE "id" = ${input.contractId} FOR UPDATE
    `;
    const contract = locked[0];
    if (!contract) return { missing: true as const };
    const invoices = await tx.invoice.findMany({
      where: { contractId: contract.id },
      select: { amountCents: true, status: true },
    });
    const billed = invoices.filter((invoice) => invoice.status !== "VOID").reduce((sum, invoice) => sum + invoice.amountCents, 0);
    if (billed + input.amountCents > contract.feeCents) return { over: true as const };
    const row = await tx.invoice.create({
      data: {
        contractId: contract.id,
        number: reference("INV"),
        amountCents: input.amountCents,
        currency: "SGD",
        issuedOn: input.issuedOn,
        dueOn: input.dueOn,
        notes: input.notes,
        createdById: input.actorId,
      },
    });
    return { row };
  });
  if ("missing" in created) return { ok: false as const, status: 404, error: "Contract not found." };
  if ("over" in created) {
    return { ok: false as const, status: 400, error: "Invoices would exceed the contract fee. Raise the fee first." };
  }
  const row = created.row;
  await writeAudit({
    actorId: input.actorId,
    action: "billing.invoice_created",
    entityType: "Invoice",
    entityId: row.id,
    metadata: { contractId: row.contractId, amountCents: row.amountCents, number: row.number },
    ip: input.ip,
  });
  return { ok: true as const, invoice: row };
}

export async function updateInvoiceStatus(input: { id: string; status: "DRAFT" | "ISSUED" | "VOID" } & Actor) {
  const updated = await withBillingTransaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; status: InvoiceStatus; amountCents: number }>>`
      SELECT "id", "status", "amountCents" FROM "Invoice" WHERE "id" = ${input.id} FOR UPDATE
    `;
    const row = locked[0];
    if (!row) return { missing: true as const };
    const payments = await tx.paymentRecord.count({ where: { invoiceId: row.id } });
    if (payments > 0) return { paid: true as const };
    if (row.status === "PAID") return { closed: true as const };
    return tx.invoice.update({
      where: { id: row.id },
      data: { status: input.status },
    });
  });
  if ("missing" in updated) return { ok: false as const, status: 404, error: "Invoice not found." };
  if ("paid" in updated) return { ok: false as const, status: 400, error: "This invoice has payments. Leave it on file." };
  if ("closed" in updated) return { ok: false as const, status: 400, error: "A paid invoice stays on file." };
  await writeAudit({
    actorId: input.actorId,
    action: "billing.invoice_updated",
    entityType: "Invoice",
    entityId: updated.id,
    metadata: { status: updated.status, amountCents: updated.amountCents },
    ip: input.ip,
  });
  return { ok: true as const, invoice: updated };
}

export async function recordPayment(input: {
  invoiceId: string;
  amountCents: number;
  paidOn: Date;
  method: RecordedPaymentMethod;
  reference: string;
  notes: string;
} & Actor) {
  const recorded = await withBillingTransaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; status: InvoiceStatus; amountCents: number }>>`
      SELECT "id", "status", "amountCents" FROM "Invoice" WHERE "id" = ${input.invoiceId} FOR UPDATE
    `;
    const invoice = locked[0];
    if (!invoice) return { missing: true as const };
    if (invoice.status === "DRAFT" || invoice.status === "VOID") return { unissued: true as const };
    const payments = await tx.paymentRecord.findMany({
      where: { invoiceId: invoice.id },
      select: { amountCents: true },
    });
    const paid = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
    if (paid + input.amountCents > invoice.amountCents) return { over: true as const };
    const nextStatus: InvoiceStatus = paid + input.amountCents === invoice.amountCents ? "PAID" : "ISSUED";
    const payment = await tx.paymentRecord.create({
      data: {
        invoiceId: invoice.id,
        amountCents: input.amountCents,
        paidOn: input.paidOn,
        method: input.method,
        reference: input.reference,
        notes: input.notes,
        recordedById: input.actorId,
      },
    });
    if (nextStatus !== invoice.status) {
      await tx.invoice.update({ where: { id: invoice.id }, data: { status: nextStatus } });
    }
    return { payment, nextStatus, invoiceId: invoice.id };
  });
  if ("missing" in recorded) return { ok: false as const, status: 404, error: "Invoice not found." };
  if ("unissued" in recorded) {
    return { ok: false as const, status: 400, error: "Issue the invoice before recording a payment." };
  }
  if ("over" in recorded) {
    return { ok: false as const, status: 400, error: "That payment would exceed the invoice amount." };
  }
  const { payment, nextStatus, invoiceId } = recorded;
  await writeAudit({
    actorId: input.actorId,
    action: "billing.payment_recorded",
    entityType: "PaymentRecord",
    entityId: payment.id,
    metadata: {
      invoiceId,
      amountCents: payment.amountCents,
      method: payment.method,
      invoiceStatus: nextStatus,
    },
    ip: input.ip,
  });
  return { ok: true as const, payment, invoiceStatus: nextStatus };
}
