import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/log", () => ({ logEvent: vi.fn() }));

import { logEvent } from "@/lib/log";
import { notifyAnomaly, resetSecurityAlertsWarningForTests, securityAlertsEnabled, warnSecurityAlerts } from "@/lib/security/alerts";
import {
  assertHuman,
  botProtectionMode,
  resetBotProtectionWarningForTests,
  warnBotProtection,
} from "@/lib/security/bot-protection";
import { contentSecurityPolicy } from "@/lib/security/csp";

const saved = {
  BOT_PROTECTION: process.env.BOT_PROTECTION,
  NODE_ENV: process.env.NODE_ENV,
  TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
  SECURITY_ALERTS: process.env.SECURITY_ALERTS,
  ALERT_WEBHOOK_URL: process.env.ALERT_WEBHOOK_URL,
};

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetBotProtectionWarningForTests();
  resetSecurityAlertsWarningForTests();
  vi.mocked(logEvent).mockClear();
});

describe("bot protection default", () => {
  it("uses turnstile in production and stays off in development when unset", () => {
    delete process.env.BOT_PROTECTION;
    expect(botProtectionMode({ NODE_ENV: "production" } as NodeJS.ProcessEnv)).toBe("turnstile");
    expect(botProtectionMode({ NODE_ENV: "development" } as NodeJS.ProcessEnv)).toBe("off");
    expect(botProtectionMode({ NODE_ENV: "production", BOT_PROTECTION: "false" } as NodeJS.ProcessEnv)).toBe("off");
  });

  it("fails closed without a provider secret and warns once", async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    const env = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    expect(await assertHuman({}, "127.0.0.1", env)).toBe(false);
    expect(await assertHuman({}, "127.0.0.1", env)).toBe(false);
    expect(logEvent).toHaveBeenCalledTimes(1);
    expect(logEvent).toHaveBeenCalledWith("warn", "bot.protection_unconfigured", { provider: "turnstile" });
    resetBotProtectionWarningForTests();
    vi.mocked(logEvent).mockClear();
    warnBotProtection({ NODE_ENV: "production", BOT_PROTECTION: "off" } as NodeJS.ProcessEnv);
    expect(logEvent).toHaveBeenCalledWith("warn", "bot.protection_off", {});
  });

  it("allows the Turnstile host in a production policy when the variable is unset", () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    delete process.env.BOT_PROTECTION;
    expect(contentSecurityPolicy("abcDEF123", false)).toContain("https://challenges.cloudflare.com");
  });
});

describe("security alerts default", () => {
  it("stays on unless opted out, and the opt-out does not call the webhook", async () => {
    delete process.env.SECURITY_ALERTS;
    expect(securityAlertsEnabled()).toBe(true);
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    delete process.env.ALERT_WEBHOOK_URL;
    warnSecurityAlerts();
    warnSecurityAlerts();
    expect(logEvent).toHaveBeenCalledTimes(1);
    expect(logEvent).toHaveBeenCalledWith("warn", "security.alerts_local_only", {});

    process.env.SECURITY_ALERTS = "off";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await notifyAnomaly({ kind: "auth.lockout_spike", count: 2 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(securityAlertsEnabled()).toBe(false);
    fetchSpy.mockRestore();
  });
});
