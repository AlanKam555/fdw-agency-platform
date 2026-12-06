import { NextRequest } from "next/server";
import { guardRequest, json, parseBody } from "@/lib/http/api";
import { assertHuman, honeypotTripped } from "@/lib/security/bot-protection";
import {
  RESET_REQUEST_MESSAGE,
  RESET_RESPONSE_HEADERS,
  RESET_RATE_MESSAGE,
  RESET_UNAVAILABLE_MESSAGE,
  consumeResetAccount,
  consumeResetRequestIp,
  finishUniformly,
  passwordResetMailEnabled,
  requestPasswordReset,
} from "@/lib/security/password-reset";
import { logEvent } from "@/lib/log";
import { passwordResetRequestSchema } from "@/lib/validation/schemas";

function resetJson(body: unknown, status = 200, extra?: Record<string, string>) {
  return json(body, status, { ...RESET_RESPONSE_HEADERS, ...extra });
}

export async function POST(req: NextRequest) {
  const started = Date.now();
  const payload = await req.json().catch(() => ({}));
  const guard = await guardRequest(req, payload);
  if (!guard.ok) {
    guard.response.headers.set("Referrer-Policy", "no-referrer");
    guard.response.headers.set("Cache-Control", "private, no-store");
    return finishUniformly(started, guard.response);
  }

  const ipLimit = await consumeResetRequestIp(guard.ip);
  if (!ipLimit.ok) {
    return finishUniformly(
      started,
      resetJson({ error: RESET_RATE_MESSAGE }, 429, { "Retry-After": String(ipLimit.retryAfterSeconds) }),
    );
  }

  const enabled = passwordResetMailEnabled();
  if (honeypotTripped(payload)) {
    return finishUniformly(
      started,
      enabled ? resetJson({ ok: true, note: RESET_REQUEST_MESSAGE }) : resetJson({ error: RESET_UNAVAILABLE_MESSAGE }, 503),
    );
  }

  const human = await assertHuman(payload, guard.ip);
  if (!human) {
    return finishUniformly(started, resetJson({ error: "The form could not be confirmed." }, 400));
  }

  const parsed = parseBody(passwordResetRequestSchema, payload);
  if (!parsed.success) {
    return finishUniformly(started, resetJson({ error: "Enter a valid email address." }, 400));
  }

  if (!enabled) {
    return finishUniformly(started, resetJson({ error: RESET_UNAVAILABLE_MESSAGE }, 503));
  }

  const account = await consumeResetAccount(parsed.data.email);
  if (!account.ok) {
    return finishUniformly(
      started,
      resetJson({ error: RESET_RATE_MESSAGE }, 429, { "Retry-After": String(account.retryAfterSeconds) }),
    );
  }

  try {
    await requestPasswordReset({ email: parsed.data.email, ip: guard.ip });
  } catch {
    logEvent("error", "auth.password_reset_issue_failed", { via: "self" });
  }
  return finishUniformly(started, resetJson({ ok: true, note: RESET_REQUEST_MESSAGE }));
}
