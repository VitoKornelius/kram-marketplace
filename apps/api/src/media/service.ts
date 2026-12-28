import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "../generated/prisma/client.js";
import { db } from "../db.js";
import { ApiError } from "../errors.js";
import { runIdempotentOperation } from "../common/idempotency.js";
import { productVisibilityReason } from "../products/visibility.js";
import { normalizeImage, type ImageContentType } from "./images.js";
import { readStoredImage, removeCandidate, writeCandidate } from "./storage.js";

const missing = () => new ApiError(404, "RESOURCE_NOT_FOUND", "Товар або зображення не знайдено.");
const unavailableStore = () => new ApiError(403, "STORE_NOT_ACTIVE", "Завантаження доступне лише для активного магазину.");
const MAX_STAGED_PER_PRODUCT = 30;
const STAGING_WINDOW_MS = 15 * 60 * 1000;

/** Cheap ownership/status check before reading/decoding the request body. */
export async function preflightUpload(actorId: string, productId: string): Promise<void> {
  const product = await db.product.findFirst({ where: { id: productId, store: { ownerId: actorId } },
    select: { store: { select: { status: true, owner: { select: { status: true } } } } } });
  if (!product) throw missing();
  if (product.store.owner.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
  if (product.store.status !== "ACTIVE") throw unavailableStore();
}

async function lockUploadTarget(tx: Prisma.TransactionClient, actorId: string, productId: string): Promise<void> {
  const target = await tx.product.findFirst({ where: { id: productId, store: { ownerId: actorId } }, select: { storeId: true } });
  if (!target) throw missing();
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${actorId}::uuid FOR NO KEY UPDATE`;
  const actor = await tx.user.findUnique({ where: { id: actorId }, select: { status: true } });
  if (!actor || actor.status !== "ACTIVE") throw new ApiError(403, "ACCOUNT_BLOCKED", "Обліковий запис заблоковано.");
  await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${target.storeId}::uuid FOR UPDATE`;
  const store = await tx.store.findUnique({ where: { id: target.storeId }, select: { ownerId: true, status: true } });
  if (!store || store.ownerId !== actorId) throw missing();
  if (store.status !== "ACTIVE") throw unavailableStore();
  await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" = ${productId}::uuid FOR UPDATE`;
  const current = await tx.product.findUnique({ where: { id: productId }, select: { storeId: true } });
  if (!current || current.storeId !== target.storeId) throw missing();
}

export async function uploadProductImage(actorId: string, productId: string, input: Buffer, contentType: ImageContentType, key: string, requestId: string) {
  // This check also protects callers other than the HTTP preflight middleware.
  await preflightUpload(actorId, productId);
  const originalSha256 = createHash("sha256").update(input).digest("hex");
  const image = await normalizeImage(input, contentType);
  const id = randomUUID(), storageKey = `${id}.webp`;
  await writeCandidate(storageKey, image.bytes);
  let outcomeKnown = false;
  try {
    const result = await runIdempotentOperation({ actorUserId: actorId, scope: "PRODUCT_IMAGE_UPLOAD", key,
      payload: { productId, originalSha256, contentType }, requestId,
      execute: async tx => {
        await lockUploadTarget(tx, actorId, productId);
        const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`;
        const cutoff = new Date(clock!.now.getTime() - STAGING_WINDOW_MS);
        const staged = await tx.uploadedFile.count({ where: { productId, deletedAt: null, createdAt: { gte: cutoff }, productImages: { none: {} } } });
        if (staged >= MAX_STAGED_PER_PRODUCT) throw new ApiError(409, "UPLOAD_LIMIT_REACHED", "За останні 15 хвилин для товару завантажено 30 невикористаних зображень. Використайте їх або зачекайте до 15 хвилин і почніть нове завантаження.");
        const upload = await tx.uploadedFile.create({ data: { id, ownerUserId: actorId, productId, purpose: "PRODUCT", storageKey,
          mimeType: image.mimeType, sizeBytes: image.sizeBytes, width: image.width, height: image.height, sha256: image.sha256 } });
        return { status: 201, body: { data: { upload: { id: upload.id, previewPath: `/media/${upload.id}/private`,
          contentType: upload.mimeType, byteSize: upload.sizeBytes, width: upload.width, height: upload.height, expiresAt: null } } } };
      } });
    outcomeKnown = true;
    return result;
  } finally {
    // A lost COMMIT acknowledgement may still mean the row exists. Failure to
    // prove absence retains this fresh candidate; accepted blobs are never unlinked.
    if (outcomeKnown) {
      try {
        const accepted = await db.uploadedFile.findUnique({ where: { id }, select: { id: true } });
        if (!accepted) await removeCandidate(storageKey);
      } catch { /* Retain for explicit reconciliation after an unknown outcome. */ }
    }
  }
}

export async function readMedia(uploadId: string, privateActorId?: string): Promise<Buffer> {
  // Product/owner and the category ancestry must belong to one snapshot. No
  // filesystem IO is held inside this short authorization transaction.
  const upload = await db.$transaction(async tx => {
    const row = await tx.uploadedFile.findFirst({ where: { id: uploadId, deletedAt: null, purpose: "PRODUCT" },
      include: { productImages: { select: { id: true } }, product: { select: {
        publicationStatus: true, categoryId: true, store: { select: { status: true, owner: { select: { status: true } } } },
      } } } });
    if (!row || !row.product || !row.productId) throw missing();
    if (privateActorId) {
      const actor = await tx.user.findUnique({ where: { id: privateActorId }, select: { role: true, status: true } });
      if (!actor || (row.ownerUserId !== privateActorId && !(actor.role === "ADMIN" && actor.status === "ACTIVE"))) throw missing();
    } else {
      const categories = await tx.category.findMany({ select: { id: true, parentId: true, status: true } });
      if (!row.productImages.length || productVisibilityReason(row.product, categories) !== null) throw missing();
    }
    return { storageKey: row.storageKey, sizeBytes: row.sizeBytes };
  }, { isolationLevel: "RepeatableRead" });
  return readStoredImage(upload.storageKey, upload.sizeBytes);
}
