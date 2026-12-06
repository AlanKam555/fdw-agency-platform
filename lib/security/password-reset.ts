import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { brand } from "@/config/brand";
import { derivedKey } from "@/lib/crypto/hkdf";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { createEmailDriver, emailDriverName, emailFromAddress, EmailConfigError } from "@/lib/email/driver";
import { logEvent } from "@/lib/log";
import { revokeAllSessions } from "@/lib/auth/sessions";
import { hashPassword } from "@/lib/security/passwords";
import { consumeRateLimit } from "@/lib/security/rate-limit";
import { consumeRecoveryCode, consumeTotpCode } from "@/lib/security/totp";
import { passwordSchema } from "@/lib/validation/schemas";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const DUMMY_HASH = createHash("sha256").update("password-reset-absent").digest("hex");

export const RESET_REQUEST_MESSAGE =
  "If an account exists for that email, a reset link is on its way. The link expires soon and works once.";
export const RESET_UNAVAILABLE_MESSAGE =
  "Password reset by email is not available on this server. Contact the agency.";
export const RESET_INVALID_MESSAGE = "This reset link is not valid or has expired.";
export const RESET_RATE_MESSAGE = "Too many requests. Try again shortly.";
export const RESET_POLICY_MESSAGE =
  "Use 10 to 72 characters with an uppercase letter, a lowercase letter, and a number.";
export const RESET_MFA_REQUIRED_MESSAGE = "Enter the authentication code.";
export const RESET_MFA_INVALID_MESSAGE = "Invalid authentication code.";

export const RESET_RESPONSE_HEADERS = {
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "private, no-store",
} as const;

type OutboxItem = { to: string; url: string; template: string };

const memory: OutboxItem[] = [];
let warned = false;

/** Messages captured for tests. The name stays clear of password wording so a fast token hash is not mistaken for a password hash. */
export function capturedResetMail(): readonly OutboxItem[] {
  return memory;
}

export function clearCapturedResetMail(): void {
  memory.length = 0;
}

export function resetPasswordResetWarningForTests(): void {
  warned = false;
}

function clampedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw == null || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function resetTtlMinutes(env: NodeJS.ProcessEnv = process.env): number {
  return clampedInt(env.PASSWORD_RESET_MINUTES, 30, 5, 1440);
}

export function resetFloorMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampedInt(env.PASSWORD_RESET_FLOOR_MS, 250, 0, 5000);
}

function resetIpLimit(env: NodeJS.ProcessEnv = process.env): number {
  return clampedInt(env.PASSWORD_RESET_IP_LIMIT, 20, 1, 100);
}

function resetIpWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampedInt(env.PASSWORD_RESET_IP_WINDOW_MINUTES, 15, 1, 1440) * MINUTE_MS;
}

function resetAccountLimit(env: NodeJS.ProcessEnv = process.env): number {
  return clampedInt(env.PASSWORD_RESET_ACCOUNT_LIMIT, 3, 1, 20);
}

function resetAccountWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  return clampedInt(env.PASSWORD_RESET_ACCOUNT_WINDOW_MINUTES, 60, 1, 1440) * MINUTE_MS;
}

function resetConfirmIpLimit(env: NodeJS.ProcessEnv = process.env): number {
  return clampedInt(env.PASSWORD_RESET_CONFIRM_IP_LIMIT, 30, 1, 100);
}

function flagOff(env: NodeJS.ProcessEnv): boolean {
  const flag = (env.PASSWORD_RESET_ENABLED ?? "").trim().toLowerCase();
  return flag === "false" || flag === "0" || flag === "off";
}

/** A driver that can put a message in an inbox. The console driver never counts. */
export function deliveringMailerReady(env: NodeJS.ProcessEnv = process.env): boolean {
  const name = emailDriverName(env);
  const from = emailFromAddress(env);
  if (name === "smtp") {
    const port = Number(env.SMTP_PORT ?? "");
    return Boolean(env.SMTP_HOST?.trim()) && Number.isInteger(port) && port >= 1 && from.includes("@");
  }
  if (name === "resend") return Boolean(env.RESEND_API_KEY?.trim()) && from.includes("@");
  if (name === "ses") return from.includes("@");
  return false;
}

/**
 * Self-service and admin email links are on when the feature flag is not off and a
 * delivering mailer is configured. Outside production the console driver counts.
 * In production the console driver counts only when PASSWORD_RESET_ALLOW_CONSOLE=true.
 */
export function passwordResetMailEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (flagOff(env)) return false;
  if (deliveringMailerReady(env)) return true;
  if (emailDriverName(env) !== "console") return false;
  if (env.NODE_ENV !== "production") return true;
  return env.PASSWORD_RESET_ALLOW_CONSOLE === "true";
}

/** Logs a warning and returns. Never throws. */
export function warnIfPasswordResetDisabled(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== "production" || warned) return;
  try {
    if (flagOff(env)) {
      warned = true;
      logEvent("warn", "auth.password_reset_disabled", { reason: "flag" });
      console.warn(
        "Self-service password reset is disabled because PASSWORD_RESET_ENABLED is off. The process will keep running.",
      );
      return;
    }
    if (deliveringMailerReady(env)) return;
    warned = true;
    if (emailDriverName(env) === "console" && env.PASSWORD_RESET_ALLOW_CONSOLE === "true") {
      logEvent("warn", "auth.password_reset_console", {});
      console.warn(
        "Password reset is using the console mailer. Messages are not delivered to an inbox. Do not set PASSWORD_RESET_ALLOW_CONSOLE in production.",
      );
      return;
    }
    logEvent("warn", "auth.password_reset_disabled", { reason: "mailer" });
    console.warn(
      "Self-service password reset is disabled because no delivering mailer is configured. Set EMAIL_DRIVER=smtp with SMTP_HOST, SMTP_PORT, and EMAIL_FROM. Resend or SES also count when that driver is already configured. The process will keep running.",
    );
  } catch {
    warned = true;
    console.warn("Self-service password reset could not be checked. The process will keep running.");
  }
}

export async function finishUniformly<T>(startedAt: number, value: T, env: NodeJS.ProcessEnv = process.env): Promise<T> {
  const wait = resetFloorMs(env) - (Date.now() - startedAt);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return value;
}

export function passwordResetEmailDigest(email: string): string {
  return createHmac("sha256", derivedKey("password-reset")).update(email.trim().toLowerCase()).digest("hex");
}

function bucketKey(label: string, material: string): string {
  const digest = createHmac("sha256", derivedKey("password-reset")).update(`${label}:${material}`).digest("hex");
  return `${label}:${digest}`;
}

/** SHA-256 of a 256-bit token. The account password is hashed separately with bcrypt. */
export function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Constant-time compare. A missing stored hash still spends a compare. */
export function hashesEqual(stored: string | null, presented: string): boolean {
  const left = Buffer.from(stored ?? DUMMY_HASH);
  const right = Buffer.from(presented);
  if (left.length !== right.length) {
    timingSafeEqual(Buffer.from(DUMMY_HASH), Buffer.from(DUMMY_HASH));
    return false;
  }
  return timingSafeEqual(left, right) && stored != null;
}

export async function consumeResetRequestIp(ip: string) {
  return consumeRateLimit(bucketKey("reset-ip", ip), resetIpLimit(), resetIpWindowMs());
}

export async function consumeResetAccount(email: string) {
  return consumeRateLimit(bucketKey("reset-acct", email.trim().toLowerCase()), resetAccountLimit(), resetAccountWindowMs());
}

async function consumeResetConfirmIp(ip: string) {
  return consumeRateLimit(bucketKey("reset-confirm-ip", ip), resetConfirmIpLimit(), resetIpWindowMs());
}

function resetUrl(token: string, env: NodeJS.ProcessEnv = process.env): string {
  const origin = (env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
  return `${origin}/reset-password#${token}`;
}

async function remember(item: OutboxItem): Promise<void> {
  try {
    if (process.env.NODE_ENV !== "production") {
      memory.push(item);
      if (memory.length > 50) memory.shift();
    }
    if (process.env.NODE_ENV === "test") return;
    if (emailDriverName() !== "console") return;
    await mkdir("private", { recursive: true });
    await appendFile(
      "private/dev-outbox.jsonl",
      `${JSON.stringify({ at: new Date().toISOString(), type: item.template, to: item.to, url: item.url })}\n`,
    );
  } catch {
    logEvent("error", "email.outbox_failed", { template: item.template });
  }
}

async function trySend(email: string, template: string, subject: string, text: string, url = ""): Promise<boolean> {
  if (process.env.NODE_ENV !== "production" || url) {
    await remember({ to: email, url, template });
  }
  if (process.env.NODE_ENV === "test") return true;
  try {
    const driver = await createEmailDriver();
    await driver.send({ to: email, subject, text, template });
    return true;
  } catch (error) {
    if (error instanceof EmailConfigError) {
      logEvent("error", "email.delivery_unconfigured", { template });
    } else {
      logEvent("error", "email.delivery_unconfigured", { template });
    }
    return false;
  }
}

async function issueAndSend(
  userId: string,
  email: string,
  via: "self" | "admin",
  actorId: string,
  ip: string | null,
): Promise<boolean> {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = hashResetToken(token);
  const minutes = resetTtlMinutes();
  const expiresAt = new Date(Date.now() + minutes * MINUTE_MS);
  await prisma.$transaction([
    prisma.passwordResetToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    }),
    prisma.passwordResetToken.create({
      data: { userId, tokenHash, expiresAt },
    }),
  ]);
  const url = resetUrl(token);
  const sent = await trySend(
    email,
    "password_reset",
    `Reset your ${brand.name} password`,
    [
      `A password reset was requested for your ${brand.name} account.`,
      `Open this link to choose a new password. It expires in ${minutes} minutes and works once:`,
      url,
      "If you did not ask for this, you can ignore this message.",
    ].join("\n"),
    url,
  );
  if (!sent) {
    await prisma.passwordResetToken.updateMany({
      where: { tokenHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    await writeAudit({
      actorId,
      action: "auth.password_reset_undelivered",
      entityType: "User",
      entityId: userId,
      metadata: { via, emailDigest: passwordResetEmailDigest(email) },
      ip,
    });
    return false;
  }
  await writeAudit({
    actorId,
    action: "auth.password_reset_issued",
    entityType: "User",
    entityId: userId,
    metadata: { via, emailDigest: passwordResetEmailDigest(email) },
    ip,
  });
  return true;
}

async function issueIfEligible(email: string, ip: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, disabledAt: true },
  });
  hashesEqual(user ? DUMMY_HASH : null, DUMMY_HASH);
  if (!user || user.disabledAt) return;
  await issueAndSend(user.id, user.email, "self", user.id, ip);
}

export async function requestPasswordReset(input: { email: string; ip: string }): Promise<void> {
  await issueIfEligible(input.email.trim().toLowerCase(), input.ip);
}

export async function adminIssuePasswordReset(input: {
  actorId: string;
  userId: string;
  ip?: string | null;
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!passwordResetMailEnabled()) {
    return { ok: false, status: 503, error: RESET_UNAVAILABLE_MESSAGE };
  }
  if (input.actorId === input.userId) {
    return { ok: false, status: 400, error: "Ask another administrator to reset your password." };
  }
  const target = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, email: true, role: true, disabledAt: true },
  });
  if (!target || (target.role !== "STAFF" && target.role !== "ADMIN") || target.disabledAt) {
    return { ok: false, status: 404, error: "That staff account is not available." };
  }
  try {
    const sent = await issueAndSend(target.id, target.email, "admin", input.actorId, input.ip ?? null);
    if (!sent) return { ok: false, status: 503, error: RESET_UNAVAILABLE_MESSAGE };
    return { ok: true };
  } catch {
    logEvent("error", "auth.password_reset_issue_failed", { via: "admin" });
    return { ok: false, status: 503, error: RESET_UNAVAILABLE_MESSAGE };
  }
}

type ConfirmBody =
  | { ok: true; next: string }
  | { error: string; mfa?: "totp" };

export async function confirmPasswordReset(input: {
  token: string;
  password: string;
  code?: string;
  recoveryCode?: string;
  ip: string;
}): Promise<{ status: number; body: ConfirmBody; retryAfterSeconds?: number }> {
  const limited = await consumeResetConfirmIp(input.ip);
  if (!limited.ok) {
    return { status: 429, body: { error: RESET_RATE_MESSAGE }, retryAfterSeconds: limited.retryAfterSeconds };
  }
  const presented = hashResetToken(TOKEN_RE.test(input.token) ? input.token : "invalid-reset-token");
  const row = TOKEN_RE.test(input.token)
    ? await prisma.passwordResetToken.findUnique({
        where: { tokenHash: presented },
        include: { user: true },
      })
    : null;
  const matches = hashesEqual(row?.tokenHash ?? null, presented);
  const live =
    matches &&
    row != null &&
    row.usedAt == null &&
    row.expiresAt.getTime() > Date.now() &&
    row.user.disabledAt == null;
  if (!live || !row) return { status: 400, body: { error: RESET_INVALID_MESSAGE } };

  const policy = passwordSchema.safeParse(input.password);
  if (!policy.success) return { status: 400, body: { error: RESET_POLICY_MESSAGE } };

  const code = input.code?.trim() ?? "";
  const recovery = input.recoveryCode?.trim() ?? "";
  if (row.user.totpEnabledAt) {
    if (!code && !recovery) {
      return { status: 401, body: { error: RESET_MFA_REQUIRED_MESSAGE, mfa: "totp" } };
    }
    const verified = recovery
      ? await consumeRecoveryCode({ userId: row.user.id, code: recovery, ip: input.ip })
      : await consumeTotpCode({ userId: row.user.id, code, ip: input.ip });
    if (!verified.ok) {
      return { status: 401, body: { error: RESET_MFA_INVALID_MESSAGE, mfa: "totp" } };
    }
  }

  const passwordHash = await hashPassword(policy.data);
  const consumed = await prisma.$transaction(async (tx) => {
    const current = await tx.user.findUnique({
      where: { id: row.userId },
      select: { id: true, disabledAt: true, emailVerifiedAt: true, totpEnabledAt: true },
    });
    if (!current || current.disabledAt) return false;
    if (current.totpEnabledAt && !row.user.totpEnabledAt) return false;
    const used = await tx.passwordResetToken.updateMany({
      where: { id: row.id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (used.count !== 1) return false;
    await tx.user.update({
      where: { id: current.id },
      data: {
        passwordHash,
        emailVerifiedAt: current.emailVerifiedAt ?? new Date(),
      },
    });
    return true;
  });
  if (!consumed) return { status: 400, body: { error: RESET_INVALID_MESSAGE } };

  await revokeAllSessions({
    userId: row.user.id,
    reason: "password_reset",
    actorId: row.user.id,
    ip: input.ip,
  });
  await writeAudit({
    actorId: row.user.id,
    action: "auth.password_reset",
    entityType: "User",
    entityId: row.user.id,
    metadata: {
      emailDigest: passwordResetEmailDigest(row.user.email),
      mfa: Boolean(row.user.totpEnabledAt),
    },
    ip: input.ip,
  });
  await trySend(
    row.user.email,
    "password_changed",
    `Your ${brand.name} password was changed`,
    `Your ${brand.name} password was changed. If you did not do this, contact the agency.`,
  );
  return { status: 200, body: { ok: true, next: "/login?reset=1" } };
}

export async function purgeSpentPasswordResetTokens(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - DAY_MS);
  const result = await prisma.passwordResetToken.deleteMany({
    where: {
      OR: [{ usedAt: { lt: cutoff } }, { expiresAt: { lt: cutoff } }],
    },
  });
  return result.count;
}
