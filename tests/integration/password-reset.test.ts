import { afterAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { NextRequest } from "next/server";
import { generateSecret } from "otplib";
import { prisma } from "@/lib/db";
import { hashPassword, verifyPassword } from "@/lib/security/passwords";
import { issueSession, resolveRequestSession } from "@/lib/auth/sessions";
import { resetRateLimits } from "@/lib/security/rate-limit";
import { encryptTotpSecret, currentTotp, confirmTotpSetup, beginTotpSetup, decryptTotpSecret } from "@/lib/security/totp";
import {
  hashResetToken,
  passwordResetEmailDigest,
  passwordResetOutbox,
  resetPasswordResetOutbox,
} from "@/lib/security/password-reset";
import { POST as requestReset } from "@/app/api/auth/password-reset/request/route";
import { POST as confirmReset } from "@/app/api/auth/password-reset/confirm/route";
import { PATCH as staffUsers } from "@/app/api/staff/users/route";

const stamp = `reset-${Date.now()}`;
const password = "Harbourlight-Dev-1";
const nextPassword = "Harbourlight-New-2";
const csrf = "csrf-token-value-32-characters";

function email(name: string) {
  return `${stamp}-${name}@harbourlight.example`;
}

function post(path: string, body: Record<string, unknown>, cookie = `hl_csrf=${csrf}`) {
  const token = cookie.match(/hl_csrf=([^;]+)/)?.[1] ?? csrf;
  return new NextRequest(`http://localhost:3000${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie,
      "x-csrf-token": token,
    },
    body: JSON.stringify({ ...body, csrf: token }),
  });
}

async function createUser(name: string, role: "ADMIN" | "STAFF" | "EMPLOYER" = "EMPLOYER") {
  return prisma.user.create({
    data: {
      email: email(name),
      name,
      role,
      passwordHash: await hashPassword(password),
      emailVerifiedAt: new Date(),
    },
  });
}

function tokenFromOutbox(address: string) {
  const item = [...passwordResetOutbox()].reverse().find((entry) => entry.to === address && entry.template === "password_reset");
  expect(item?.url).toContain("#");
  expect(item?.url).not.toContain("token=");
  return item!.url.split("#")[1]!;
}

beforeEach(() => {
  process.env.PASSWORD_RESET_FLOOR_MS = "0";
  process.env.PASSWORD_RESET_IP_LIMIT = "100";
  process.env.PASSWORD_RESET_ACCOUNT_LIMIT = "10";
  process.env.PASSWORD_RESET_CONFIRM_IP_LIMIT = "100";
  resetRateLimits();
  resetPasswordResetOutbox();
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { contains: stamp } } });
  await prisma.$disconnect();
});

describe("password reset", () => {
  it("answers the same way for a known and an unknown address", async () => {
    const user = await createUser("known");
    process.env.PASSWORD_RESET_FLOOR_MS = "80";
    const knownStarted = Date.now();
    const known = await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const knownMs = Date.now() - knownStarted;
    const unknownStarted = Date.now();
    const unknown = await requestReset(post("/api/auth/password-reset/request", { email: email("missing") }));
    const unknownMs = Date.now() - unknownStarted;
    expect(known.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(knownMs).toBeGreaterThanOrEqual(70);
    expect(unknownMs).toBeGreaterThanOrEqual(70);
    expect(Math.abs(knownMs - unknownMs)).toBeLessThan(150);
    const logged = passwordResetOutbox().map((item) => item.to);
    expect(logged).toContain(user.email);
    expect(logged).not.toContain(email("missing"));
  });

  it("rejects an expired, reused, or superseded link and revokes sessions", async () => {
    const user = await createUser("cycle");
    const issued = await issueSession({ user, csrf });
    await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const first = tokenFromOutbox(user.email);
    await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const second = tokenFromOutbox(user.email);
    expect(second).not.toBe(first);

    const old = await confirmReset(post("/api/auth/password-reset/confirm", { token: first, password: nextPassword }));
    expect(old.status).toBe(400);
    expect(await verifyPassword(password, (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash)).toBe(true);

    const row = await prisma.passwordResetToken.findUniqueOrThrow({ where: { tokenHash: hashResetToken(second) } });
    expect(row.tokenHash).not.toBe(second);
    await prisma.passwordResetToken.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await confirmReset(post("/api/auth/password-reset/confirm", { token: second, password: nextPassword }));
    expect(expired.status).toBe(400);

    await prisma.passwordResetToken.update({
      where: { id: row.id },
      data: { expiresAt: new Date(Date.now() + 10 * 60 * 1000), usedAt: null },
    });
    const lines: string[] = [];
    const original = console.info;
    console.info = (message?: unknown) => lines.push(String(message));
    const saved = await confirmReset(post("/api/auth/password-reset/confirm", { token: second, password: nextPassword }));
    console.info = original;
    expect(saved.status).toBe(200);
    expect(lines.join("\n")).not.toContain(second);
    const again = await confirmReset(post("/api/auth/password-reset/confirm", { token: second, password: "Harbourlight-Other-3" }));
    expect(again.status).toBe(400);

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await verifyPassword(nextPassword, updated.passwordHash)).toBe(true);
    const session = await resolveRequestSession(issued.token);
    expect(session.kind).not.toBe("active");
    const audit = await prisma.auditLog.findFirst({
      where: { action: "auth.password_reset", entityId: user.id },
      orderBy: { createdAt: "desc" },
    });
    const metadata = JSON.stringify(audit?.metadata);
    expect(metadata).toContain(passwordResetEmailDigest(user.email));
    expect(metadata).not.toContain(user.email);
    expect(metadata).not.toContain(second);
    expect(metadata).not.toContain(nextPassword);
  });

  it("requires a valid authenticator or recovery code and leaves MFA on", async () => {
    const user = await createUser("mfa", "STAFF");
    const secret = generateSecret();
    await prisma.user.update({
      where: { id: user.id },
      data: { totpSecretEnc: encryptTotpSecret(secret), totpEnabledAt: new Date() },
    });
    await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const token = tokenFromOutbox(user.email);
    const missing = await confirmReset(post("/api/auth/password-reset/confirm", { token, password: nextPassword }));
    expect(missing.status).toBe(401);
    expect((await missing.json()).mfa).toBe("totp");
    const wrong = await confirmReset(
      post("/api/auth/password-reset/confirm", { token, password: nextPassword, code: "000000" }),
    );
    expect(wrong.status).toBe(401);
    const still = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(still.totpEnabledAt).toBeTruthy();
    expect(still.totpSecretEnc).toBeTruthy();
    expect(await verifyPassword(password, still.passwordHash)).toBe(true);
    const unused = await prisma.passwordResetToken.findUniqueOrThrow({ where: { tokenHash: hashResetToken(token) } });
    expect(unused.usedAt).toBeNull();

    const accepted = await confirmReset(
      post("/api/auth/password-reset/confirm", { token, password: nextPassword, code: currentTotp(secret) }),
    );
    expect(accepted.status).toBe(200);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.totpEnabledAt).toBeTruthy();
    expect(after.totpSecretEnc).toBe(still.totpSecretEnc);
    expect(await verifyPassword(nextPassword, after.passwordHash)).toBe(true);
  });

  it("accepts one recovery code and does not disable MFA", async () => {
    const user = await createUser("recovery", "STAFF");
    const started = await beginTotpSetup({ userId: user.id, email: user.email, issuer: "Harbourlight" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const secret = decryptTotpSecret(
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).totpPendingSecretEnc!,
    );
    const confirmed = await confirmTotpSetup({ userId: user.id, code: currentTotp(secret) });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const token = tokenFromOutbox(user.email);
    const weak = await confirmReset(
      post("/api/auth/password-reset/confirm", { token, password: "short", recoveryCode: confirmed.recoveryCodes[0] }),
    );
    expect(weak.status).toBe(400);
    expect((await weak.json()).error).toMatch(/10 to 72/);
    const saved = await confirmReset(
      post("/api/auth/password-reset/confirm", {
        token,
        password: nextPassword,
        recoveryCode: confirmed.recoveryCodes[0],
      }),
    );
    expect(saved.status).toBe(200);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(after.totpEnabledAt).toBeTruthy();
  });

  it("limits requests per address and per IP", async () => {
    process.env.PASSWORD_RESET_ACCOUNT_LIMIT = "2";
    process.env.PASSWORD_RESET_IP_LIMIT = "100";
    resetRateLimits();
    const user = await createUser("limited");
    const first = await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const second = await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const third = await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(429);
    const other = await requestReset(post("/api/auth/password-reset/request", { email: email("other-limit") }));
    expect(other.status).toBe(200);
    const missing = email("missing-limit");
    expect((await requestReset(post("/api/auth/password-reset/request", { email: missing }))).status).toBe(200);
    expect((await requestReset(post("/api/auth/password-reset/request", { email: missing }))).status).toBe(200);
    const missingBlocked = await requestReset(post("/api/auth/password-reset/request", { email: missing }));
    expect(missingBlocked.status).toBe(429);
    expect(await third.json()).toEqual(await missingBlocked.json());

    process.env.PASSWORD_RESET_IP_LIMIT = "2";
    process.env.PASSWORD_RESET_ACCOUNT_LIMIT = "10";
    resetRateLimits();
    const a = await requestReset(post("/api/auth/password-reset/request", { email: email("ip-a") }));
    const b = await requestReset(post("/api/auth/password-reset/request", { email: email("ip-b") }));
    const c = await requestReset(post("/api/auth/password-reset/request", { email: email("ip-missing") }));
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(c.status).toBe(429);
  });

  it("lets an administrator email a link to someone else only", async () => {
    const admin = await createUser("admin", "ADMIN");
    const staff = await createUser("staff", "STAFF");
    const employer = await createUser("employer");
    const session = await issueSession({ user: admin, csrf });
    const cookie = `hl_session=${session.token}; hl_csrf=${csrf}`;
    const self = await staffUsers(
      post("/api/staff/users", { action: "send_password_reset", userId: admin.id }, cookie),
    );
    expect(self.status).toBe(400);
    const outsider = await staffUsers(
      post("/api/staff/users", { action: "send_password_reset", userId: employer.id }, cookie),
    );
    expect(outsider.status).toBe(404);
    const sent = await staffUsers(
      post("/api/staff/users", { action: "send_password_reset", userId: staff.id }, cookie),
    );
    expect(sent.status).toBe(200);
    expect(tokenFromOutbox(staff.email).length).toBeGreaterThan(20);
    const audit = await prisma.auditLog.findFirst({
      where: { action: "auth.password_reset_issued", entityId: staff.id, actorId: admin.id },
    });
    expect(audit?.metadata).toMatchObject({ via: "admin" });
    expect(JSON.stringify(audit?.metadata)).not.toContain(staff.email);

    const staffSession = await issueSession({ user: staff, csrf: "b".repeat(32) });
    const denied = await staffUsers(
      post(
        "/api/staff/users",
        { action: "send_password_reset", userId: admin.id },
        `hl_session=${staffSession.token}; hl_csrf=${"b".repeat(32)}`,
      ),
    );
    expect(denied.status).toBe(403);
  });

  it("still accepts a reset request from a disabled session", async () => {
    const user = await createUser("blocked", "STAFF");
    await prisma.user.update({
      where: { id: user.id },
      data: { totpSetupDueAt: new Date(Date.now() - 1000) },
    });
    const session = await issueSession({ user, csrf });
    const response = await requestReset(
      post(
        "/api/auth/password-reset/request",
        { email: user.email },
        `hl_session=${session.token}; hl_csrf=${csrf}`,
      ),
    );
    expect(response.status).toBe(200);
  });

  it("stays off in production when no mailer is configured", async () => {
    const env = process.env as { NODE_ENV?: string };
    const previous = env.NODE_ENV;
    env.NODE_ENV = "production";
    process.env.BOT_PROTECTION = "off";
    delete process.env.PASSWORD_RESET_ALLOW_CONSOLE;
    onTestFinished(() => {
      env.NODE_ENV = previous;
      delete process.env.BOT_PROTECTION;
    });
    const user = await createUser("prod");
    const known = await requestReset(post("/api/auth/password-reset/request", { email: user.email }));
    const unknown = await requestReset(post("/api/auth/password-reset/request", { email: email("prod-missing") }));
    expect(known.status).toBe(503);
    expect(await known.json()).toEqual(await unknown.json());
    expect(passwordResetOutbox().some((item) => item.to === user.email)).toBe(false);
  });
});
