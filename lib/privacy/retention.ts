import { purgeStaleSessions, type SessionPurgeCounts } from "@/lib/auth/session-purge";
import { purgeSpentPasswordResetTokens } from "@/lib/security/password-reset";
import type { CandidateStatus } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { logEvent } from "@/lib/log";
import { financialRecordYears, PRIVACY_POLICY } from "@/lib/privacy/policy";
import { redactCandidate, redactEmployer } from "@/lib/privacy/redact";
import {
  retentionMaxDeletePerRun,
  retentionMode,
  warnIfRetentionDisabled,
} from "@/lib/privacy/retention-mode";
import { reconcileDeletionOutbox } from "@/lib/storage/deletion-outbox";

export { retentionMaxDeletePerRun, retentionMode, warnIfRetentionDisabled } from "@/lib/privacy/retention-mode";

const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_BATCH = 50;

const ACTIVE_STATUSES: CandidateStatus[] = [
  "SCREENED",
  "AVAILABLE",
  "MATCHED",
  "MOM_SUBMITTED",
  "APPROVED",
];

export type RetentionCounts = {
  enquiries: number;
  candidates: number;
  auditLogs: number;
  unverifiedAccounts: number;
  employers: number;
  matchExplanations: number;
  outcomeNotes: number;
  interviewNotes: number;
  marketingDrafts: number;
  testimonials: number;
  sessions: number;
  serviceContracts: number;
  invoices: number;
  payments: number;
  workerFees: number;
};

export type RetentionKept = {
  candidates: number;
  employers: number;
  serviceContracts: number;
  invoices: number;
  payments: number;
  workerFees: number;
};

export type RetentionReport = {
  asOf: string;
  enforced: boolean;
  aborted: boolean;
  auditPurged: boolean;
  limited: boolean;
  maxDelete: number;
  counts: RetentionCounts;
  kept: RetentionKept;
  processed: RetentionCounts;
  sessions: SessionPurgeCounts;
  note: string;
};

const EMPTY: RetentionCounts = {
  enquiries: 0,
  candidates: 0,
  auditLogs: 0,
  unverifiedAccounts: 0,
  employers: 0,
  matchExplanations: 0,
  outcomeNotes: 0,
  interviewNotes: 0,
  marketingDrafts: 0,
  testimonials: 0,
  sessions: 0,
  serviceContracts: 0,
  invoices: 0,
  payments: 0,
  workerFees: 0,
};

export function yearsBefore(now: Date, years: number): Date {
  return new Date(Date.UTC(
    now.getUTCFullYear() - years,
    now.getUTCMonth(),
    now.getUTCDate(),
    now.getUTCHours(),
    now.getUTCMinutes(),
    now.getUTCSeconds(),
    now.getUTCMilliseconds(),
  ));
}

export function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

export function candidateWindowDays(status: CandidateStatus | string): number {
  const rules = PRIVACY_POLICY.retention;
  if (status === "REJECTED" || status === "WITHDRAWN") return rules.rejectedApplicationDays;
  if (status === "DEPLOYED") return rules.deployedRecordDays;
  if (status === "APPLIED") return rules.pendingApplicationDays;
  return rules.activeApplicationDays;
}

export function candidateIsDue(input: {
  status: CandidateStatus | string;
  updatedAt: Date;
  redactedAt: Date | null;
  now: Date;
}): boolean {
  if (input.redactedAt) return false;
  const windowDays = candidateWindowDays(input.status);
  return input.now.getTime() - input.updatedAt.getTime() >= windowDays * DAY_MS;
}

export function recordIsDue(createdAt: Date, now: Date, windowDays: number): boolean {
  return now.getTime() - createdAt.getTime() >= windowDays * DAY_MS;
}

/** Sum of rows an enforced run would change. Sessions are purged on every run and are not included. */
export function retentionDestructiveTotal(counts: RetentionCounts, purgeAudit: boolean): number {
  const personal =
    counts.enquiries +
    counts.candidates +
    counts.employers +
    counts.unverifiedAccounts +
    counts.matchExplanations +
    counts.outcomeNotes +
    counts.interviewNotes +
    counts.marketingDrafts +
    counts.testimonials +
    counts.serviceContracts +
    counts.invoices +
    counts.payments +
    counts.workerFees;
  return personal + (purgeAudit ? counts.auditLogs : 0);
}

/** There is no legal-hold column. These relations stand in for one. */
const protectedCandidate = {
  OR: [
    { placementOutcomes: { some: { endedOn: null } } },
    { workerFees: { some: { contract: { is: { status: "ACTIVE" as const } } } } },
  ],
};

const protectedEmployer = {
  OR: [
    { contracts: { some: { status: "ACTIVE" as const } } },
    { contracts: { some: { invoices: { some: { status: "ISSUED" as const } } } } },
    { placementOutcomes: { some: { endedOn: null } } },
  ],
};

async function purgeAuditPrefix(dueBefore: Date, limit: number): Promise<number> {
  const legacy = await prisma.auditLog.findMany({
    where: { createdAt: { lt: dueBefore }, seq: null },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  let removed = 0;
  if (legacy.length) {
    const deleted = await prisma.auditLog.deleteMany({ where: { id: { in: legacy.map((row) => row.id) } } });
    removed += deleted.count;
  }
  const remaining = limit - removed;
  if (remaining <= 0) return removed;
  const checkpoint = await prisma.auditCheckpoint.findFirst({ orderBy: { throughSeq: "desc" } });
  let nextSeq = (checkpoint?.throughSeq ?? 0) + 1;
  const prefix: { id: string; seq: number; rowHash: string }[] = [];
  while (prefix.length < remaining) {
    const row = await prisma.auditLog.findFirst({
      where: { seq: nextSeq },
      select: { id: true, seq: true, rowHash: true, createdAt: true },
    });
    if (!row || row.seq == null || !row.rowHash) break;
    if (row.createdAt >= dueBefore) break;
    prefix.push({ id: row.id, seq: row.seq, rowHash: row.rowHash });
    nextSeq += 1;
  }
  if (!prefix.length) return removed;
  const last = prefix[prefix.length - 1];
  await prisma.$transaction([
    prisma.auditCheckpoint.create({
      data: { throughSeq: last.seq, rowHash: last.rowHash, reason: "retention_purge" },
    }),
    prisma.auditLog.deleteMany({ where: { id: { in: prefix.map((row) => row.id) } } }),
  ]);
  return removed + prefix.length;
}

function financialWhere(dueBefore: Date) {
  return {
    contract: { anonymisedAt: null, createdAt: { lte: dueBefore }, status: { not: "ACTIVE" as const } },
    invoice: { anonymisedAt: null, createdAt: { lte: dueBefore }, status: { not: "ISSUED" as const } },
    payment: {
      anonymisedAt: null,
      createdAt: { lte: dueBefore },
      invoice: { status: { not: "ISSUED" as const } },
    },
    workerFee: {
      anonymisedAt: null,
      createdAt: { lte: dueBefore },
      NOT: { contract: { is: { status: "ACTIVE" as const } } },
    },
  };
}

async function anonymiseFinancial(dueBefore: Date, now: Date): Promise<{
  counts: Pick<RetentionCounts, "serviceContracts" | "invoices" | "payments" | "workerFees">;
  ids: { serviceContracts: string[]; invoices: string[]; payments: string[]; workerFees: string[] };
}> {
  const where = financialWhere(dueBefore);
  const [contracts, invoices, payments, fees] = await Promise.all([
    prisma.serviceContract.findMany({
      where: where.contract,
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: RETENTION_BATCH,
    }),
    prisma.invoice.findMany({
      where: where.invoice,
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: RETENTION_BATCH,
    }),
    prisma.paymentRecord.findMany({
      where: where.payment,
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: RETENTION_BATCH,
    }),
    prisma.workerFee.findMany({
      where: where.workerFee,
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: RETENTION_BATCH,
    }),
  ]);
  const ids = {
    serviceContracts: contracts.map((row) => row.id),
    invoices: invoices.map((row) => row.id),
    payments: payments.map((row) => row.id),
    workerFees: fees.map((row) => row.id),
  };
  const counts = { serviceContracts: 0, invoices: 0, payments: 0, workerFees: 0 };
  await prisma.$transaction(async (tx) => {
    if (ids.serviceContracts.length) {
      const updated = await tx.serviceContract.updateMany({
        where: { id: { in: ids.serviceContracts } },
        data: { title: "Anonymised", notes: "", anonymisedAt: now },
      });
      counts.serviceContracts = updated.count;
    }
    if (ids.invoices.length) {
      const updated = await tx.invoice.updateMany({
        where: { id: { in: ids.invoices } },
        data: { notes: "", anonymisedAt: now },
      });
      counts.invoices = updated.count;
    }
    if (ids.payments.length) {
      const updated = await tx.paymentRecord.updateMany({
        where: { id: { in: ids.payments } },
        data: { reference: "", notes: "", anonymisedAt: now },
      });
      counts.payments = updated.count;
    }
    if (ids.workerFees.length) {
      const updated = await tx.workerFee.updateMany({
        where: { id: { in: ids.workerFees } },
        data: { candidateId: null, anonymisedAt: now },
      });
      counts.workerFees = updated.count;
    }
  });
  return { counts, ids };
}

export async function runRetention(options?: {
  now?: Date;
  enforce?: boolean;
  purgeAudit?: boolean;
  maxDelete?: number;
  ip?: string;
}): Promise<RetentionReport> {
  const now = options?.now ?? new Date();
  const mode = retentionMode();
  const enforce = options?.enforce ?? mode.enforce;
  const purgeAudit = options?.purgeAudit ?? mode.purgeAudit;
  const rules = PRIVACY_POLICY.retention;
  await reconcileDeletionOutbox(now);

  const enquiryBefore = daysAgo(now, rules.enquiryDays);
  const rejectedBefore = daysAgo(now, rules.rejectedApplicationDays);
  const pendingBefore = daysAgo(now, rules.pendingApplicationDays);
  const activeBefore = daysAgo(now, rules.activeApplicationDays);
  const deployedBefore = daysAgo(now, rules.deployedRecordDays);
  const auditBefore = daysAgo(now, rules.auditLogDays);
  const draftBefore = daysAgo(now, rules.marketingDraftDays);
  const testimonialBefore = daysAgo(now, rules.testimonialRequestDays);
  const sessionBefore = daysAgo(now, rules.sessionDays);
  const cacheBefore = daysAgo(now, rules.embeddingCacheDays);
  const unverifiedBefore = daysAgo(now, rules.unverifiedAccountDays);
  const financialBefore = yearsBefore(now, financialRecordYears());
  const money = financialWhere(financialBefore);
  const unverifiedWhere = {
    emailVerifiedAt: null,
    createdAt: { lt: unverifiedBefore },
    OR: [
      {
        role: "CANDIDATE" as const,
        candidate: { is: { status: "APPLIED" as const, NOT: protectedCandidate } },
      },
      { role: "EMPLOYER" as const, employer: { is: null }, candidate: { is: null } },
    ],
  };
  const candidateDue = {
    redactedAt: null,
    OR: [
      { status: { in: ["REJECTED", "WITHDRAWN"] as CandidateStatus[] }, updatedAt: { lt: rejectedBefore } },
      { status: "APPLIED" as const, updatedAt: { lt: pendingBefore } },
      { status: { in: ACTIVE_STATUSES }, updatedAt: { lt: activeBefore } },
      { status: "DEPLOYED" as const, updatedAt: { lt: deployedBefore } },
    ],
  };
  const candidateWhere = { AND: [candidateDue, { NOT: protectedCandidate }] };
  const employerDue = {
    redactedAt: null,
    OR: [
      { updatedAt: { lt: activeBefore }, placementOutcomes: { none: {} } },
      { updatedAt: { lt: deployedBefore }, placementOutcomes: { some: {} } },
    ],
  };
  const employerWhere = { AND: [employerDue, { NOT: protectedEmployer }] };
  const matchWhere = {
    createdAt: { lt: deployedBefore },
    NOT: { explanation: "" },
    candidate: { is: { NOT: protectedCandidate } },
    employer: { is: { NOT: protectedEmployer } },
  };
  const outcomeWhere = {
    createdAt: { lt: deployedBefore },
    NOT: { notes: "" },
    endedOn: { not: null },
    candidate: { is: { NOT: protectedCandidate } },
    employer: { is: { NOT: protectedEmployer } },
  };
  const interviewWhere = {
    updatedAt: { lt: deployedBefore },
    OR: [{ staffNote: { not: "" } }, { preferredWindow: { not: "" } }],
    candidate: { is: { NOT: protectedCandidate } },
    employer: { is: { NOT: protectedEmployer } },
  };
  const draftWhere = {
    createdAt: { lt: draftBefore },
    NOT: { title: "Redacted draft" },
    OR: [{ candidateId: null }, { candidate: { is: { NOT: protectedCandidate } } }],
  };

  const [
    enquiryCount,
    candidateCount,
    auditCount,
    employerCount,
    matchCount,
    outcomeCount,
    interviewCount,
    draftCount,
    testimonialCount,
    sessionCount,
    unverifiedCount,
    contractCount,
    invoiceCount,
    paymentCount,
    workerFeeCount,
    keptCandidates,
    keptEmployers,
    keptContracts,
    keptInvoices,
    keptPayments,
    keptFees,
  ] = await Promise.all([
    prisma.enquiry.count({ where: { createdAt: { lt: enquiryBefore } } }),
    prisma.candidate.count({ where: candidateWhere }),
    prisma.auditLog.count({ where: { createdAt: { lt: auditBefore } } }),
    prisma.employer.count({ where: employerWhere }),
    prisma.match.count({ where: matchWhere }),
    prisma.placementOutcome.count({ where: outcomeWhere }),
    prisma.interviewRequest.count({ where: interviewWhere }),
    prisma.marketingDraft.count({ where: draftWhere }),
    prisma.testimonialRequest.count({
      where: { status: "REQUESTED", createdAt: { lt: testimonialBefore } },
    }),
    prisma.session.count({
      where: { OR: [{ expiresAt: { lt: sessionBefore } }, { revokedAt: { lt: sessionBefore } }] },
    }),
    prisma.user.count({ where: unverifiedWhere }),
    prisma.serviceContract.count({ where: money.contract }),
    prisma.invoice.count({ where: money.invoice }),
    prisma.paymentRecord.count({ where: money.payment }),
    prisma.workerFee.count({ where: money.workerFee }),
    prisma.candidate.count({ where: { AND: [candidateDue, protectedCandidate] } }),
    prisma.employer.count({ where: { AND: [employerDue, protectedEmployer] } }),
    prisma.serviceContract.count({
      where: { anonymisedAt: null, createdAt: { lte: financialBefore }, status: "ACTIVE" },
    }),
    prisma.invoice.count({
      where: { anonymisedAt: null, createdAt: { lte: financialBefore }, status: "ISSUED" },
    }),
    prisma.paymentRecord.count({
      where: { anonymisedAt: null, createdAt: { lte: financialBefore }, invoice: { status: "ISSUED" } },
    }),
    prisma.workerFee.count({
      where: { anonymisedAt: null, createdAt: { lte: financialBefore }, contract: { is: { status: "ACTIVE" } } },
    }),
  ]);

  const counts: RetentionCounts = {
    enquiries: enquiryCount,
    candidates: candidateCount,
    auditLogs: auditCount,
    unverifiedAccounts: unverifiedCount,
    employers: employerCount,
    matchExplanations: matchCount,
    outcomeNotes: outcomeCount,
    interviewNotes: interviewCount,
    marketingDrafts: draftCount,
    testimonials: testimonialCount,
    sessions: sessionCount,
    serviceContracts: contractCount,
    invoices: invoiceCount,
    payments: paymentCount,
    workerFees: workerFeeCount,
  };
  const processed: RetentionCounts = { ...EMPTY };
  const kept: RetentionKept = {
    candidates: keptCandidates,
    employers: keptEmployers,
    serviceContracts: keptContracts,
    invoices: keptInvoices,
    payments: keptPayments,
    workerFees: keptFees,
  };
  const maxDelete = options?.maxDelete ?? retentionMaxDeletePerRun();
  const sessions = await purgeStaleSessions(now);
  await purgeSpentPasswordResetTokens(now);
  const heldNote =
    "Records tied to an open placement, an active contract, or an issued invoice are kept. There is no separate legal-hold flag.";

  if (!enforce) {
    if (retentionMode().optedOut) warnIfRetentionDisabled();
    await prisma.embeddingCache.deleteMany({ where: { createdAt: { lt: cacheBefore } } });
    await writeAudit({
      action: "privacy.retention_dry_run",
      entityType: "Retention",
      entityId: now.toISOString(),
      metadata: {
        ...counts,
        keptCandidates,
        keptEmployers,
        keptContracts,
        keptInvoices,
        keptPayments,
        keptFees,
        purgeAudit: false,
        sessionsExpired: sessions.expired,
        sessionsRevoked: sessions.revoked,
      },
      ip: options?.ip ?? "cron",
    });
    return {
      asOf: now.toISOString(),
      enforced: false,
      aborted: false,
      auditPurged: false,
      limited: Object.values(counts).some((value) => value > RETENTION_BATCH),
      maxDelete,
      counts,
      kept,
      processed,
      sessions,
      note: retentionMode().optedOut
        ? `Dry run. RETENTION_ENFORCE=false is set in production, so personal data was not deleted or anonymised. Remove that opt-out after reviewing these counts. ${heldNote} See docs/retention.md.`
        : `Dry run for personal data. Counts are records past the policy windows that are not held. Outside production this is the default. Production enforces unless RETENTION_ENFORCE=false. Financial personal data is anonymised only when enforcement is on. Object-store retries still run. Expired sessions, and revoked sessions past the retention window, are deleted on every run. ${heldNote} See docs/retention.md.`,
    };
  }

  const due = retentionDestructiveTotal(counts, purgeAudit);
  if (due > maxDelete) {
    logEvent("error", "privacy.retention_aborted", { due, maxDelete });
    await prisma.embeddingCache.deleteMany({ where: { createdAt: { lt: cacheBefore } } });
    await writeAudit({
      action: "privacy.retention_aborted",
      entityType: "Retention",
      entityId: now.toISOString(),
      metadata: {
        due,
        maxDelete,
        enquiries: counts.enquiries,
        candidates: counts.candidates,
        employers: counts.employers,
        unverifiedAccounts: counts.unverifiedAccounts,
        matchExplanations: counts.matchExplanations,
        outcomeNotes: counts.outcomeNotes,
        interviewNotes: counts.interviewNotes,
        marketingDrafts: counts.marketingDrafts,
        testimonials: counts.testimonials,
        serviceContracts: counts.serviceContracts,
        invoices: counts.invoices,
        payments: counts.payments,
        workerFees: counts.workerFees,
        auditLogs: counts.auditLogs,
        keptCandidates,
        keptEmployers,
        keptContracts,
        keptInvoices,
        keptPayments,
        keptFees,
        sessionsExpired: sessions.expired,
        sessionsRevoked: sessions.revoked,
      },
      ip: options?.ip ?? "cron",
    });
    return {
      asOf: now.toISOString(),
      enforced: false,
      aborted: true,
      auditPurged: false,
      limited: false,
      maxDelete,
      counts,
      kept,
      processed,
      sessions,
      note: `Enforcement aborted. ${due} records are past the window, above RETENTION_MAX_DELETE_PER_RUN (${maxDelete}). Nothing was deleted or anonymised. Review a dry run, then raise the threshold only if that total is expected. ${heldNote} See docs/retention.md.`,
    };
  }

  const unverifiedUsers = await prisma.user.findMany({
    where: unverifiedWhere,
    select: { id: true, candidate: { select: { id: true } } },
    orderBy: { createdAt: "asc" },
    take: RETENTION_BATCH,
  });
  const removedAccountIds: string[] = [];
  for (const user of unverifiedUsers) {
    try {
      const candidateId = user.candidate?.id;
      await prisma.$transaction(async (tx) => {
        if (candidateId) await tx.candidate.delete({ where: { id: candidateId } });
        await tx.user.delete({ where: { id: user.id } });
      });
      processed.unverifiedAccounts += 1;
      removedAccountIds.push(user.id);
    } catch {
      logEvent("error", "privacy.retention_unverified_skipped", {});
    }
  }

  const [enquiries, candidates, employers, matches, outcomes, interviews, drafts, testimonials] =
    await Promise.all([
      prisma.enquiry.findMany({
        where: { createdAt: { lt: enquiryBefore } },
        select: { id: true },
        orderBy: { createdAt: "asc" },
        take: RETENTION_BATCH,
      }),
      prisma.candidate.findMany({
        where: candidateWhere,
        select: { id: true },
        orderBy: { updatedAt: "asc" },
        take: RETENTION_BATCH,
      }),
      prisma.employer.findMany({
        where: employerWhere,
        select: { id: true },
        orderBy: { updatedAt: "asc" },
        take: RETENTION_BATCH,
      }),
      prisma.match.findMany({
        where: matchWhere,
        select: { id: true },
        take: RETENTION_BATCH,
      }),
      prisma.placementOutcome.findMany({
        where: outcomeWhere,
        select: { id: true },
        take: RETENTION_BATCH,
      }),
      prisma.interviewRequest.findMany({
        where: interviewWhere,
        select: { id: true },
        take: RETENTION_BATCH,
      }),
      prisma.marketingDraft.findMany({
        where: draftWhere,
        select: { id: true },
        take: RETENTION_BATCH,
      }),
      prisma.testimonialRequest.findMany({
        where: { status: "REQUESTED", createdAt: { lt: testimonialBefore } },
        select: { id: true },
        take: RETENTION_BATCH,
      }),
    ]);

  const redactedCandidateIds: string[] = [];
  const redactedEmployerIds: string[] = [];
  for (const row of candidates) {
    const result = await redactCandidate({ candidateId: row.id, actorId: null, ip: options?.ip ?? "cron" });
    if (result.ok) {
      processed.candidates += 1;
      redactedCandidateIds.push(row.id);
    }
  }
  for (const row of employers) {
    const result = await redactEmployer({ employerId: row.id, actorId: null, ip: options?.ip ?? "cron" });
    if (result.ok) {
      processed.employers += 1;
      redactedEmployerIds.push(row.id);
    }
  }
  const enquiryIds = enquiries.map((row) => row.id);
  const matchIds = matches.map((row) => row.id);
  const outcomeIds = outcomes.map((row) => row.id);
  const interviewIds = interviews.map((row) => row.id);
  const draftIds = drafts.map((row) => row.id);
  const testimonialIds = testimonials.map((row) => row.id);
  await prisma.$transaction(async (tx) => {
    if (enquiryIds.length) {
      const deleted = await tx.enquiry.deleteMany({ where: { id: { in: enquiryIds } } });
      processed.enquiries = deleted.count;
    }
    if (matchIds.length) {
      const updated = await tx.match.updateMany({
        where: { id: { in: matchIds } },
        data: { explanation: "" },
      });
      processed.matchExplanations = updated.count;
    }
    if (outcomeIds.length) {
      const updated = await tx.placementOutcome.updateMany({
        where: { id: { in: outcomeIds } },
        data: { notes: "" },
      });
      processed.outcomeNotes = updated.count;
    }
    if (interviewIds.length) {
      const updated = await tx.interviewRequest.updateMany({
        where: { id: { in: interviewIds } },
        data: { preferredWindow: "", staffNote: "" },
      });
      processed.interviewNotes = updated.count;
      await tx.interviewFeedback.updateMany({
        where: { interviewId: { in: interviewIds } },
        data: { notes: "", gaps: [] },
      });
    }
    if (draftIds.length) {
      const updated = await tx.marketingDraft.updateMany({
        where: { id: { in: draftIds } },
        data: { title: "Redacted draft", body: "Redacted.", cautions: "" },
      });
      processed.marketingDrafts = updated.count;
    }
    if (testimonialIds.length) {
      const deleted = await tx.testimonialRequest.deleteMany({ where: { id: { in: testimonialIds } } });
      processed.testimonials = deleted.count;
    }
  });
  const financial = await anonymiseFinancial(financialBefore, now);
  processed.serviceContracts = financial.counts.serviceContracts;
  processed.invoices = financial.counts.invoices;
  processed.payments = financial.counts.payments;
  processed.workerFees = financial.counts.workerFees;
  await prisma.embeddingCache.deleteMany({ where: { createdAt: { lt: cacheBefore } } });

  if (purgeAudit) processed.auditLogs = await purgeAuditPrefix(auditBefore, RETENTION_BATCH);

  await writeAudit({
    action: "privacy.retention_enforce",
    entityType: "Retention",
    entityId: now.toISOString(),
    metadata: {
      enquiries: { count: processed.enquiries, ids: enquiryIds },
      candidates: { count: processed.candidates, ids: redactedCandidateIds },
      employers: { count: processed.employers, ids: redactedEmployerIds },
      unverifiedAccounts: { count: processed.unverifiedAccounts, ids: removedAccountIds },
      matchExplanations: { count: processed.matchExplanations, ids: matchIds },
      outcomeNotes: { count: processed.outcomeNotes, ids: outcomeIds },
      interviewNotes: { count: processed.interviewNotes, ids: interviewIds },
      marketingDrafts: { count: processed.marketingDrafts, ids: draftIds },
      testimonials: { count: processed.testimonials, ids: testimonialIds },
      serviceContracts: { count: processed.serviceContracts, ids: financial.ids.serviceContracts },
      invoices: { count: processed.invoices, ids: financial.ids.invoices },
      payments: { count: processed.payments, ids: financial.ids.payments },
      workerFees: { count: processed.workerFees, ids: financial.ids.workerFees },
      auditLogs: processed.auditLogs,
      keptCandidates,
      keptEmployers,
      keptContracts,
      keptInvoices,
      keptPayments,
      keptFees,
      purgeAudit,
      sessionsExpired: sessions.expired,
      sessionsRevoked: sessions.revoked,
    },
    ip: options?.ip ?? "cron",
  });

  const limited =
    enquiryCount > enquiries.length ||
    candidateCount > candidates.length ||
    auditCount > RETENTION_BATCH ||
    employerCount > employers.length ||
    unverifiedCount > unverifiedUsers.length ||
    contractCount > financial.counts.serviceContracts ||
    invoiceCount > financial.counts.invoices ||
    paymentCount > financial.counts.payments ||
    workerFeeCount > financial.counts.workerFees;

  return {
    asOf: now.toISOString(),
    enforced: true,
    aborted: false,
    auditPurged: purgeAudit,
    limited,
    maxDelete,
    counts,
    kept,
    processed,
    sessions,
    note: `Due helper and household profiles were redacted. Unconfirmed accounts past the window were removed when they had no file beyond an application. Narrative fields past the deployed window were cleared. Match scores and outcome category codes were kept. Personal data on service contracts, invoices, payments, and helper fees past the financial window was anonymised. Amounts were kept. ${heldNote} Audit rows are removed only when purge is also on, and only as a hash-chain prefix. Expired sessions, and revoked sessions past the retention window, are deleted on every run. See docs/retention.md.`,
  };
}
