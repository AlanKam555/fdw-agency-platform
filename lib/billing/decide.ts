import type { RecordedPaymentMethod } from "@/generated/prisma/client";
import { writeAudit } from "@/lib/audit";
import { auditApproval, hashesMatch, lockBillingApproval, parseStoredPayload } from "@/lib/billing/approvals";
import { isSelfApproval } from "@/lib/billing/approval-policy";
import { applyContractFeeTx, applyInvoiceStatusTx, applyPaymentTx, withBillingTransaction } from "@/lib/billing/contracts";
import { assertEmployerAssignment } from "@/lib/security/access-control";
import { hasPermission, type Role } from "@/lib/security/rbac";

type Decision =
  | { ok: true; already: boolean; note: string }
  | { ok: false; status: number; error: string };

function reasonOk(reason: string | undefined): string | null {
  const trimmed = reason?.trim() ?? "";
  if (trimmed.length < 3 || trimmed.length > 500) return null;
  return trimmed;
}

async function auditEffect(input: {
  actorId: string;
  ip?: string | null;
  approvalId: string;
  effect:
    | { kind: "invoice"; invoiceId: string; status: string; amountCents: number }
    | { kind: "payment"; paymentId: string; invoiceId: string; amountCents: number; method: string; invoiceStatus: string }
    | { kind: "fee"; contractId: string; feeCents: number };
}) {
  if (input.effect.kind === "invoice") {
    await writeAudit({
      actorId: input.actorId,
      action: "billing.invoice_updated",
      entityType: "Invoice",
      entityId: input.effect.invoiceId,
      ip: input.ip,
      metadata: {
        status: input.effect.status,
        amountCents: input.effect.amountCents,
        approvalId: input.approvalId,
      },
    });
    return;
  }
  if (input.effect.kind === "payment") {
    await writeAudit({
      actorId: input.actorId,
      action: "billing.payment_recorded",
      entityType: "PaymentRecord",
      entityId: input.effect.paymentId,
      ip: input.ip,
      metadata: {
        invoiceId: input.effect.invoiceId,
        amountCents: input.effect.amountCents,
        method: input.effect.method,
        invoiceStatus: input.effect.invoiceStatus,
        approvalId: input.approvalId,
      },
    });
    return;
  }
  await writeAudit({
    actorId: input.actorId,
    action: "billing.contract_updated",
    entityType: "ServiceContract",
    entityId: input.effect.contractId,
    ip: input.ip,
    metadata: { feeCents: input.effect.feeCents, approvalId: input.approvalId },
  });
}

export async function decideBillingApproval(input: {
  id: string;
  checkerId: string;
  checkerRole: Role;
  decision: "approve" | "reject";
  payload?: unknown;
  reason?: string;
  ip?: string | null;
}): Promise<Decision> {
  const outcome = await withBillingTransaction(async (tx) => {
    const row = await lockBillingApproval(tx, input.id);
    if (!row) return { missing: true as const };
    if (input.decision === "approve" && row.status === "APPROVED") return { already: "approved" as const, row };
    if (input.decision === "reject" && row.status === "REJECTED") return { already: "rejected" as const, row };
    if (row.status !== "PENDING") return { closed: row.status, row };
    if (row.expiresAt.getTime() <= Date.now()) {
      await tx.billingApproval.update({
        where: { id: row.id },
        data: { status: "EXPIRED", decidedAt: new Date() },
      });
      return { expired: true as const, row };
    }
    if (isSelfApproval(row.makerId, input.checkerId)) return { deny: "self" as const, row };
    if (!hasPermission(input.checkerRole, "billing:approve")) return { deny: "role" as const, row };
    const scope = await assertEmployerAssignment({
      role: input.checkerRole,
      staffId: input.checkerId,
      employerId: row.employerId,
    });
    if (!scope.ok) return { deny: "scope" as const, row };

    if (input.decision === "reject") {
      const reason = reasonOk(input.reason);
      if (!reason) return { needsReason: true as const, row };
      const updated = await tx.billingApproval.updateMany({
        where: { id: row.id, status: "PENDING" },
        data: { status: "REJECTED", checkerId: input.checkerId, reason, decidedAt: new Date() },
      });
      if (updated.count !== 1) return { closed: "PENDING" as const, row };
      return { rejected: true as const, row, reason };
    }

    if (!hashesMatch(row.payload, row.payloadHash, input.payload)) return { tamper: true as const, row };
    const payload = parseStoredPayload(row.payload);
    if (!payload || payloadHashMatchesAction(payload, row.action) === false) return { tamper: true as const, row };

    const applied = await applyPayload(tx, payload, row.makerId);
    if (!applied.ok) return { stale: applied.error, row };
    const marked = await tx.billingApproval.updateMany({
      where: { id: row.id, status: "PENDING" },
      data: { status: "APPROVED", checkerId: input.checkerId, decidedAt: new Date() },
    });
    if (marked.count !== 1) throw new Error("Approval was no longer pending.");
    return { approved: true as const, row, effect: applied.effect };
  });

  if ("missing" in outcome) return { ok: false, status: 404, error: "Approval not found." };
  if ("already" in outcome) {
    return { ok: true, already: true, note: outcome.already === "approved" ? "Already approved." : "Already rejected." };
  }
  if ("expired" in outcome) {
    await auditApproval({
      action: "billing.approval_expired",
      approvalId: outcome.row.id,
      actorId: input.checkerId,
      billingAction: outcome.row.action,
      amountCents: outcome.row.amountCents,
      entityType: outcome.row.entityType,
      entityId: outcome.row.entityId,
      ip: input.ip,
    });
    return { ok: false, status: 409, error: "This request has expired." };
  }
  if ("deny" in outcome) {
    await auditApproval({
      action: "billing.approval_denied",
      approvalId: outcome.row.id,
      actorId: input.checkerId,
      billingAction: outcome.row.action,
      amountCents: outcome.row.amountCents,
      entityType: outcome.row.entityType,
      entityId: outcome.row.entityId,
      ip: input.ip,
      reasonCode: outcome.deny,
    });
    if (outcome.deny === "self") return { ok: false, status: 403, error: "You cannot approve your own request." };
    if (outcome.deny === "scope") return { ok: false, status: 403, error: "This file is not assigned to you." };
    return { ok: false, status: 403, error: "Forbidden." };
  }
  if ("needsReason" in outcome) return { ok: false, status: 400, error: "A rejection needs a reason." };
  if ("tamper" in outcome) {
    await auditApproval({
      action: "billing.approval_tampered",
      approvalId: outcome.row.id,
      actorId: input.checkerId,
      billingAction: outcome.row.action,
      amountCents: outcome.row.amountCents,
      entityType: outcome.row.entityType,
      entityId: outcome.row.entityId,
      ip: input.ip,
      reasonCode: "tamper",
    });
    return { ok: false, status: 409, error: "The approval details do not match the submitted request." };
  }
  if ("stale" in outcome) {
    await auditApproval({
      action: "billing.approval_denied",
      approvalId: outcome.row.id,
      actorId: input.checkerId,
      billingAction: outcome.row.action,
      amountCents: outcome.row.amountCents,
      entityType: outcome.row.entityType,
      entityId: outcome.row.entityId,
      ip: input.ip,
      reasonCode: "stale",
    });
    return { ok: false, status: 400, error: outcome.stale ?? "The request is out of date." };
  }
  if ("closed" in outcome) {
    return { ok: false, status: 409, error: "This request is no longer pending." };
  }
  if ("rejected" in outcome) {
    await auditApproval({
      action: "billing.approval_rejected",
      approvalId: outcome.row.id,
      actorId: input.checkerId,
      billingAction: outcome.row.action,
      amountCents: outcome.row.amountCents,
      entityType: outcome.row.entityType,
      entityId: outcome.row.entityId,
      ip: input.ip,
      reasonCode: "rejected",
    });
    return { ok: true, already: false, note: "Rejected. Nothing was changed." };
  }

  await auditApproval({
    action: "billing.approval_approved",
    approvalId: outcome.row.id,
    actorId: input.checkerId,
    billingAction: outcome.row.action,
    amountCents: outcome.row.amountCents,
    entityType: outcome.row.entityType,
    entityId: outcome.row.entityId,
    ip: input.ip,
  });
  await auditEffect({
    actorId: input.checkerId,
    ip: input.ip,
    approvalId: outcome.row.id,
    effect: outcome.effect,
  });
  return { ok: true, already: false, note: "Approved." };
}

function payloadHashMatchesAction(payload: NonNullable<ReturnType<typeof parseStoredPayload>>, action: string): boolean {
  if (!payload) return false;
  if (payload.kind === "payment") return action === "PAYMENT_RECORD";
  if (payload.kind === "contract_fee") return action === "CONTRACT_FEE";
  if (payload.toStatus === "ISSUED") return action === "INVOICE_ISSUE";
  if (payload.toStatus === "VOID") return action === "INVOICE_VOID";
  return action === "INVOICE_REOPEN";
}

async function applyPayload(
  tx: Parameters<typeof applyInvoiceStatusTx>[0],
  payload: NonNullable<ReturnType<typeof parseStoredPayload>>,
  makerId: string,
): Promise<
  | { ok: false; error: string }
  | {
      ok: true;
      effect:
        | { kind: "invoice"; invoiceId: string; status: string; amountCents: number }
        | { kind: "payment"; paymentId: string; invoiceId: string; amountCents: number; method: string; invoiceStatus: string }
        | { kind: "fee"; contractId: string; feeCents: number };
    }
> {
  if (payload.kind === "invoice_status") {
    const result = await applyInvoiceStatusTx(tx, {
      id: payload.invoiceId,
      status: payload.toStatus,
      expectedFrom: payload.fromStatus,
      expectedAmount: payload.amountCents,
    });
    if (!result.ok) return result;
    return {
      ok: true,
      effect: { kind: "invoice", invoiceId: payload.invoiceId, status: result.status, amountCents: result.amountCents },
    };
  }
  if (payload.kind === "payment") {
    const result = await applyPaymentTx(tx, {
      invoiceId: payload.invoiceId,
      amountCents: payload.amountCents,
      paidOn: new Date(payload.paidOn),
      method: payload.method as RecordedPaymentMethod,
      reference: payload.reference,
      notes: payload.notes,
      recordedById: makerId,
    });
    if (!result.ok) return result;
    return {
      ok: true,
      effect: {
        kind: "payment",
        paymentId: result.paymentId,
        invoiceId: result.invoiceId,
        amountCents: result.amountCents,
        method: result.method,
        invoiceStatus: result.invoiceStatus,
      },
    };
  }
  const result = await applyContractFeeTx(tx, { contractId: payload.contractId, feeCents: payload.feeCents });
  if (!result.ok) return result;
  return { ok: true, effect: { kind: "fee", contractId: payload.contractId, feeCents: result.feeCents } };
}
