import { Prisma, type BillingApprovalAction, type BillingApprovalStatus } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { logEvent } from "@/lib/log";
import { assertEmployerAssignment } from "@/lib/security/access-control";
import { hasPermission, type Role } from "@/lib/security/rbac";
import {
  actionForPayload,
  approvalRequired,
  approvalSummary,
  billingPayloadSchema,
  canonicalPayload,
  entityForPayload,
  gateAmountCents,
  makerCheckerConfig,
  payloadHash,
  type BillingPayload,
} from "@/lib/billing/approval-policy";

export type Tx = Prisma.TransactionClient;

export type HoldResult =
  | { kind: "apply"; via: "threshold" }
  | { kind: "pending"; approvalId: string; payloadHash: string; payload: BillingPayload }
  | { kind: "break_glass"; approvalId: string }
  | { kind: "blocked"; error: string };

type LockedApproval = {
  id: string;
  action: BillingApprovalAction;
  status: BillingApprovalStatus;
  makerId: string;
  employerId: string;
  entityType: string;
  entityId: string;
  amountCents: number;
  payload: Prisma.JsonValue;
  payloadHash: string;
  expiresAt: Date;
};

const PENDING_NOTE = "Submitted for a second person to approve.";

export function pendingNote(): string {
  return PENDING_NOTE;
}

/**
 * Insert a hold inside the caller's billing transaction.
 * The caller applies the financial write only for "apply" and "break_glass".
 */
export async function holdBillingEffect(
  tx: Tx,
  input: { makerId: string; employerId: string; payload: BillingPayload; now?: Date },
): Promise<HoldResult> {
  const config = makerCheckerConfig();
  const action = actionForPayload(input.payload);
  const { entityType, entityId } = entityForPayload(input.payload);
  const hash = payloadHash(input.payload);
  const amountCents = gateAmountCents(input.payload);
  const now = input.now ?? new Date();

  if (action !== "PAYMENT_RECORD") {
    const existing = await tx.billingApproval.findFirst({
      where: { entityType, entityId, action, status: "PENDING" },
      select: { id: true, payloadHash: true },
    });
    if (existing) {
      if (existing.payloadHash === hash) {
        return { kind: "pending", approvalId: existing.id, payloadHash: hash, payload: input.payload };
      }
      return { kind: "blocked", error: "A different change is already waiting for approval." };
    }
  }

  if (!approvalRequired(amountCents, config)) {
    return { kind: "apply", via: "threshold" };
  }

  const summary = approvalSummary(input.payload);
  if (config.breakGlass) {
    const row = await tx.billingApproval.create({
      data: {
        action,
        status: "APPROVED",
        makerId: input.makerId,
        employerId: input.employerId,
        entityType,
        entityId,
        amountCents,
        payload: input.payload as Prisma.InputJsonValue,
        payloadHash: hash,
        summary,
        breakGlass: true,
        expiresAt: new Date(now.getTime() + config.ttlMs),
        decidedAt: now,
      },
    });
    return { kind: "break_glass", approvalId: row.id };
  }

  const row = await tx.billingApproval.create({
    data: {
      action,
      status: "PENDING",
      makerId: input.makerId,
      employerId: input.employerId,
      entityType,
      entityId,
      amountCents,
      payload: input.payload as Prisma.InputJsonValue,
      payloadHash: hash,
      summary,
      expiresAt: new Date(now.getTime() + config.ttlMs),
    },
  });
  return { kind: "pending", approvalId: row.id, payloadHash: hash, payload: input.payload };
}

export async function lockBillingApproval(tx: Tx, id: string): Promise<LockedApproval | null> {
  const rows = await tx.$queryRaw<LockedApproval[]>`
    SELECT "id", "action", "status", "makerId", "employerId", "entityType", "entityId",
           "amountCents", "payload", "payloadHash", "expiresAt"
    FROM "BillingApproval"
    WHERE "id" = ${id}
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

export function hashesMatch(storedPayload: unknown, storedHash: string, submitted: unknown): boolean {
  if (!/^[a-f0-9]{64}$/.test(storedHash)) return false;
  return payloadHash(submitted) === storedHash && payloadHash(storedPayload) === storedHash;
}

export function parseStoredPayload(value: unknown): BillingPayload | null {
  const parsed = billingPayloadSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function auditApproval(entry: {
  actorId?: string | null;
  action:
    | "billing.approval_requested"
    | "billing.approval_approved"
    | "billing.approval_rejected"
    | "billing.approval_expired"
    | "billing.approval_break_glass"
    | "billing.approval_tampered"
    | "billing.approval_denied";
  approvalId: string;
  entityType: string;
  entityId: string;
  amountCents: number;
  billingAction: string;
  ip?: string | null;
  reasonCode?: string;
  breakGlass?: boolean;
}) {
  await writeAudit({
    actorId: entry.actorId,
    action: entry.action,
    entityType: "BillingApproval",
    entityId: entry.approvalId,
    ip: entry.ip,
    metadata: {
      approvalId: entry.approvalId,
      action: entry.billingAction,
      amountCents: entry.amountCents,
      entityType: entry.entityType,
      entityId: entry.entityId,
      ...(entry.reasonCode ? { reasonCode: entry.reasonCode } : {}),
      ...(entry.breakGlass ? { breakGlass: true } : {}),
    },
  });
}

export async function noteBreakGlass(input: { approvalId: string; billingAction: string; amountCents: number }) {
  logEvent("warn", "billing.approval_break_glass", {
    approvalId: input.approvalId,
    action: input.billingAction,
    amountCents: input.amountCents,
  });
}

/** Mark due pending rows expired. Safe to run more than once. */
export async function expireBillingApprovals(now = new Date()): Promise<number> {
  const due = await prisma.billingApproval.findMany({
    where: { status: "PENDING", expiresAt: { lte: now } },
    select: { id: true, action: true, amountCents: true, entityType: true, entityId: true },
    take: 100,
  });
  let expired = 0;
  for (const row of due) {
    const updated = await prisma.billingApproval.updateMany({
      where: { id: row.id, status: "PENDING", expiresAt: { lte: now } },
      data: { status: "EXPIRED", decidedAt: now },
    });
    if (updated.count !== 1) continue;
    expired += 1;
    await auditApproval({
      action: "billing.approval_expired",
      approvalId: row.id,
      billingAction: row.action,
      amountCents: row.amountCents,
      entityType: row.entityType,
      entityId: row.entityId,
    });
  }
  return expired;
}

export type ApprovalView = {
  id: string;
  action: BillingApprovalAction;
  status: BillingApprovalStatus;
  amountCents: number;
  summary: string[];
  payload: BillingPayload | null;
  payloadHash: string;
  reason: string;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
  makerId: string;
  makerName: string;
  entityType: string;
  entityId: string;
  breakGlass: boolean;
};

function asSummary(value: Prisma.JsonValue): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((line): line is string => typeof line === "string");
}

function toView(row: {
  id: string;
  action: BillingApprovalAction;
  status: BillingApprovalStatus;
  amountCents: number;
  summary: Prisma.JsonValue;
  payload: Prisma.JsonValue;
  payloadHash: string;
  reason: string;
  expiresAt: Date;
  createdAt: Date;
  decidedAt: Date | null;
  makerId: string;
  maker: { name: string };
  entityType: string;
  entityId: string;
  breakGlass: boolean;
}): ApprovalView {
  return {
    id: row.id,
    action: row.action,
    status: row.status,
    amountCents: row.amountCents,
    summary: asSummary(row.summary),
    payload: parseStoredPayload(row.payload),
    payloadHash: row.payloadHash,
    reason: row.reason,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    makerId: row.makerId,
    makerName: row.maker.name,
    entityType: row.entityType,
    entityId: row.entityId,
    breakGlass: row.breakGlass,
  };
}

const viewSelect = {
  id: true,
  action: true,
  status: true,
  amountCents: true,
  summary: true,
  payload: true,
  payloadHash: true,
  reason: true,
  expiresAt: true,
  createdAt: true,
  decidedAt: true,
  makerId: true,
  maker: { select: { name: true } },
  employerId: true,
  entityType: true,
  entityId: true,
  breakGlass: true,
} as const;

export async function listBillingApprovals(input: { userId: string; role: Role }) {
  await expireBillingApprovals();
  const [pending, recent] = await Promise.all([
    prisma.billingApproval.findMany({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      take: 100,
      select: viewSelect,
    }),
    prisma.billingApproval.findMany({
      where: {
        status: { in: ["APPROVED", "REJECTED", "EXPIRED"] },
        OR: [{ makerId: input.userId }, { checkerId: input.userId }],
      },
      orderBy: { decidedAt: "desc" },
      take: 20,
      select: viewSelect,
    }),
  ]);
  const submissions = pending.filter((row) => row.makerId === input.userId).map(toView);
  let queueRows = pending.filter((row) => row.makerId !== input.userId);
  if (!hasPermission(input.role, "billing:approve")) {
    queueRows = [];
  } else if (input.role !== "ADMIN") {
    const allowed = [];
    for (const row of queueRows) {
      const scope = await assertEmployerAssignment({
        role: input.role,
        staffId: input.userId,
        employerId: row.employerId,
      });
      if (scope.ok) allowed.push(row);
    }
    queueRows = allowed;
  }
  return {
    submissions,
    queue: queueRows.map(toView),
    recent: recent.map(toView),
  };
}

export function submittedPayload(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export { canonicalPayload };
