import { isIP } from "node:net";

const MAX_HOPS = 10;

type HeaderCarrier = {
  headers: Headers;
  /** Platform or Node socket address, used only when X-Forwarded-For is not trusted. */
  ip?: string | null;
  socket?: { remoteAddress?: string | null };
};

let warnedIgnoredForwarded = false;

function headerSource(input: Headers | HeaderCarrier): Headers {
  return input instanceof Headers ? input : input.headers;
}

function hopsFrom(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.TRUSTED_PROXY_HOPS ?? "0");
  if (!Number.isInteger(raw) || raw < 0) return 0;
  return Math.min(raw, MAX_HOPS);
}

function sanitizeIp(value: string): string {
  let trimmed = value.trim().replace(/^"|"$/g, "").trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) trimmed = trimmed.slice(1, -1);
  if (!trimmed || trimmed.length > 64) return "unknown";
  if (isIP(trimmed) === 0) return "unknown";
  return trimmed;
}

function remoteAddress(input: Headers | HeaderCarrier): string {
  if (input instanceof Headers) return "unknown";
  const candidates = [input.socket?.remoteAddress, input.ip];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    const clean = sanitizeIp(candidate);
    if (clean !== "unknown") return clean;
  }
  return "unknown";
}

/**
 * `hops` is how many trusted proxies append to X-Forwarded-For.
 * The client is the entry that many places from the right.
 * Fewer entries than hops fails closed so a caller cannot pick the address.
 */
function fromForwarded(header: string, hops: number): string {
  const parts = header.split(",").map((part) => part.trim()).filter(Boolean);
  const index = parts.length - hops;
  if (index < 0 || index >= parts.length) return "unknown";
  return sanitizeIp(parts[index]);
}

function warnIgnoredForwarded(): void {
  if (warnedIgnoredForwarded) return;
  warnedIgnoredForwarded = true;
  console.warn(
    "TRUSTED_PROXY_HOPS is 0, so X-Forwarded-For is ignored. Set it to the number of trusted proxies that append to that header, or set CLIENT_IP_HEADER.",
  );
}

export function resetClientIpWarningForTests(): void {
  warnedIgnoredForwarded = false;
}

export function clientIp(input: Headers | HeaderCarrier, env: NodeJS.ProcessEnv = process.env): string {
  const headers = headerSource(input);
  const hops = hopsFrom(env);
  const forwarded = headers.get("x-forwarded-for");
  if (hops === 0 && forwarded) warnIgnoredForwarded();

  const configured = env.CLIENT_IP_HEADER?.trim().toLowerCase() ?? "";
  if (configured && /^[a-z0-9-]{1,40}$/.test(configured)) {
    const platform = headers.get(configured);
    if (platform) return sanitizeIp(platform.split(",")[0] ?? "");
  }
  if (hops === 0 || !forwarded) return remoteAddress(input);
  return fromForwarded(forwarded, hops);
}
