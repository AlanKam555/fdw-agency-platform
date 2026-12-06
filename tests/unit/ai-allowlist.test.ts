import { afterEach, describe, expect, it } from "vitest";
import { allowlistedProviders, languageModelFor, providerChain, providerDirectory } from "@/lib/ai/providers";

const KEYS = [
  "AI_ALLOWED_PROVIDERS",
  "AI_ALLOWED_MODELS",
  "AI_ALLOWED_BASE_URLS",
  "AI_PROVIDER",
  "AI_MARKETING_PROVIDERS",
  "AI_MODEL",
  "AI_OPENAI_MODEL",
  "AZURE_OPENAI_BASE_URL",
  "AI_CUSTOM_BASE_URL",
] as const;

const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("AI provider allowlist", () => {
  it("allows only openai when the variable is unset and denies an empty list", () => {
    delete process.env.AI_ALLOWED_PROVIDERS;
    delete process.env.AI_MARKETING_PROVIDERS;
    delete process.env.AI_PROVIDER;
    expect(allowlistedProviders()).toEqual(["openai"]);
    expect(providerChain("marketing")).toEqual(["openai"]);
    process.env.AI_ALLOWED_PROVIDERS = "none";
    expect(allowlistedProviders()).toEqual([]);
    expect(providerChain("marketing")).toEqual([]);
    process.env.AI_ALLOWED_PROVIDERS = "";
    expect(allowlistedProviders()).toEqual([]);
  });

  it("rejects an unknown provider and an unknown feature-list id", () => {
    process.env.AI_ALLOWED_PROVIDERS = "openai,not-a-provider";
    expect(() => allowlistedProviders()).toThrow(/Unknown AI provider: not-a-provider/);
    expect(() => providerDirectory()).not.toThrow();
    expect(providerDirectory()[0]?.allowError).toMatch(/not-a-provider/);
    process.env.AI_ALLOWED_PROVIDERS = "openai";
    process.env.AI_MARKETING_PROVIDERS = "nope";
    expect(() => providerChain("marketing")).toThrow(/Unknown AI provider: nope/);
  });

  it("drops a known provider that is not on the allowlist", () => {
    process.env.AI_ALLOWED_PROVIDERS = "openai";
    process.env.AI_MARKETING_PROVIDERS = "groq,openai";
    expect(providerChain("marketing")).toEqual(["openai"]);
    const groq = providerDirectory().find((row) => row.id === "groq");
    expect(groq?.allowed).toBe(false);
  });

  it("rejects a model or base URL that is not allowlisted", () => {
    process.env.AI_ALLOWED_PROVIDERS = "openai,custom";
    process.env.AI_OPENAI_MODEL = "gpt-4o";
    expect(() => languageModelFor("openai")).toThrow(/AI model is not allowlisted/);
    process.env.AI_ALLOWED_MODELS = "gpt-4o";
    expect(() => languageModelFor("openai")).not.toThrow();
    delete process.env.AI_OPENAI_MODEL;
    process.env.AI_CUSTOM_BASE_URL = "http://169.254.169.254/v1";
    process.env.AI_ALLOWED_BASE_URLS = "http://169.254.169.254/v1";
    expect(() => languageModelFor("custom")).toThrow(/AI base URL is not allowlisted/);
    process.env.AI_CUSTOM_BASE_URL = "https://llm.example.com/v1";
    process.env.AI_ALLOWED_BASE_URLS = "https://other.example.com/v1";
    expect(() => languageModelFor("custom")).toThrow(/AI base URL is not allowlisted/);
    process.env.AI_ALLOWED_BASE_URLS = "https://llm.example.com/v1";
    expect(() => languageModelFor("custom")).not.toThrow();
    process.env.AI_CUSTOM_BASE_URL = "http://127.0.0.1:11434/v1";
    process.env.AI_ALLOWED_BASE_URLS = "http://127.0.0.1:11434/v1";
    expect(() => languageModelFor("custom")).not.toThrow();
  });
});
