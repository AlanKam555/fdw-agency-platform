import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RETENTION_MAX_DELETE,
  RETENTION_OPT_OUT_WARNING,
  retentionMaxDeletePerRun,
  retentionMode,
  warnIfRetentionDisabled,
} from "@/lib/privacy/retention-mode";
import { retentionDestructiveTotal, type RetentionCounts } from "@/lib/privacy/retention";

const counts: RetentionCounts = {
  enquiries: 1,
  candidates: 2,
  auditLogs: 10,
  unverifiedAccounts: 0,
  employers: 0,
  matchExplanations: 0,
  outcomeNotes: 0,
  interviewNotes: 0,
  marketingDrafts: 0,
  testimonials: 0,
  sessions: 40,
  serviceContracts: 0,
  invoices: 0,
  payments: 0,
  workerFees: 0,
};

describe("retention mode", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces in production unless the opt-out is set", () => {
    expect(retentionMode({ NODE_ENV: "production" }).enforce).toBe(true);
    expect(retentionMode({ NODE_ENV: "production", RETENTION_ENFORCE: "" }).enforce).toBe(true);
    expect(retentionMode({ NODE_ENV: "production", RETENTION_ENFORCE: "true" }).optedOut).toBe(false);
    const opted = retentionMode({ NODE_ENV: "production", RETENTION_ENFORCE: " false " });
    expect(opted.enforce).toBe(false);
    expect(opted.optedOut).toBe(true);
    expect(retentionMode({ NODE_ENV: "production", RETENTION_ENFORCE: "FALSE" }).optedOut).toBe(true);
  });

  it("stays a dry run outside production unless explicitly enabled", () => {
    expect(retentionMode({ NODE_ENV: "development" }).enforce).toBe(false);
    expect(retentionMode({ NODE_ENV: "test" }).enforce).toBe(false);
    expect(retentionMode({ NODE_ENV: "test", RETENTION_ENFORCE: "false" }).optedOut).toBe(false);
    expect(retentionMode({ NODE_ENV: "development", RETENTION_ENFORCE: "true" }).enforce).toBe(true);
  });

  it("logs the production opt-out warning and stays quiet otherwise", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(warnIfRetentionDisabled({ NODE_ENV: "production", RETENTION_ENFORCE: "false" })).toBe(true);
    expect(warn.mock.calls.some((call) => String(call[0]).includes(RETENTION_OPT_OUT_WARNING))).toBe(true);
    warn.mockClear();
    expect(warnIfRetentionDisabled({ NODE_ENV: "production" })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(warnIfRetentionDisabled({ NODE_ENV: "test", RETENTION_ENFORCE: "false" })).toBe(false);
  });

  it("caps a run at the configured threshold and ignores sessions", () => {
    const env = (value?: string) =>
      ({ NODE_ENV: "test", RETENTION_MAX_DELETE_PER_RUN: value }) as NodeJS.ProcessEnv;
    expect(retentionMaxDeletePerRun(env())).toBe(DEFAULT_RETENTION_MAX_DELETE);
    expect(retentionMaxDeletePerRun(env("0"))).toBe(0);
    expect(retentionMaxDeletePerRun(env("12"))).toBe(12);
    expect(retentionMaxDeletePerRun(env("nope"))).toBe(DEFAULT_RETENTION_MAX_DELETE);
    expect(retentionMaxDeletePerRun(env("-1"))).toBe(DEFAULT_RETENTION_MAX_DELETE);
    expect(retentionDestructiveTotal(counts, false)).toBe(3);
    expect(retentionDestructiveTotal(counts, true)).toBe(13);
  });
});
