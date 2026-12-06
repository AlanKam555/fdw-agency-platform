import os from "node:os";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

let prismaSingleton = globalForPrisma.prisma;

function createPrismaClient() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  // `schema` is a Prisma query parameter. node-pg rejects it as an unknown
  // connection option, so it is applied through the adapter instead.
  const url = new URL(databaseUrl);
  const schema = url.searchParams.get("schema") ?? undefined;
  url.searchParams.delete("schema");

  const adapter = new PrismaPg(
    {
      connectionString: url.toString(),
      // Prisma ORM 6 timed out new connections after 5s. pg defaults to 0 (wait forever).
      connectionTimeoutMillis: 5_000,
      // Prisma ORM 6 default pool size.
      max: Math.max(1, os.cpus().length * 2 + 1),
    },
    schema ? { schema } : undefined,
  );

  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });
}

function prismaClient(): PrismaClient {
  if (prismaSingleton) return prismaSingleton;
  prismaSingleton = createPrismaClient();
  if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prismaSingleton;
  return prismaSingleton;
}

// Next.js loads route modules while collecting page data, including `next build`
// in Docker where DATABASE_URL is unset. The client is created on first use,
// which matches Prisma 6 (the constructor did not connect or require the URL).
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    // A `then` of undefined keeps the proxy from being treated as a thenable
    // while Next is still loading the module and has no database URL.
    if (prop === "then") return undefined;
    const client = prismaClient();
    const value = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});
