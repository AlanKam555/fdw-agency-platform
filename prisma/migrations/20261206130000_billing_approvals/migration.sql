-- Maker-checker holds for invoice issue, void, reopen, contract fees, and payments.
-- Existing invoices and payments are left as they are. There is no backfill.

CREATE TYPE "BillingApprovalAction" AS ENUM ('INVOICE_ISSUE', 'INVOICE_VOID', 'INVOICE_REOPEN', 'CONTRACT_FEE', 'PAYMENT_RECORD');

CREATE TYPE "BillingApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED');

CREATE TABLE "BillingApproval" (
    "id" TEXT NOT NULL,
    "action" "BillingApprovalAction" NOT NULL,
    "status" "BillingApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "makerId" TEXT NOT NULL,
    "checkerId" TEXT,
    "employerId" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "summary" JSONB NOT NULL,
    "reason" TEXT NOT NULL DEFAULT '',
    "breakGlass" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingApproval_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BillingApproval_status_expiresAt_idx" ON "BillingApproval"("status", "expiresAt");
CREATE INDEX "BillingApproval_makerId_status_idx" ON "BillingApproval"("makerId", "status");
CREATE INDEX "BillingApproval_employerId_idx" ON "BillingApproval"("employerId");
CREATE INDEX "BillingApproval_entityType_entityId_status_idx" ON "BillingApproval"("entityType", "entityId", "status");

ALTER TABLE "BillingApproval" ADD CONSTRAINT "BillingApproval_makerId_fkey" FOREIGN KEY ("makerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BillingApproval" ADD CONSTRAINT "BillingApproval_checkerId_fkey" FOREIGN KEY ("checkerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
