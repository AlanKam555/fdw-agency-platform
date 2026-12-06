import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateSecret } from "otplib";

const mocks = vi.hoisted(() => ({
  writeAudit: vi.fn(async () => undefined),
  userFind: vi.fn(),
  userUpdate: vi.fn(),
  recoveryFind: vi.fn(),
  recoveryUpdate: vi.fn(),
}));

vi.mock("@/lib/audit", () => ({ writeAudit: mocks.writeAudit }));
vi.mock("@/lib/db", () => ({
  prisma: {
    user: { findUnique: mocks.userFind, updateMany: mocks.userUpdate },
    recoveryCode: { findMany: mocks.recoveryFind, updateMany: mocks.recoveryUpdate },
  },
}));

import { accountFailureKey, gateSignIn, LOCKOUT_LOCK_AFTER } from "@/lib/security/lockout";
import { readFailureCount, resetRateLimits } from "@/lib/security/rate-limit";
import {
  checkTotp,
  consumeRecoveryCode,
  consumeTotpCode,
  currentTotp,
  encryptTotpSecret,
  hashRecoveryCode,
  mfaUserAttemptKey,
  mfaUserLimit,
  mfaUserWindowMs,
} from "@/lib/security/totp";

const EMAIL = "mfa-person@example.com";
const USER_ID = "user-1";

function ip(n: number): string {
  return `203.0.113.${n}`;
}

function wrongCode(secret: string): string {
  const now = Date.now();
  const banned = new Set([
    currentTotp(secret, now - 30_000),
    currentTotp(secret, now),
    currentTotp(secret, now + 30_000),
  ]);
  for (let n = 0; n < 1_000_000; n += 1) {
    const code = String(n).padStart(6, "0");
    if (!banned.has(code)) return code;
  }
  throw new Error("no unused authenticator code");
}

function enrolled(secret: string, lastStep: number | null = null) {
  return {
    id: USER_ID,
    email: EMAIL,
    totpSecretEnc: encryptTotpSecret(secret),
    totpEnabledAt: new Date(),
    totpLastStep: lastStep,
    disabledAt: null,
  };
}

describe("MFA attempt limits", () => {
  const saved = {
    limit: process.env.MFA_USER_LIMIT,
    window: process.env.MFA_USER_WINDOW_MINUTES,
    cap: process.env.LOCKOUT_DELAY_CAP_MS,
  };

  beforeEach(() => {
    resetRateLimits();
    mocks.writeAudit.mockClear();
    mocks.userFind.mockReset();
    mocks.userUpdate.mockReset();
    mocks.recoveryFind.mockReset();
    mocks.recoveryUpdate.mockReset();
    process.env.LOCKOUT_DELAY_CAP_MS = "0";
    delete process.env.MFA_USER_LIMIT;
    delete process.env.MFA_USER_WINDOW_MINUTES;
  });

  it("uses a safe default when the per-user limit is unset or invalid", () => {
    expect(mfaUserLimit()).toBe(10);
    expect(mfaUserWindowMs()).toBe(15 * 60 * 1000);
    expect(mfaUserAttemptKey(USER_ID)).toBe(`mfa-user:${USER_ID}`);
    process.env.MFA_USER_LIMIT = "nope";
    process.env.MFA_USER_WINDOW_MINUTES = "0";
    expect(mfaUserLimit()).toBe(10);
    expect(mfaUserWindowMs()).toBe(15 * 60 * 1000);
    process.env.MFA_USER_LIMIT = "100";
    expect(mfaUserLimit()).toBe(50);
    if (saved.limit === undefined) delete process.env.MFA_USER_LIMIT;
    else process.env.MFA_USER_LIMIT = saved.limit;
    if (saved.window === undefined) delete process.env.MFA_USER_WINDOW_MINUTES;
    else process.env.MFA_USER_WINDOW_MINUTES = saved.window;
    if (saved.cap === undefined) delete process.env.LOCKOUT_DELAY_CAP_MS;
    else process.env.LOCKOUT_DELAY_CAP_MS = saved.cap;
  });

  it("hits the per-user limit across different IP addresses", async () => {
    process.env.MFA_USER_LIMIT = "3";
    const secret = generateSecret();
    const bad = wrongCode(secret);
    mocks.userFind.mockResolvedValue(enrolled(secret));
    for (let n = 1; n <= 3; n += 1) {
      expect(await consumeTotpCode({ userId: USER_ID, code: bad, ip: ip(n) })).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    const blocked = await consumeTotpCode({ userId: USER_ID, code: bad, ip: ip(4) });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.reason).toBe("limited");
    expect((await readFailureCount(accountFailureKey(EMAIL))).count).toBe(3);
    expect(mocks.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "auth.mfa_limited", metadata: { scope: "user" } }),
    );
  });

  it("locks the account after repeated authenticator failures and keeps the failure shape", async () => {
    process.env.MFA_USER_LIMIT = "20";
    const secret = generateSecret();
    const bad = wrongCode(secret);
    mocks.userFind.mockResolvedValue(enrolled(secret));
    for (let n = 1; n <= LOCKOUT_LOCK_AFTER; n += 1) {
      expect(await consumeTotpCode({ userId: USER_ID, code: bad, ip: ip(n) })).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    expect((await readFailureCount(accountFailureKey(EMAIL))).count).toBe(LOCKOUT_LOCK_AFTER);
    const gate = await gateSignIn(EMAIL, ip(99));
    expect(gate.locked).toBe(true);
    expect(gate.scope).toBe("account");
    expect(mocks.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "auth.lockout",
        metadata: expect.objectContaining({ via: "mfa", factor: "totp", failures: LOCKOUT_LOCK_AFTER }),
      }),
    );
  });

  it("clears the lockout counter when an authenticator code succeeds", async () => {
    process.env.MFA_USER_LIMIT = "20";
    const secret = generateSecret();
    const bad = wrongCode(secret);
    mocks.userFind.mockResolvedValue(enrolled(secret));
    mocks.userUpdate.mockResolvedValue({ count: 1 });
    for (let n = 1; n <= 4; n += 1) {
      expect(await consumeTotpCode({ userId: USER_ID, code: bad, ip: ip(n) })).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    expect(await consumeTotpCode({ userId: USER_ID, code: currentTotp(secret), ip: ip(5) })).toEqual({ ok: true });
    expect((await readFailureCount(accountFailureKey(EMAIL))).count).toBe(0);
    expect(await consumeTotpCode({ userId: USER_ID, code: bad, ip: ip(6) })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect((await readFailureCount(accountFailureKey(EMAIL))).count).toBe(1);
  });

  it("counts a failed recovery code on the same lockout and clears it on success", async () => {
    process.env.MFA_USER_LIMIT = "20";
    const secret = generateSecret();
    mocks.userFind.mockResolvedValue(enrolled(secret));
    await consumeTotpCode({ userId: USER_ID, code: wrongCode(secret), ip: ip(1) });
    mocks.recoveryFind.mockResolvedValue([{ id: "row-1", codeHash: hashRecoveryCode("zzzzz-zzzzz") }]);
    expect(await consumeRecoveryCode({ userId: USER_ID, code: "abcde-12345", ip: ip(2) })).toEqual({ ok: false });
    expect((await readFailureCount(accountFailureKey(EMAIL))).count).toBe(2);
    mocks.recoveryFind.mockResolvedValue([{ id: "row-1", codeHash: hashRecoveryCode("abcde-12345") }]);
    mocks.recoveryUpdate.mockResolvedValue({ count: 1 });
    expect(await consumeRecoveryCode({ userId: USER_ID, code: "abcde-12345", ip: ip(3) })).toEqual({ ok: true });
    expect((await readFailureCount(accountFailureKey(EMAIL))).count).toBe(0);
  });

  it("still rejects a replayed authenticator step", async () => {
    const secret = generateSecret();
    const now = Date.now();
    const token = currentTotp(secret, now);
    const first = checkTotp({ secret, token, lastStep: null, nowMs: now });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(checkTotp({ secret, token, lastStep: first.timeStep, nowMs: now })).toEqual({
      ok: false,
      reason: "replay",
    });
    mocks.userFind.mockResolvedValue(enrolled(secret, null));
    mocks.userUpdate.mockResolvedValue({ count: 0 });
    expect(await consumeTotpCode({ userId: USER_ID, code: token, ip: ip(1) })).toEqual({
      ok: false,
      reason: "replay",
    });
    expect((await readFailureCount(accountFailureKey(EMAIL))).count).toBe(1);
  });
});
