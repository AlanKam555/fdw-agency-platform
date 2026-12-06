import { NextRequest } from "next/server";
import { clearSessionCookieOptions, SESSION_COOKIE } from "@/lib/auth/session";
import { guardRequest, json, parseBody } from "@/lib/http/api";
import {
  RESET_INVALID_MESSAGE,
  RESET_RESPONSE_HEADERS,
  confirmPasswordReset,
  finishUniformly,
} from "@/lib/security/password-reset";
import { passwordResetConfirmSchema } from "@/lib/validation/schemas";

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
  const parsed = parseBody(passwordResetConfirmSchema, payload);
  if (!parsed.success) {
    return finishUniformly(started, resetJson({ error: RESET_INVALID_MESSAGE }, 400));
  }
  const result = await confirmPasswordReset({
    token: parsed.data.token,
    password: parsed.data.password,
    code: parsed.data.code,
    recoveryCode: parsed.data.recoveryCode,
    ip: guard.ip,
  });
  const response = resetJson(
    result.body,
    result.status,
    result.retryAfterSeconds ? { "Retry-After": String(result.retryAfterSeconds) } : undefined,
  );
  if (result.status === 200) {
    response.cookies.set(SESSION_COOKIE, "", clearSessionCookieOptions());
  }
  return finishUniformly(started, response);
}
