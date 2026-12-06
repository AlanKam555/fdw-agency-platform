import { prisma } from "@/lib/db";
import { stripModeFromArgv, stripStoredImages } from "@/lib/storage/strip-existing";

// One-off rewrite of images already in storage. Dry-run unless --apply is passed.
// Do not point this at a production database until the dry-run counts have been read.
// Usage: npm run images:strip-metadata
//        npm run images:strip-metadata -- --apply

const parsed = stripModeFromArgv(process.argv.slice(2));
if (!parsed.ok) {
  console.error(parsed.error);
  process.exit(2);
}

const report = await stripStoredImages(parsed.mode);
console.log(JSON.stringify(report));
await prisma.$disconnect();
if (parsed.mode === "apply" && report.failed > 0) process.exit(1);
