import { describe, expect, it } from "vitest";
import {
  approvalRequired,
  approvalThresholdCents,
  approvalTtlMs,
  breakGlassEnabled,
  canonicalPayload,
  gateAmountCents,
  isSelfApproval,
  makerCheckerConfig,
  payloadHash,
} from "@/lib/billing/approval-policy";
import { hasPermission } from "@/lib/security/rbac";

describe("billing approval policy", () => {
  it("hashes the same object regardless of key order", () => {
    const left = { v: 1, kind: "payment", amountCents: 100, invoiceId: "a" };
    const right = { invoiceId: "a", amountCents: 100, kind: "payment", v: 1 };
    expect(payloadHash(left)).toBe(payloadHash(right));
    expect(canonicalPayload(left)).toBe(canonicalPayload(right));
  });

  it("changes the hash when an amount changes", () => {
    const base = { v: 1, kind: "invoice_status", amountCents: 100 };
    expect(payloadHash(base)).not.toBe(payloadHash({ ...base, amountCents: 101 }));
  });

  it("requires approval unless a positive threshold is set and the amount is below it", () => {
    expect(approvalThresholdCents(undefined)).toBeNull();
    expect(approvalThresholdCents("")).toBeNull();
    expect(approvalThresholdCents("0")).toBeNull();
    expect(approvalThresholdCents("-5")).toBeNull();
    expect(approvalThresholdCents("1.5")).toBeNull();
    expect(approvalThresholdCents("5000")).toBe(5000);
    const always = makerCheckerConfig({});
    expect(approvalRequired(1, always)).toBe(true);
    const threshold = makerCheckerConfig({ BILLING_APPROVAL_THRESHOLD_CENTS: "5000" });
    expect(approvalRequired(4999, threshold)).toBe(false);
    expect(approvalRequired(5000, threshold)).toBe(true);
  });

  it("uses 72 hours unless the ttl is an integer from 1 to 336", () => {
    expect(approvalTtlMs(undefined)).toBe(72 * 60 * 60 * 1000);
    expect(approvalTtlMs("0")).toBe(72 * 60 * 60 * 1000);
    expect(approvalTtlMs("337")).toBe(72 * 60 * 60 * 1000);
    expect(approvalTtlMs("24")).toBe(24 * 60 * 60 * 1000);
  });

  it("enables break glass only for true, 1, or on", () => {
    expect(breakGlassEnabled(undefined)).toBe(false);
    expect(breakGlassEnabled("false")).toBe(false);
    expect(breakGlassEnabled("yes")).toBe(false);
    expect(breakGlassEnabled("TRUE")).toBe(true);
    expect(breakGlassEnabled("1")).toBe(true);
    expect(breakGlassEnabled("on")).toBe(true);
    expect(makerCheckerConfig({}).breakGlass).toBe(false);
  });

  it("compares a fee change against the larger of the two fees", () => {
    expect(gateAmountCents({ v: 1, kind: "contract_fee", contractId: "c", feeCents: 100, previousFeeCents: 900 })).toBe(900);
    expect(gateAmountCents({ v: 1, kind: "payment", invoiceId: "i", number: "n", amountCents: 40, paidOn: "2026-12-02T00:00:00.000Z", method: "CASH", reference: "", notes: "" })).toBe(40);
  });

  it("blocks the maker and limits the approver permission to admin and staff", () => {
    expect(isSelfApproval("same", "same")).toBe(true);
    expect(isSelfApproval("maker", "checker")).toBe(false);
    expect(hasPermission("ADMIN", "billing:approve")).toBe(true);
    expect(hasPermission("STAFF", "billing:approve")).toBe(true);
    expect(hasPermission("EMPLOYER", "billing:approve")).toBe(false);
    expect(hasPermission("CANDIDATE", "billing:approve")).toBe(false);
  });
});
