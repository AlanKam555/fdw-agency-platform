import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createConsoleDriver } from "@/lib/email/driver";
import { proxy } from "@/proxy";
import {
  deliveringMailerReady,
  finishUniformly,
  hashesEqual,
  hashResetToken,
  passwordResetEmailDigest,
  passwordResetMailEnabled,
  resetPasswordResetWarningForTests,
  warnIfPasswordResetDisabled,
} from "@/lib/security/password-reset";

describe("password reset tokens and mail gate", () => {
  it("uses 32 bytes and stores a sha256 hash", () => {
    const token = randomBytes(32).toString("base64url");
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(token).toHaveLength(43);
    const digest = hashResetToken(token);
    expect(digest).toBe(createHash("sha256").update(token).digest("hex"));
    expect(digest).not.toContain(token);
    expect(hashesEqual(digest, digest)).toBe(true);
    expect(hashesEqual(null, digest)).toBe(false);
    expect(hashesEqual("short", digest)).toBe(false);
  });

  it("digests the address with a keyed hash", () => {
    const digest = passwordResetEmailDigest("Person@Example.com");
    expect(digest).toHaveLength(64);
    expect(digest).not.toContain("person@example.com");
    expect(passwordResetEmailDigest("person@example.com")).toBe(digest);
  });

  it("keeps production reset off until a mailer can deliver", () => {
    expect(passwordResetMailEnabled({ NODE_ENV: "test", EMAIL_DRIVER: "console" })).toBe(true);
    expect(passwordResetMailEnabled({ NODE_ENV: "production", EMAIL_DRIVER: "console" })).toBe(false);
    expect(
      passwordResetMailEnabled({
        NODE_ENV: "production",
        EMAIL_DRIVER: "console",
        PASSWORD_RESET_ALLOW_CONSOLE: "true",
      }),
    ).toBe(true);
    expect(
      passwordResetMailEnabled({
        NODE_ENV: "production",
        EMAIL_DRIVER: "smtp",
        SMTP_HOST: "mail.example",
        SMTP_PORT: "587",
        EMAIL_FROM: "desk@example.com",
      }),
    ).toBe(true);
    expect(
      deliveringMailerReady({ NODE_ENV: "test", EMAIL_DRIVER: "smtp", SMTP_HOST: "mail.example" }),
    ).toBe(false);
    expect(passwordResetMailEnabled({ NODE_ENV: "development", PASSWORD_RESET_ENABLED: "off" })).toBe(false);
  });

  it("warns and does not throw when production has no mailer", () => {
    resetPasswordResetWarningForTests();
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message?: unknown) => {
      warnings.push(String(message));
    };
    expect(() => warnIfPasswordResetDisabled({ NODE_ENV: "production", EMAIL_DRIVER: "console" })).not.toThrow();
    console.warn = original;
    expect(warnings.join("\n")).toContain("Self-service password reset is disabled");
    expect(warnings.join("\n")).toContain("keep running");
  });

  it("pads the request to the configured floor", async () => {
    const started = Date.now();
    await finishUniformly(started, true, { NODE_ENV: "test", PASSWORD_RESET_FLOOR_MS: "40" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });

  it("does not log a reset link from the console mailer", async () => {
    const lines: string[] = [];
    const original = console.info;
    console.info = (message?: unknown) => {
      lines.push(String(message));
    };
    const token = "super-secret-reset-token-value";
    await createConsoleDriver().send({
      to: "person@example.com",
      subject: "Reset your password",
      text: `Open https://example.com/reset-password#${token}`,
      template: "password_reset",
    });
    console.info = original;
    const logged = lines.join("\n");
    expect(logged).not.toContain(token);
    expect(logged).not.toContain("person@example.com");
    expect(logged).toContain("password_reset");
  });

  it("sends no-referrer and no-store on the reset pages", async () => {
    const reset = await proxy(new NextRequest("http://localhost:3000/reset-password"));
    const forgot = await proxy(new NextRequest("http://localhost:3000/forgot-password"));
    for (const response of [reset, forgot]) {
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }
    const home = await proxy(new NextRequest("http://localhost:3000/"));
    expect(home.headers.get("Referrer-Policy")).not.toBe("no-referrer");
  });
});
