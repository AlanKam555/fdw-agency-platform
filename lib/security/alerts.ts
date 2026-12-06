import { logEvent } from "@/lib/log";

let optOutWarned = false;
let localWarned = false;

export function resetSecurityAlertsWarningForTests(): void {
  optOutWarned = false;
  localWarned = false;
}

/** On unless SECURITY_ALERTS is off, false, or 0. The opt-out logs a warning once. */
export function securityAlertsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.SECURITY_ALERTS ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "false" || raw === "0") {
    if (!optOutWarned) {
      optOutWarned = true;
      logEvent("warn", "security.alerts_off", {});
    }
    return false;
  }
  return true;
}

export function warnSecurityAlerts(env: NodeJS.ProcessEnv = process.env): void {
  if (!securityAlertsEnabled(env) || env.NODE_ENV !== "production" || env.ALERT_WEBHOOK_URL?.trim() || localWarned) return;
  localWarned = true;
  logEvent("warn", "security.alerts_local_only", {});
}

export type AnomalyKind =
  | "access.quota_exceeded"
  | "access.bulk_reveal"
  | "access.bulk_download"
  | "auth.mfa_spike"
  | "auth.lockout_spike";

/** Sends a short JSON body. No names, emails, or document numbers. */
export async function notifyAnomaly(input: {
  kind: AnomalyKind;
  actorId?: string | null;
  count?: number;
}): Promise<void> {
  if (!securityAlertsEnabled()) return;
  const url = process.env.ALERT_WEBHOOK_URL?.trim();
  if (!url) {
    logEvent("warn", "security.anomaly", {
      kind: input.kind,
      count: input.count ?? 0,
    });
    return;
  }
  const body = JSON.stringify({
    kind: input.kind,
    actorId: input.actorId ?? null,
    count: input.count ?? 0,
    at: new Date().toISOString(),
  });
  try {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(3_000),
    });
  } catch (error) {
    logEvent("warn", "security.alert_failed", {
      kind: input.kind,
      error: error instanceof Error ? error.name : "Error",
    });
  }
}
