import { createHash } from "node:crypto";
import sharp, { type Sharp } from "sharp";
import { ApiError } from "../errors.js";

export const MAX_IMAGE_BYTES = 5_242_880;
export const MAX_IMAGE_PIXELS = 40_000_000;
export const MAX_IMAGE_SIDE = 3200;
export const IMAGE_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ImageContentType = typeof IMAGE_CONTENT_TYPES[number];
let processing = 0;
const MAX_CONCURRENT_IMAGES = 2;

export const invalidImage = () => new ApiError(400, "INVALID_IMAGE", "Оберіть справне статичне зображення JPEG, PNG або WebP до 5 МіБ та 40 мегапікселів.");
export function imageContentType(value: string | undefined): ImageContentType {
  const mime = value?.split(";", 1)[0]?.trim().toLowerCase();
  if (!IMAGE_CONTENT_TYPES.includes(mime as ImageContentType)) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Дозволені лише JPEG, PNG та WebP.");
  }
  return mime as ImageContentType;
}

function checkContainer(input: Buffer, mime: ImageContentType) {
  if (!input.length || input.length > MAX_IMAGE_BYTES) throw invalidImage();
  if (mime === "image/jpeg") {
    if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8 || input[2] !== 0xff) throw invalidImage();
    return;
  }
  if (mime === "image/png") {
    if (input.length < 20 || !input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw invalidImage();
    // libvips can expose only the first APNG frame; reject its animation chunk
    // explicitly before decoding and require a complete container terminator.
    let offset = 8, ended = false;
    while (offset + 12 <= input.length) {
      const length = input.readUInt32BE(offset);
      if (length > input.length - offset - 12) throw invalidImage();
      const type = input.toString("ascii", offset + 4, offset + 8);
      if (type === "acTL" || type === "fcTL" || type === "fdAT") throw invalidImage();
      offset += length + 12;
      if (type === "IEND") { ended = length === 0 && offset === input.length; break; }
    }
    if (!ended) throw invalidImage();
    return;
  }
  if (input.length < 20 || input.toString("ascii", 0, 4) !== "RIFF" || input.toString("ascii", 8, 12) !== "WEBP"
    || input.readUInt32LE(4) + 8 !== input.length) throw invalidImage();
  for (let offset = 12; offset + 8 <= input.length;) {
    const type = input.toString("ascii", offset, offset + 4);
    const length = input.readUInt32LE(offset + 4);
    if (length > input.length - offset - 8) throw invalidImage();
    if (type === "ANIM" || type === "ANMF" || (type === "VP8X" && length > 0 && (input[offset + 8]! & 2) !== 0)) throw invalidImage();
    offset += 8 + length + (length % 2);
  }
}

export type NormalizedImage = { bytes: Buffer; mimeType: "image/webp"; sizeBytes: number; width: number; height: number; sha256: string };

/** Decode completely before accepting the file; never retain original metadata. */
export async function normalizeImage(input: Buffer, mime: ImageContentType): Promise<NormalizedImage> {
  checkContainer(input, mime);
  if (processing >= MAX_CONCURRENT_IMAGES) throw new ApiError(429, "MEDIA_BUSY", "Зображення зараз обробляються. Повторіть запит трохи згодом.");
  processing++;
  let decoder: Sharp | undefined;
  try {
    decoder = sharp(input, { failOn: "warning", limitInputPixels: MAX_IMAGE_PIXELS, sequentialRead: true });
    const metadata = await decoder.metadata();
    const expected = mime === "image/jpeg" ? "jpeg" : mime === "image/png" ? "png" : "webp";
    if (metadata.format !== expected || !metadata.width || !metadata.height
      || metadata.width * metadata.height > MAX_IMAGE_PIXELS || (metadata.pages ?? 1) !== 1) throw invalidImage();
    const { data, info } = await decoder.rotate()
      .resize({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 85 }).timeout({ seconds: 10 }).toBuffer({ resolveWithObject: true });
    if (!data.length || data.length > MAX_IMAGE_BYTES || !info.width || !info.height) throw invalidImage();
    return { bytes: data, mimeType: "image/webp", sizeBytes: data.length, width: info.width, height: info.height,
      sha256: createHash("sha256").update(data).digest("hex") };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalidImage();
  } finally {
    decoder?.destroy();
    processing--;
  }
}
