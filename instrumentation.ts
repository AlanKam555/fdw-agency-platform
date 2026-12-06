export async function register() {
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (process.env.npm_lifecycle_event === "build") return;
  const { assertStorageReady } = await import("./lib/storage/files");
  const { assertProductionSecrets } = await import("./lib/security/secrets");
  const { warnIfRetentionDisabled } = await import("./lib/privacy/retention-mode");
  const { assignmentRequired } = await import("./lib/security/access-control");
  const { warnBotProtection } = await import("./lib/security/bot-protection");
  const { warnSecurityAlerts } = await import("./lib/security/alerts");
  const { warnIfPasswordResetDisabled } = await import("./lib/security/password-reset");
  assertProductionSecrets();
  assertStorageReady();
  warnIfRetentionDisabled();
  assignmentRequired();
  warnBotProtection();
  warnSecurityAlerts();
  warnIfPasswordResetDisabled();
}
