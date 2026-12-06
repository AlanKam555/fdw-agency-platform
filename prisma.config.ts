import "dotenv/config";
import { defineConfig } from "prisma/config";

// Prisma 7 reads the datasource URL here. `prisma generate` does not connect,
// and Docker builds run it without DATABASE_URL, so this uses process.env
// instead of env(), which throws while the config file is loading.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
