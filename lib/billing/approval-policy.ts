import { createHash } from "node:crypto";
import { z } from "zod";
import { formatSgd } from "@/lib/billing/money";

const DEFAULT_TTL_HOURS = 72;
const MAX_TTL_HOURS = 24 * 14;

export const billingPayloadSchema = z.discriminatedUnion("kind", [
  z
    .object({
      v: z.literal(1),
      kind: z.literal("invoice_status"),
      invoiceId: z.string().min(1),
      number: z.string().min(1),
      fromStatus: z.string().min(1),
      toStatus: z.enum(["DRAFT", "ISSUED", "VOID"]),
      amountCents: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      kind: z.literal("payment"),
      invoiceId: z.string().min(1),
      number: z.string().min(1),
      amountCents: z.number().int().positive(),
      paidOn: z.string().min(1),
      method: z.enum(["BANK_TRANSFER", "PAYNOW", "CASH", "CHEQUE", "OTHER"]),
      reference: z.string().max(80),
      notes: z.string().max(500),
    })
    .strict(),
  z
    .object({
      v: z.literal(1),
      kind: z.literal("contract_fee"),
      contractId: z.string().min(1),
      feeCents: z.number().int().positive(),
      previousFeeCents: z.number().int().nonnegative(),
    })
    .strict(),
]);

export type BillingPayload = z.infer<typeof billingPayloadSchema>;

export type MakerCheckerConfig = {
  breakGlass: boolean;
  thresholdCents: number | null;
  ttlMs: number;
};

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(entries.map(([key, entry]) => [key, sortValue(entry)]));
  }
  return value;
}

export function canonicalPayload(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

export function payloadHash(value: unknown): string {
  return createHash("sha256").update(canonicalPayload(value)).digest("hex");
}

/** True only for the explicit on-switches. Unset and every other value stay off. */
export function breakGlassEnabled(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "true" || value === "1" || value === "on";
}

/**
 * A positive integer is the amount below which approval is skipped.
 * Unset, zero, and anything that is not a positive integer mean every amount needs approval.
 */
export function approvalThresholdCents(raw: string | undefined): number | null {
  const value = (raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

export function approvalTtlMs(raw: string | undefined): number {
  const value = (raw ?? "").trim();
  if (!/^[1-9]\d*$/.test(value)) return DEFAULT_TTL_HOURS * 60 * 60 * 1000;
  const hours = Number(value);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > MAX_TTL_HOURS) {
    return DEFAULT_TTL_HOURS * 60 * 60 * 1000;
  }
  return hours * 60 * 60 * 1000;
}

export function makerCheckerConfig(env: Record<string, string | undefined> = process.env): MakerCheckerConfig {
  return {
    breakGlass: breakGlassEnabled(env.BILLING_MAKER_CHECKER_BREAK_GLASS),
    thresholdCents: approvalThresholdCents(env.BILLING_APPROVAL_THRESHOLD_CENTS),
    ttlMs: approvalTtlMs(env.BILLING_APPROVAL_TTL_HOURS),
  };
}

/** Amounts strictly below a configured threshold skip approval. The default is to require it. */
export function approvalRequired(amountCents: number, config: MakerCheckerConfig): boolean {
  if (config.thresholdCents == null) return true;
  return amountCents >= config.thresholdCents;
}

export function isSelfApproval(makerId: string, checkerId: string): boolean {
  return makerId === checkerId;
}

export function approvalSummary(payload: BillingPayload): string[] {
  if (payload.kind === "invoice_status") {
    const verb = payload.toStatus === "ISSUED" ? "Issue" : payload.toStatus === "VOID" ? "Void" : "Return to draft";
    return [
      `${verb} ${payload.number}`,
      `Status ${payload.fromStatus} → ${payload.toStatus}`,
      `Amount ${formatSgd(payload.amountCents)}`,
    ];
  }
  if (payload.kind === "payment") {
    const lines = [
      `Record ${formatSgd(payload.amountCents)} on ${payload.number}`,
      `Method ${payload.method}`,
      `Paid on ${payload.paidOn.slice(0, 10)}`,
    ];
    if (payload.reference) lines.push(`Reference ${payload.reference}`);
    return lines;
  }
  return [
    "Change the contract fee",
    `Fee ${formatSgd(payload.previousFeeCents)} → ${formatSgd(payload.feeCents)}`,
  ];
}

export function gateAmountCents(payload: BillingPayload): number {
  if (payload.kind === "contract_fee") return Math.max(payload.previousFeeCents, payload.feeCents);
  return payload.amountCents;
}

export function actionForPayload(payload: BillingPayload): "INVOICE_ISSUE" | "INVOICE_VOID" | "INVOICE_REOPEN" | "CONTRACT_FEE" | "PAYMENT_RECORD" {
  if (payload.kind === "payment") return "PAYMENT_RECORD";
  if (payload.kind === "contract_fee") return "CONTRACT_FEE";
  if (payload.toStatus === "ISSUED") return "INVOICE_ISSUE";
  if (payload.toStatus === "VOID") return "INVOICE_VOID";
  return "INVOICE_REOPEN";
}

export function entityForPayload(payload: BillingPayload): { entityType: "Invoice" | "ServiceContract"; entityId: string } {
  if (payload.kind === "contract_fee") return { entityType: "ServiceContract", entityId: payload.contractId };
  return { entityType: "Invoice", entityId: payload.invoiceId };
}
