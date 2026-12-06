import sharp from "sharp";

/** Longest edge accepted after the file has been decoded. */
export const MAX_IMAGE_EDGE_PX = 8_000;
/** Decompression-bomb guard. Passed to sharp as `limitInputPixels`. */
export const MAX_IMAGE_PIXELS = 40_000_000;

export const IMAGE_READ_ERROR = "The file could not be read.";
export const IMAGE_TOO_LARGE_ERROR = "The image is too large.";

export const IMAGE_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ImageContentType = (typeof IMAGE_CONTENT_TYPES)[number];

export type SanitisedImage = {
  bytes: Buffer;
  contentType: ImageContentType;
  extension: "jpg" | "png" | "webp";
};

type ImageLimits = { maxEdge?: number; maxPixels?: number };

function limitsOf(limits?: ImageLimits) {
  return {
    maxEdge: limits?.maxEdge ?? MAX_IMAGE_EDGE_PX,
    maxPixels: limits?.maxPixels ?? MAX_IMAGE_PIXELS,
  };
}

function sharpOptions(maxPixels: number) {
  return {
    failOn: "error" as const,
    limitInputPixels: maxPixels,
    animated: false as const,
    sequentialRead: true as const,
    pages: 1,
  };
}

function isPixelLimit(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /pixel limit|exceeds pixel/i.test(message);
}

/**
 * Decode, bake EXIF orientation into the pixels, convert to sRGB, and
 * re-encode without metadata. Callers must not store the input buffer.
 * `.rotate()` with no angle applies the orientation tag. Output does not
 * call `.withMetadata()`, so EXIF, XMP, IPTC, ICC, and embedded thumbnails
 * are dropped. Colour is preserved by converting pixels to sRGB first.
 */
export async function sanitiseImage(
  bytes: Buffer,
  limits?: ImageLimits,
): Promise<{ ok: true; image: SanitisedImage } | { ok: false; error: string }> {
  const { maxEdge, maxPixels } = limitsOf(limits);
  try {
    const meta = await sharp(bytes, sharpOptions(maxPixels)).metadata();
    const format = meta.format;
    if (format !== "jpeg" && format !== "png" && format !== "webp") {
      return { ok: false, error: IMAGE_READ_ERROR };
    }
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (width < 1 || height < 1 || width > maxEdge || height > maxEdge || width * height > maxPixels) {
      return { ok: false, error: IMAGE_TOO_LARGE_ERROR };
    }
    const pipeline = sharp(bytes, sharpOptions(maxPixels)).rotate().toColourspace("srgb");
    let output: Buffer;
    let contentType: ImageContentType;
    let extension: SanitisedImage["extension"];
    if (format === "jpeg") {
      output = await pipeline.jpeg({ quality: 90 }).toBuffer();
      contentType = "image/jpeg";
      extension = "jpg";
    } else if (format === "png") {
      output = await pipeline.png().toBuffer();
      contentType = "image/png";
      extension = "png";
    } else {
      output = await pipeline.webp({ quality: 90 }).toBuffer();
      contentType = "image/webp";
      extension = "webp";
    }
    return { ok: true, image: { bytes: output, contentType, extension } };
  } catch (error) {
    if (isPixelLimit(error)) return { ok: false, error: IMAGE_TOO_LARGE_ERROR };
    return { ok: false, error: IMAGE_READ_ERROR };
  }
}

/** True when sharp reports no EXIF, XMP, IPTC, ICC, or a non-upright orientation. */
export async function imageMetadataIsClean(bytes: Buffer): Promise<boolean> {
  try {
    const meta = await sharp(bytes, sharpOptions(MAX_IMAGE_PIXELS)).metadata();
    if (meta.format !== "jpeg" && meta.format !== "png" && meta.format !== "webp") return false;
    if (meta.exif || meta.xmp || meta.iptc || meta.xmpAsString || meta.icc) return false;
    if (meta.orientation && meta.orientation !== 1) return false;
    return true;
  } catch {
    return false;
  }
}
