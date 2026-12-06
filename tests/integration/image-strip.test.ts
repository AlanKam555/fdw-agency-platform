import { afterAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { prisma } from "@/lib/db";
import { imageMetadataIsClean } from "@/lib/storage/images";
import { deleteObject, readStoredObject, saveStoredObject } from "@/lib/storage/files";
import { stripStoredImages } from "@/lib/storage/strip-existing";

const stamp = `strip-${Date.now()}`;
const marker = `EXIF-MARKER-GPS-1.3521-103.8198-${stamp}`;

async function dirtyJpeg(): Promise<Buffer> {
  return sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
  })
    .jpeg()
    .withMetadata({
      exif: {
        IFD0: {
          ImageDescription: marker,
        },
        IFD3: {
          GPSLatitudeRef: "N",
          GPSLatitude: "1/1 21/1 760/100",
          GPSLongitudeRef: "E",
          GPSLongitude: "103/1 49/1 1130/100",
        },
      },
    })
    .toBuffer();
}

describe("stored image rewrite", () => {
  const keys: string[] = [];
  const ids: string[] = [];

  afterAll(async () => {
    if (ids.length) await prisma.document.deleteMany({ where: { id: { in: ids } } });
    for (const key of keys) {
      await deleteObject(key).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  it("dry-runs by default and applies once", async () => {
    const original = await dirtyJpeg();
    expect(original.includes(Buffer.from(marker))).toBe(true);
    const stored = await saveStoredObject(original, { contentType: "image/jpeg" });
    keys.push(stored.storageKey);
    const document = await prisma.document.create({
      data: {
        kind: "PHOTO",
        fileName: `${stamp}.jpg`,
        contentType: "image/jpeg",
        byteSize: original.length,
        storageKey: stored.storageKey,
        sha256: stored.sha256,
      },
    });
    ids.push(document.id);

    const dry = await stripStoredImages("dry-run");
    expect(dry.mode).toBe("dry-run");
    expect(dry.ids).toContain(document.id);
    expect(dry.wouldUpdate).toBeGreaterThanOrEqual(1);
    expect(dry.updated).toBe(0);
    const stillDirty = await readStoredObject(stored.storageKey);
    expect(stillDirty.includes(Buffer.from(marker))).toBe(true);

    const applied = await stripStoredImages("apply");
    expect(applied.ids).toContain(document.id);
    expect(applied.updated).toBeGreaterThanOrEqual(1);
    const clean = await readStoredObject(stored.storageKey);
    expect(clean.includes(Buffer.from(marker))).toBe(false);
    expect(await imageMetadataIsClean(clean)).toBe(true);
    const row = await prisma.document.findUnique({ where: { id: document.id } });
    expect(row?.sha256).not.toBe(stored.sha256);
    expect(row?.byteSize).toBe(clean.length);

    const again = await stripStoredImages("apply");
    expect(again.ids).not.toContain(document.id);
    expect((await readStoredObject(stored.storageKey)).equals(clean)).toBe(true);
  });
});
