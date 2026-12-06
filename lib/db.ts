import os from "node:os";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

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

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
