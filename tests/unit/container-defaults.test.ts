import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("container defaults", () => {
  it("builds and runs with NODE_ENV=production and does not force that on the dependency install", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const builder = dockerfile.split("FROM base AS builder")[1]?.split("FROM ")[0] ?? "";
    const runner = dockerfile.split("FROM base AS runner")[1] ?? "";
    const deps = dockerfile.split("FROM base AS deps")[1]?.split("FROM ")[0] ?? "";
    expect(builder).toContain("ENV NODE_ENV=production");
    expect(runner).toContain("ENV NODE_ENV=production");
    expect(deps).not.toContain("NODE_ENV=production");
  });

  it("does not publish database, object storage, or the app on every interface", () => {
    const compose = readFileSync("docker-compose.yml", "utf8");
    expect(compose).not.toMatch(/0\.0\.0\.0:/);
    const published = [...compose.matchAll(/^\s+-\s+"([^"]+)"/gm)].map((match) => match[1]!).filter((value) => value.includes(":"));
    expect(published.length).toBeGreaterThan(0);
    for (const mapping of published) expect(mapping.startsWith("127.0.0.1:")).toBe(true);
    expect(compose).not.toMatch(/^\s+-\s+"\d+:\d+"/m);
    expect(compose).toContain("NODE_ENV: ${NODE_ENV:-production}");
    expect(compose).toContain("BCRYPT_COST: ${BCRYPT_COST:-12}");
    const db = compose.split("\n  db:\n")[1]?.split("\n  secrets-init:")[0] ?? "";
    expect(db).not.toContain("ports:");
    expect(compose).not.toMatch(/\n\s+redis:/);
  });
});
