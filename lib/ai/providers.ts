import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { EmbeddingModel, LanguageModel } from "ai";

export const PROVIDER_IDS = [
  "openai",
  "anthropic",
  "google",
  "xai",
  "mistral",
  "groq",
  "deepseek",
  "azure",
  "bedrock",
  "openrouter",
  "custom",
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const AI_FEATURES = ["marketing", "matching", "explanation", "embedding"] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

const OPENAI_COMPATIBLE: Partial<Record<ProviderId, { env: string; baseURL: string }>> = {
  xai: { env: "XAI_API_KEY", baseURL: "https://api.x.ai/v1" },
  mistral: { env: "MISTRAL_API_KEY", baseURL: "https://api.mistral.ai/v1" },
  groq: { env: "GROQ_API_KEY", baseURL: "https://api.groq.com/openai/v1" },
  deepseek: { env: "DEEPSEEK_API_KEY", baseURL: "https://api.deepseek.com" },
  openrouter: { env: "OPENROUTER_API_KEY", baseURL: "https://openrouter.ai/api/v1" },
};

const DEFAULT_MODELS: Record<ProviderId, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
  google: "gemini-2.0-flash",
  xai: "grok-3",
  mistral: "mistral-small-latest",
  groq: "llama-3.3-70b-versatile",
  deepseek: "deepseek-chat",
  azure: "gpt-4o-mini",
  bedrock: "anthropic.claude-3-haiku-20240307-v1:0",
  openrouter: "openai/gpt-4o-mini",
  custom: "llama3.2",
};

const DEFAULT_EMBEDDINGS: Partial<Record<ProviderId, string>> = {
  openai: "text-embedding-3-small",
  mistral: "mistral-embed",
  azure: "text-embedding-3-small",
  bedrock: "amazon.titan-embed-text-v2:0",
  custom: "nomic-embed-text",
};

function envSet(name: string): boolean {
  return Boolean(process.env[name]?.trim());
}

export function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

export function providerConfigured(id: ProviderId): boolean {
  switch (id) {
    case "openai":
      return envSet("OPENAI_API_KEY");
    case "anthropic":
      return envSet("ANTHROPIC_API_KEY");
    case "google":
      return envSet("GOOGLE_GENERATIVE_AI_API_KEY");
    case "azure":
      return envSet("AZURE_OPENAI_API_KEY") && envSet("AZURE_OPENAI_BASE_URL");
    case "bedrock":
      return envSet("AWS_ACCESS_KEY_ID") && envSet("AWS_SECRET_ACCESS_KEY");
    case "custom":
      return envSet("AI_CUSTOM_BASE_URL");
    default: {
      const spec = OPENAI_COMPATIBLE[id];
      return spec ? envSet(spec.env) : false;
    }
  }
}

export function providerModel(id: ProviderId): string {
  const specific = process.env[`AI_${id.toUpperCase()}_MODEL`]?.trim();
  if (specific) return specific;
  if (process.env.AI_MODEL?.trim() && id === (process.env.AI_PROVIDER ?? "openai").toLowerCase()) {
    return process.env.AI_MODEL.trim();
  }
  return DEFAULT_MODELS[id];
}

export function embeddingModelName(id: ProviderId): string {
  return process.env[`AI_${id.toUpperCase()}_EMBEDDING_MODEL`]?.trim() || DEFAULT_EMBEDDINGS[id] || "text-embedding-3-small";
}

const FEATURE_ENV: Record<AiFeature, string> = {
  marketing: "AI_MARKETING_PROVIDERS",
  matching: "AI_MATCHING_PROVIDERS",
  explanation: "AI_EXPLANATION_PROVIDERS",
  embedding: "AI_EMBEDDING_PROVIDERS",
};

/**
 * Deny by default. Unset means openai only. Empty or "none" means no provider.
 * An unknown id throws so a typo cannot fall through to every configured host.
 */
export function allowlistedProviders(env: NodeJS.ProcessEnv = process.env): ProviderId[] {
  const raw = env.AI_ALLOWED_PROVIDERS;
  const value = raw === undefined ? "openai" : raw;
  if (!value.trim() || value.trim().toLowerCase() === "none") return [];
  const parsed = readProviderList(value);
  if (parsed.unknown.length) {
    throw new Error(`Unknown AI provider: ${parsed.unknown.join(", ")}.`);
  }
  return parsed.ids;
}

export function providerChain(feature: AiFeature, env: NodeJS.ProcessEnv = process.env): ProviderId[] {
  const allow = new Set(allowlistedProviders(env));
  const listed = readProviderList(env[FEATURE_ENV[feature]]);
  if (listed.unknown.length) {
    throw new Error(`Unknown AI provider: ${listed.unknown.join(", ")}.`);
  }
  const legacy = readProviderList(env.AI_PROVIDER);
  if (!listed.ids.length && legacy.unknown.length) {
    throw new Error(`Unknown AI provider: ${legacy.unknown.join(", ")}.`);
  }
  const chosen = listed.ids.length ? listed.ids : legacy.ids.length ? legacy.ids : [...allow];
  return chosen.filter((id) => allow.has(id));
}

/** Operator assertion. The app cannot see the vendor's retention dashboard. */
export function providerAllowedForData(id: ProviderId): boolean {
  if (process.env.AI_REQUIRE_ZERO_RETENTION !== "true") return true;
  return parseProviderList(process.env.AI_ZERO_RETENTION_PROVIDERS).includes(id);
}

export function knownEmbeddingModelNames(): string[] {
  const names = new Set<string>();
  for (const id of PROVIDER_IDS) {
    if (DEFAULT_EMBEDDINGS[id] || process.env[`AI_${id.toUpperCase()}_EMBEDDING_MODEL`]) {
      names.add(embeddingModelName(id));
    }
  }
  return [...names];
}

export function modelAllowlisted(id: ProviderId, name: string, kind: "chat" | "embedding"): boolean {
  const builtin = kind === "chat" ? DEFAULT_MODELS[id] : DEFAULT_EMBEDDINGS[id];
  const extras = (process.env.AI_ALLOWED_MODELS ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (builtin && name === builtin) return true;
  return extras.includes(name);
}

export function providerCallPermitted(id: ProviderId, kind: "chat" | "embedding" = "chat"): boolean {
  try {
    assertProviderCall(id, kind);
    return true;
  } catch {
    return false;
  }
}

export function runnableProviders(feature: AiFeature): ProviderId[] {
  return providerChain(feature).filter((id) => {
    if (!providerConfigured(id) || !providerAllowedForData(id)) return false;
    if (feature === "embedding") return providerCallPermitted(id, "embedding") && Boolean(DEFAULT_EMBEDDINGS[id] || process.env[`AI_${id.toUpperCase()}_EMBEDDING_MODEL`]);
    return providerCallPermitted(id, "chat");
  });
}

export function hasFeatureCredentials(feature: AiFeature): boolean {
  return runnableProviders(feature).length > 0;
}

/** Safe for an admin page. Model names only. Never includes credentials. An invalid allowlist does not throw. */
export function providerDirectory() {
  let allow: ProviderId[] = [];
  let allowError = "";
  try {
    allow = allowlistedProviders();
  } catch (error) {
    allowError = error instanceof Error ? error.message : "AI provider allowlist is invalid.";
  }
  return PROVIDER_IDS.map((id) => {
    let features: AiFeature[] = [];
    if (!allowError) {
      try {
        features = AI_FEATURES.filter((feature) => providerChain(feature).includes(id));
      } catch {
        features = [];
      }
    }
    const model = providerModel(id);
    return {
      id,
      configured: providerConfigured(id),
      model,
      embeddingModel: DEFAULT_EMBEDDINGS[id] ? embeddingModelName(id) : "",
      features,
      allowed: !allowError && allow.includes(id) && modelAllowlisted(id, model, "chat"),
      allowError,
      zeroRetentionListed: readProviderList(process.env.AI_ZERO_RETENTION_PROVIDERS).ids.includes(id),
    };
  });
}

export function languageModelFor(id: ProviderId): LanguageModel {
  assertProviderCall(id, "chat");
  const name = providerModel(id);
  if (id === "anthropic") return anthropic(name);
  if (id === "google") return google(name);
  if (id === "bedrock") {
    return createAmazonBedrock({
      region: process.env.BEDROCK_AWS_REGION || process.env.AWS_REGION || "ap-southeast-1",
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    })(name);
  }
  if (id === "azure") {
    return createOpenAI({
      apiKey: process.env.AZURE_OPENAI_API_KEY || "",
      baseURL: process.env.AZURE_OPENAI_BASE_URL,
    }).chat(name);
  }
  if (id === "custom") {
    return createOpenAI({
      apiKey: process.env.AI_CUSTOM_API_KEY || "ollama",
      baseURL: process.env.AI_CUSTOM_BASE_URL,
    }).chat(name);
  }
  if (id === "openai") return createOpenAI({ apiKey: process.env.OPENAI_API_KEY || "" }).chat(name);
  const spec = OPENAI_COMPATIBLE[id];
  return createOpenAI({
    apiKey: (spec && process.env[spec.env]) || "",
    baseURL: spec?.baseURL,
  }).chat(name);
}

export function embeddingModelFor(id: ProviderId): EmbeddingModel | null {
  try {
    assertProviderCall(id, "embedding");
  } catch {
    return null;
  }
  const name = embeddingModelName(id);
  if (id === "openai") return createOpenAI({ apiKey: process.env.OPENAI_API_KEY || "" }).embedding(name);
  if (id === "azure") {
    return createOpenAI({
      apiKey: process.env.AZURE_OPENAI_API_KEY || "",
      baseURL: process.env.AZURE_OPENAI_BASE_URL,
    }).embedding(name);
  }
  if (id === "custom") {
    return createOpenAI({
      apiKey: process.env.AI_CUSTOM_API_KEY || "ollama",
      baseURL: process.env.AI_CUSTOM_BASE_URL,
    }).embedding(name);
  }
  if (id === "bedrock") {
    return createAmazonBedrock({
      region: process.env.BEDROCK_AWS_REGION || process.env.AWS_REGION || "ap-southeast-1",
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    }).embedding(name);
  }
  const spec = OPENAI_COMPATIBLE[id];
  if (!spec) return null;
  const hasEmbedding = Boolean(DEFAULT_EMBEDDINGS[id] || process.env[`AI_${id.toUpperCase()}_EMBEDDING_MODEL`]);
  if (!hasEmbedding) return null;
  return createOpenAI({ apiKey: process.env[spec.env] || "", baseURL: spec.baseURL }).embedding(name);
}

function readProviderList(value: string | undefined): { ids: ProviderId[]; unknown: string[] } {
  if (!value?.trim()) return { ids: [], unknown: [] };
  const ids: ProviderId[] = [];
  const unknown: string[] = [];
  for (const part of value.split(",")) {
    const id = part.trim().toLowerCase();
    if (!id) continue;
    if (!isProviderId(id)) {
      if (!unknown.includes(id)) unknown.push(id);
      continue;
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, unknown };
}

function parseProviderList(value: string | undefined): ProviderId[] {
  return readProviderList(value).ids;
}

function allowedBaseUrls(): URL[] {
  const urls: URL[] = [];
  for (const part of (process.env.AI_ALLOWED_BASE_URLS ?? "").split(",")) {
    const raw = part.trim();
    if (!raw) continue;
    try {
      urls.push(new URL(raw));
    } catch {
      continue;
    }
  }
  return urls;
}

function baseUrlPermitted(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const localHttp = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !localHttp) return false;
  if (url.username || url.password) return false;
  const target = url.toString().replace(/\/$/, "");
  return allowedBaseUrls().some((allowed) => allowed.toString().replace(/\/$/, "") === target);
}

function assertProviderCall(id: ProviderId, kind: "chat" | "embedding"): void {
  if (!allowlistedProviders().includes(id)) {
    throw new Error(`AI provider is not allowlisted: ${id}.`);
  }
  const name = kind === "chat" ? providerModel(id) : embeddingModelName(id);
  if (!modelAllowlisted(id, name, kind)) {
    throw new Error(`AI model is not allowlisted: ${id}.`);
  }
  if (id === "azure" || id === "custom") {
    const raw = (id === "azure" ? process.env.AZURE_OPENAI_BASE_URL : process.env.AI_CUSTOM_BASE_URL)?.trim() ?? "";
    if (!baseUrlPermitted(raw)) throw new Error("AI base URL is not allowlisted.");
  }
}
