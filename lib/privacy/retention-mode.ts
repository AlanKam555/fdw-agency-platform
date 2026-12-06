import { logEvent } from "@/lib/log";

/** Records one enforced run may delete, redact, or anonymise before it aborts. */
export const DEFAULT_RETENTION_MAX_DELETE = 500;

export function retentionMode(env: NodeJS.ProcessEnv = process.env): {
  enforce: boolean;
  purgeAudit: boolean;
  optedOut: boolean;
} {
  const flag = env.RETENTION_ENFORCE?.trim().toLowerCase();
  const production = env.NODE_ENV === "production";
  const optedOut = production && flag === "false";
  return {
    enforce: production ? flag !== "false" : flag === "true",
    purgeAudit: env.RETENTION_PURGE_AUDIT?.trim().toLowerCase() === "true",
    optedOut,
  };
}

export function retentionMaxDeletePerRun(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RETENTION_MAX_DELETE_PER_RUN?.trim();
  if (!raw) return DEFAULT_RETENTION_MAX_DELETE;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 100_000) return DEFAULT_RETENTION_MAX_DELETE;
  return value;
}

export const RETENTION_OPT_OUT_WARNING =
  "WARNING: RETENTION_ENFORCE=false in production. Personal data past the retention window will not be deleted or anonymised. This opt-out is only for a reviewed dry run. Remove it to enforce.";

/** Logs when production is explicitly opted out. Returns true when it warned. */
export function warnIfRetentionDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!retentionMode(env).optedOut) return false;
  logEvent("warn", "privacy.retention_disabled", { message: RETENTION_OPT_OUT_WARNING });
  return true;
}
