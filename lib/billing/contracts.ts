import { randomBytes } from "node:crypto";
import { Prisma, type ContractStatus, type InvoiceStatus, type RecordedPaymentMethod } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { actionForPayload, type BillingPayload } from "@/lib/billing/approval-policy";
import { auditApproval, holdBillingEffect, noteBreakGlass, pendingNote, type HoldResult } from "@/lib/billing/approvals";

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

export async function withBillingTransaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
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

type InvoiceLock = { id: string; status: string; amountCents: number };

async function loadInvoiceForUpdate(tx: Tx, id: string): Promise<
  | { ok: false; status: 404 | 400; error: string }
  | { ok: true; row: InvoiceLock; number: string; employerId: string }
> {
  const locked = await tx.$queryRaw<InvoiceLock[]>`
    SELECT "id", "status", "amountCents" FROM "Invoice" WHERE "id" = ${id} FOR UPDATE
  `;
  const row = locked[0];
  if (!row) return { ok: false, status: 404, error: "Invoice not found." };
  const payments = await tx.paymentRecord.count({ where: { invoiceId: row.id } });
  if (payments > 0) return { ok: false, status: 400, error: "This invoice has payments. Leave it on file." };
  if (row.status === "PAID") return { ok: false, status: 400, error: "A paid invoice stays on file." };
  const detail = await tx.invoice.findUnique({
    where: { id: row.id },
    select: { number: true, contract: { select: { employerId: true } } },
  });
  if (!detail) return { ok: false, status: 404, error: "Invoice not found." };
  return { ok: true, row, number: detail.number, employerId: detail.contract.employerId };
}

export async function applyInvoiceStatusTx(
  tx: Tx,
  input: { id: string; status: "DRAFT" | "ISSUED" | "VOID"; expectedFrom?: string; expectedAmount?: number },
): Promise<{ ok: false; error: string } | { ok: true; status: string; amountCents: number }> {
  const loaded = await loadInvoiceForUpdate(tx, input.id);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  if (input.expectedAmount != null && loaded.row.amountCents !== input.expectedAmount) {
    return { ok: false, error: "The invoice amount changed after this request was submitted." };
  }
  if (loaded.row.status === input.status) {
    return { ok: true, status: loaded.row.status, amountCents: loaded.row.amountCents };
  }
  if (input.expectedFrom && loaded.row.status !== input.expectedFrom) {
    return { ok: false, error: "The invoice status changed after this request was submitted." };
  }
  const updated = await tx.invoice.update({
    where: { id: loaded.row.id },
    data: { status: input.status },
  });
  return { ok: true, status: updated.status, amountCents: updated.amountCents };
}

async function loadInvoiceForPayment(tx: Tx, invoiceId: string): Promise<
  | { ok: false; status: 404 | 400; error: string }
  | { ok: true; row: InvoiceLock; number: string; employerId: string; paid: number }
> {
  const locked = await tx.$queryRaw<InvoiceLock[]>`
    SELECT "id", "status", "amountCents" FROM "Invoice" WHERE "id" = ${invoiceId} FOR UPDATE
  `;
  const row = locked[0];
  if (!row) return { ok: false, status: 404, error: "Invoice not found." };
  if (row.status === "DRAFT" || row.status === "VOID") {
    return { ok: false, status: 400, error: "Issue the invoice before recording a payment." };
  }
  const detail = await tx.invoice.findUnique({
    where: { id: row.id },
    select: { number: true, contract: { select: { employerId: true } } },
  });
  if (!detail) return { ok: false, status: 404, error: "Invoice not found." };
  const payments = await tx.paymentRecord.findMany({
    where: { invoiceId: row.id },
    select: { amountCents: true },
  });
  const paid = payments.reduce((sum, payment) => sum + payment.amountCents, 0);
  return { ok: true, row, number: detail.number, employerId: detail.contract.employerId, paid };
}

export async function applyPaymentTx(
  tx: Tx,
  input: {
    invoiceId: string;
    amountCents: number;
    paidOn: Date;
    method: RecordedPaymentMethod;
    reference: string;
    notes: string;
    recordedById: string;
  },
): Promise<
  | { ok: false; error: string }
  | { ok: true; paymentId: string; invoiceId: string; amountCents: number; method: string; invoiceStatus: string }
> {
  const loaded = await loadInvoiceForPayment(tx, input.invoiceId);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  if (loaded.paid + input.amountCents > loaded.row.amountCents) {
    return { ok: false, error: "That payment would exceed the invoice amount." };
  }
  const payment = await tx.paymentRecord.create({
    data: {
      invoiceId: loaded.row.id,
      amountCents: input.amountCents,
      paidOn: input.paidOn,
      method: input.method,
      reference: input.reference,
      notes: input.notes,
      recordedById: input.recordedById,
    },
  });
  const nextStatus: InvoiceStatus = loaded.paid + input.amountCents === loaded.row.amountCents ? "PAID" : "ISSUED";
  if (nextStatus !== loaded.row.status) {
    await tx.invoice.update({ where: { id: loaded.row.id }, data: { status: nextStatus } });
  }
  return {
    ok: true,
    paymentId: payment.id,
    invoiceId: loaded.row.id,
    amountCents: input.amountCents,
    method: input.method,
    invoiceStatus: nextStatus,
  };
}

export async function applyContractFeeTx(
  tx: Tx,
  input: { contractId: string; feeCents: number },
): Promise<{ ok: false; error: string } | { ok: true; feeCents: number }> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "ServiceContract" WHERE "id" = ${input.contractId} FOR UPDATE
  `;
  if (!locked[0]) return { ok: false, error: "Contract not found." };
  const invoices = await tx.invoice.findMany({
    where: { contractId: input.contractId },
    select: { amountCents: true, status: true },
  });
  const billed = invoices.filter((invoice) => invoice.status !== "VOID").reduce((sum, invoice) => sum + invoice.amountCents, 0);
  if (input.feeCents < billed) {
    return { ok: false, error: "The fee cannot be lower than invoices already on the contract." };
  }
  const updated = await tx.serviceContract.update({
    where: { id: input.contractId },
    data: { feeCents: input.feeCents },
  });
  return { ok: true, feeCents: updated.feeCents };
}

type PendingBody = {
  pending: true;
  approvalId: string;
  payloadHash: string;
  payload: BillingPayload;
  note: string;
};

function pendingBody(hold: Extract<HoldResult, { kind: "pending" }>, note = pendingNote()): PendingBody {
  return {
    pending: true,
    approvalId: hold.approvalId,
    payloadHash: hold.payloadHash,
    payload: hold.payload,
    note,
  };
}

async function auditHold(input: {
  actorId: string;
  ip?: string | null;
  hold: HoldResult;
  payload: BillingPayload;
  entityType: string;
  entityId: string;
}) {
  if (input.hold.kind !== "pending" && input.hold.kind !== "break_glass") return;
  const amountCents = input.payload.kind === "contract_fee" ? Math.max(input.payload.previousFeeCents, input.payload.feeCents) : input.payload.amountCents;
  const billingAction = actionForPayload(input.payload);
  if (input.hold.kind === "break_glass") {
    noteBreakGlass({ approvalId: input.hold.approvalId, billingAction, amountCents });
  }
  await auditApproval({
    action: input.hold.kind === "pending" ? "billing.approval_requested" : "billing.approval_break_glass",
    approvalId: input.hold.approvalId,
    actorId: input.actorId,
    billingAction,
    amountCents,
    entityType: input.entityType,
    entityId: input.entityId,
    ip: input.ip,
    breakGlass: input.hold.kind === "break_glass",
  });
}

function approvalMeta(hold: HoldResult): Record<string, string | boolean> {
  if (hold.kind === "apply") return { approval: "below_threshold" };
  if (hold.kind === "break_glass") return { approvalId: hold.approvalId, approval: "break_glass" };
  return {};
}

export async function updateContract(input: {
  id: string;
  title?: string;
  feeCents?: number;
  status?: ContractStatus;
  endsOn?: Date;
  notes?: string;
} & Actor) {
  const outcome = await withBillingTransaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; feeCents: number; employerId: string }>>`
      SELECT "id", "feeCents", "employerId" FROM "ServiceContract" WHERE "id" = ${input.id} FOR UPDATE
    `;
    const current = locked[0];
    if (!current) return { missing: true as const };
    const data: { title?: string; feeCents?: number; status?: ContractStatus; endsOn?: Date; notes?: string } = {
      title: input.title,
      status: input.status,
      endsOn: input.endsOn,
      notes: input.notes,
    };
    let hold: HoldResult | null = null;
    let payload: BillingPayload | null = null;
    if (input.feeCents != null && input.feeCents !== current.feeCents) {
      const invoices = await tx.invoice.findMany({
        where: { contractId: input.id },
        select: { amountCents: true, status: true },
      });
      const billed = invoices.filter((invoice) => invoice.status !== "VOID").reduce((sum, invoice) => sum + invoice.amountCents, 0);
      if (input.feeCents < billed) return { conflict: true as const };
      const issued = invoices.some((invoice) => invoice.status === "ISSUED" || invoice.status === "PAID");
      if (issued) {
        payload = {
          v: 1,
          kind: "contract_fee",
          contractId: input.id,
          feeCents: input.feeCents,
          previousFeeCents: current.feeCents,
        };
        hold = await holdBillingEffect(tx, { makerId: input.actorId, employerId: current.employerId, payload });
        if (hold.kind === "blocked") return { blocked: hold.error };
        if (hold.kind !== "pending") data.feeCents = input.feeCents;
      } else {
        data.feeCents = input.feeCents;
      }
    }
    const contract = await tx.serviceContract.update({ where: { id: input.id }, data });
    return { contract, hold, payload };
  });
  if ("missing" in outcome) return { ok: false as const, status: 404, error: "Contract not found." };
  if ("conflict" in outcome) {
    return { ok: false as const, status: 400, error: "The fee cannot be lower than invoices already on the contract." };
  }
  if ("blocked" in outcome) return { ok: false as const, status: 409, error: outcome.blocked };
  if (outcome.hold && outcome.payload) {
    await auditHold({
      actorId: input.actorId,
      ip: input.ip,
      hold: outcome.hold,
      payload: outcome.payload,
      entityType: "ServiceContract",
      entityId: outcome.contract.id,
    });
  }
  await writeAudit({
    actorId: input.actorId,
    action: "billing.contract_updated",
    entityType: "ServiceContract",
    entityId: outcome.contract.id,
    metadata: {
      status: outcome.contract.status,
      feeCents: outcome.contract.feeCents,
      ...(outcome.hold ? approvalMeta(outcome.hold) : {}),
    },
    ip: input.ip,
  });
  if (outcome.hold?.kind === "pending") {
    return {
      ok: true as const,
      contract: outcome.contract,
      ...pendingBody(outcome.hold, "The fee change was submitted for approval. Other edits are saved."),
    };
  }
  return { ok: true as const, contract: outcome.contract };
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
  const outcome = await withBillingTransaction(async (tx) => {
    const loaded = await loadInvoiceForUpdate(tx, input.id);
    if (!loaded.ok) return loaded;
    if (loaded.row.status === input.status) {
      return { unchanged: true as const, status: loaded.row.status, amountCents: loaded.row.amountCents, id: loaded.row.id };
    }
    const payload: BillingPayload = {
      v: 1,
      kind: "invoice_status",
      invoiceId: loaded.row.id,
      number: loaded.number,
      fromStatus: loaded.row.status,
      toStatus: input.status,
      amountCents: loaded.row.amountCents,
    };
    const hold = await holdBillingEffect(tx, { makerId: input.actorId, employerId: loaded.employerId, payload });
    if (hold.kind === "blocked") return { blocked: hold.error };
    if (hold.kind === "pending") return { hold, payload };
    const applied = await applyInvoiceStatusTx(tx, {
      id: input.id,
      status: input.status,
      expectedFrom: loaded.row.status,
      expectedAmount: loaded.row.amountCents,
    });
    if (!applied.ok) throw new Error(applied.error);
    return { hold, payload, applied };
  });
  if (!("hold" in outcome)) {
    if ("unchanged" in outcome) {
      return { ok: true as const, invoice: { id: outcome.id, status: outcome.status, amountCents: outcome.amountCents } };
    }
    if ("blocked" in outcome) return { ok: false as const, status: 409 as const, error: outcome.blocked };
    return outcome;
  }
  const hold = outcome.hold;
  const payload = outcome.payload;
  if (!hold || !payload) throw new Error("Invoice status was not updated.");
  await auditHold({
    actorId: input.actorId,
    ip: input.ip,
    hold,
    payload,
    entityType: "Invoice",
    entityId: input.id,
  });
  if (hold.kind === "pending") return { ok: true as const, ...pendingBody(hold) };
  const applied = outcome.applied;
  if (!applied) throw new Error("Invoice status was not applied.");
  await writeAudit({
    actorId: input.actorId,
    action: "billing.invoice_updated",
    entityType: "Invoice",
    entityId: input.id,
    metadata: {
      status: applied.status,
      amountCents: applied.amountCents,
      ...approvalMeta(hold),
    },
    ip: input.ip,
  });
  return { ok: true as const, invoice: { id: input.id, status: applied.status, amountCents: applied.amountCents } };
}

export async function recordPayment(input: {
  invoiceId: string;
  amountCents: number;
  paidOn: Date;
  method: RecordedPaymentMethod;
  reference: string;
  notes: string;
} & Actor) {
  const outcome = await withBillingTransaction(async (tx) => {
    const loaded = await loadInvoiceForPayment(tx, input.invoiceId);
    if (!loaded.ok) return loaded;
    if (loaded.paid + input.amountCents > loaded.row.amountCents) {
      return { ok: false as const, status: 400 as const, error: "That payment would exceed the invoice amount." };
    }
    const payload: BillingPayload = {
      v: 1,
      kind: "payment",
      invoiceId: loaded.row.id,
      number: loaded.number,
      amountCents: input.amountCents,
      paidOn: input.paidOn.toISOString(),
      method: input.method,
      reference: input.reference,
      notes: input.notes,
    };
    const hold = await holdBillingEffect(tx, { makerId: input.actorId, employerId: loaded.employerId, payload });
    if (hold.kind === "pending") return { hold, payload };
    const applied = await applyPaymentTx(tx, {
      invoiceId: input.invoiceId,
      amountCents: input.amountCents,
      paidOn: input.paidOn,
      method: input.method,
      reference: input.reference,
      notes: input.notes,
      recordedById: input.actorId,
    });
    if (!applied.ok) throw new Error(applied.error);
    return { hold, payload, applied };
  });
  if (!("hold" in outcome)) return outcome;
  const hold = outcome.hold;
  const payload = outcome.payload;
  if (!hold || !payload) throw new Error("Payment was not recorded.");
  await auditHold({
    actorId: input.actorId,
    ip: input.ip,
    hold,
    payload,
    entityType: "Invoice",
    entityId: input.invoiceId,
  });
  if (hold.kind === "pending") return { ok: true as const, ...pendingBody(hold) };
  const applied = outcome.applied;
  if (!applied) throw new Error("Payment was not recorded.");
  await writeAudit({
    actorId: input.actorId,
    action: "billing.payment_recorded",
    entityType: "PaymentRecord",
    entityId: applied.paymentId,
    metadata: {
      invoiceId: applied.invoiceId,
      amountCents: applied.amountCents,
      method: applied.method,
      invoiceStatus: applied.invoiceStatus,
      ...approvalMeta(hold),
    },
    ip: input.ip,
  });
  return {
    ok: true as const,
    payment: { id: applied.paymentId, amountCents: applied.amountCents, method: applied.method },
    invoiceStatus: applied.invoiceStatus,
  };
}
