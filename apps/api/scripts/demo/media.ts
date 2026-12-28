import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { uploadProductImage } from "../../src/media/service.js";
import { uploadStorefrontImage } from "../../src/storefront-media/service.js";

/** Keep rejection bodies out of logs; expose only the domain error code. */
export function checkedData(result: { status: number; body: unknown }): unknown {
  if (result.status < 200 || result.status >= 300) {
    const error = z.object({ error: z.object({ code: z.string() }) }).safeParse(result.body);
    throw new Error(`Demo operation failed (${result.status}, ${error.success ? error.data.error.code : "UNKNOWN"}).`);
  }
  return z.object({ data: z.unknown() }).parse(result.body).data;
}

export function operationContext(actorId: string, key: string) {
  return { actorId, key: `demo:${key}`, requestId: randomUUID() };
}

/** Original geometric still lifes; no network, third-party assets or font dependencies. */
export async function illustration(color: string, family: number, index: number, wide = false): Promise<Buffer> {
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error("Invalid illustration color.");
  const width = wide ? 1440 : 900, height = wide ? 720 : 900;
  const shapes = [
    `<path d="M320 310 Q450 270 580 310 L555 650 Q450 710 345 650Z" fill="${color}"/><ellipse cx="450" cy="310" rx="130" ry="35" fill="#e6c9ac"/><path d="M580 360 C720 340 720 560 570 550" fill="none" stroke="${color}" stroke-width="42"/>`,
    `<path d="M330 330 L570 330 L620 670 Q450 710 280 670Z" fill="${color}"/><path d="M370 355 V280 Q450 150 530 280 V355" fill="none" stroke="#d5b995" stroke-width="28"/><path d="M350 440 H550 M350 475 H550" stroke="#f5ead7" stroke-width="8"/>`,
    `<rect x="290" y="230" width="330" height="460" rx="20" fill="${color}"/><path d="M335 230 V690" stroke="#e5c9a6" stroke-width="18"/><path d="M380 350 H540 M380 390 H540 M380 430 H500" stroke="#f7ead8" stroke-width="10"/>`,
    `<rect x="295" y="330" width="330" height="340" rx="90" fill="${color}"/><path d="M355 350 V285 Q450 200 545 285 V350" fill="none" stroke="${color}" stroke-width="26"/><rect x="350" y="470" width="220" height="130" rx="35" fill="#d6be99"/><path d="M370 500 H550" stroke="#f8f1e4" stroke-width="10"/>`,
  ];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#f3eee5"/><circle cx="${width - 120}" cy="100" r="240" fill="${color}" opacity=".10"/><path d="M0 ${height - 160} Q${width / 2} ${height - 300} ${width} ${height - 120} V${height} H0Z" fill="#e6dac9"/><g transform="translate(${wide ? 500 : 0} ${wide ? -120 : 0}) rotate(${(index % 5 - 2) * 3} 450 450)"><ellipse cx="450" cy="700" rx="220" ry="35" fill="#42392e" opacity=".10"/>${shapes[family % shapes.length]}<circle cx="${330 + index % 4 * 70}" cy="580" r="22" fill="#fff5df" opacity=".55"/></g>${wide ? `<path d="M100 210 H510 M100 255 H430 M100 300 H480" stroke="${color}" stroke-width="16" stroke-linecap="round" opacity=".6"/>` : ""}</svg>`;
  // Upload accepts PNG/JPEG/WebP. Rasterize our trusted SVG first, then run the
  // same size checks, WebP normalization, storage and ownership service as HTTP.
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const uploaded = z.object({ upload: z.object({ id: z.string().uuid() }) });
export async function productIllustration(actorId: string, productId: string, color: string, family: number, index: number, key: string) {
  const context = operationContext(actorId, `${key}:image-upload`);
  return uploaded.parse(checkedData(await uploadProductImage(actorId, productId,
    await illustration(color, family, index), "image/png", context.key, context.requestId))).upload.id;
}

export async function storefrontIllustration(actorId: string, color: string, family: number, key: string, wide: boolean) {
  const context = operationContext(actorId, `${key}:image-upload`);
  return uploaded.parse(checkedData(await uploadStorefrontImage(actorId,
    await illustration(color, family, 0, wide), "image/png", context.key, context.requestId))).upload.id;
}
