import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  IMAGE_READ_ERROR,
  IMAGE_TOO_LARGE_ERROR,
  imageMetadataIsClean,
  sanitiseImage,
} from "@/lib/storage/images";
import {
  acceptUpload,
  readStoredObject,
  saveStoredObject,
  setBlobStoreForTests,
  type BlobStore,
} from "@/lib/storage/files";
import { stripModeFromArgv } from "@/lib/storage/strip-existing";

const MARKER = "EXIF-MARKER-GPS-1.3521-103.8198";

function memoryStore(): BlobStore {
  const objects = new Map<string, Buffer>();
  return {
    wrapsWithFieldEncryption: false,
    async put(key, data) {
      objects.set(key, Buffer.from(data));
    },
    async get(key) {
      const found = objects.get(key);
      if (!found) throw new Error("missing");
      return found;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

async function jpegWithGps(): Promise<Buffer> {
  const width = 64;
  const height = 32;
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3;
      const red = x < 8 && y < 8;
      pixels[index] = red ? 255 : 0;
      pixels[index + 1] = 0;
      pixels[index + 2] = red ? 0 : 255;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg()
    .withMetadata({
      orientation: 6,
      exif: {
        IFD0: {
          ImageDescription: MARKER,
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

describe("image metadata", () => {
  afterEach(() => {
    setBlobStoreForTests(null);
  });

  it("stores a re-encoded image with orientation applied and no EXIF", async () => {
    const original = await jpegWithGps();
    const before = await sharp(original).metadata();
    expect(before.orientation).toBe(6);
    expect(before.exif).toBeTruthy();
    expect(original.includes(Buffer.from(MARKER))).toBe(true);

    const accepted = await acceptUpload(original, "image/jpeg");
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.bytes.equals(original)).toBe(false);
    expect(accepted.bytes.includes(Buffer.from(MARKER))).toBe(false);
    expect(await imageMetadataIsClean(accepted.bytes)).toBe(true);
    const after = await sharp(accepted.bytes).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.iptc).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(after.width).toBe(32);
    expect(after.height).toBe(64);

    const upright = await sharp(accepted.bytes).raw().toBuffer();
    const sample = (x: number, y: number) => {
      const index = (y * 32 + x) * 3;
      return [upright[index], upright[index + 1], upright[index + 2]];
    };
    const moved = sample(28, 2);
    const stayed = sample(2, 2);
    expect(moved[0]).toBeGreaterThan(200);
    expect(moved[2]).toBeLessThan(40);
    expect(stayed[2]).toBeGreaterThan(200);

    setBlobStoreForTests(memoryStore());
    const stored = await saveStoredObject(accepted.bytes, { contentType: accepted.file.contentType });
    const read = await readStoredObject(stored.storageKey);
    expect(read.equals(accepted.bytes)).toBe(true);
    expect(createHash("sha256").update(read).digest("hex")).not.toBe(
      createHash("sha256").update(original).digest("hex"),
    );
  });

  it("rejects a non-image that only looks like a jpeg", async () => {
    const disguised = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from("not-a-jpeg")]);
    const rejected = await acceptUpload(disguised, "image/jpeg");
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.error).toBe(IMAGE_READ_ERROR);

    const text = await acceptUpload(Buffer.from("hello"), "image/jpeg");
    expect(text.ok).toBe(false);
  });

  it("rejects images over the pixel limit", async () => {
    const original = await jpegWithGps();
    const byEdge = await sanitiseImage(original, { maxEdge: 8 });
    expect(byEdge.ok).toBe(false);
    if (!byEdge.ok) expect(byEdge.error).toBe(IMAGE_TOO_LARGE_ERROR);

    const byPixels = await sanitiseImage(original, { maxPixels: 10 });
    expect(byPixels.ok).toBe(false);
    if (!byPixels.ok) expect(byPixels.error).toBe(IMAGE_TOO_LARGE_ERROR);
  });

  it("leaves a PDF unchanged and keeps a WebP as WebP", async () => {
    const pdf = Buffer.from("%PDF-1.4 fictional");
    const accepted = await acceptUpload(pdf, "application/pdf");
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.bytes.equals(pdf)).toBe(true);

    const webp = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .webp()
      .toBuffer();
    const image = await acceptUpload(webp, "image/webp");
    expect(image.ok).toBe(true);
    if (!image.ok) return;
    expect(image.file.contentType).toBe("image/webp");
    expect(await imageMetadataIsClean(image.bytes)).toBe(true);
  });

  it("defaults the rewrite script to a dry run", () => {
    const none = stripModeFromArgv([]);
    expect(none.ok).toBe(true);
    if (none.ok) expect(none.mode).toBe("dry-run");
    const dry = stripModeFromArgv(["--dry-run"]);
    expect(dry.ok).toBe(true);
    if (dry.ok) expect(dry.mode).toBe("dry-run");
    const apply = stripModeFromArgv(["--apply"]);
    expect(apply.ok).toBe(true);
    if (apply.ok) expect(apply.mode).toBe("apply");
    expect(stripModeFromArgv(["--apply", "--dry-run"]).ok).toBe(false);
  });
});
