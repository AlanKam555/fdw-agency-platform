import { prisma } from "@/lib/db";
import { IMAGE_CONTENT_TYPES, imageMetadataIsClean, sanitiseImage } from "@/lib/storage/images";
import { readStoredObject, replaceStoredObject } from "@/lib/storage/files";

export type StripMode = "dry-run" | "apply";

export function stripModeFromArgv(argv: string[]): { ok: true; mode: StripMode } | { ok: false; error: string } {
  const apply = argv.includes("--apply");
  const dry = argv.includes("--dry-run");
  if (apply && dry) return { ok: false, error: "Pass only one of --dry-run or --apply." };
  if (apply) return { ok: true, mode: "apply" };
  return { ok: true, mode: "dry-run" };
}

export type StripReport = {
  mode: StripMode;
  scanned: number;
  unchanged: number;
  wouldUpdate: number;
  updated: number;
  failed: number;
  ids: string[];
  failedIds: string[];
};

const BATCH = 50;

/**
 * Rewrite stored JPEG, PNG, and WebP documents so only the sanitised bytes remain.
 * A second run skips files sharp already reports as free of EXIF, XMP, IPTC, and ICC.
 * Ids only. File names are not included.
 */
export async function stripStoredImages(mode: StripMode): Promise<StripReport> {
  const report: StripReport = {
    mode,
    scanned: 0,
    unchanged: 0,
    wouldUpdate: 0,
    updated: 0,
    failed: 0,
    ids: [],
    failedIds: [],
  };
  let cursor: string | undefined;
  for (;;) {
    const docs = await prisma.document.findMany({
      where: { contentType: { in: [...IMAGE_CONTENT_TYPES] } },
      orderBy: { id: "asc" },
      take: BATCH,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: { id: true, storageKey: true },
    });
    if (!docs.length) break;
    cursor = docs[docs.length - 1]?.id;
    for (const doc of docs) {
      report.scanned += 1;
      let plain: Buffer;
      try {
        plain = await readStoredObject(doc.storageKey);
      } catch {
        report.failed += 1;
        report.failedIds.push(doc.id);
        continue;
      }
      if (await imageMetadataIsClean(plain)) {
        report.unchanged += 1;
        continue;
      }
      const sanitised = await sanitiseImage(plain);
      if (!sanitised.ok) {
        report.failed += 1;
        report.failedIds.push(doc.id);
        continue;
      }
      report.ids.push(doc.id);
      if (mode !== "apply") {
        report.wouldUpdate += 1;
        continue;
      }
      const replaced = await replaceStoredObject(doc.storageKey, sanitised.image.bytes, {
        contentType: sanitised.image.contentType,
      });
      await prisma.document.update({
        where: { id: doc.id },
        data: {
          contentType: sanitised.image.contentType,
          byteSize: sanitised.image.bytes.length,
          sha256: replaced.sha256,
        },
      });
      report.updated += 1;
    }
    if (docs.length < BATCH) break;
  }
  return report;
}
